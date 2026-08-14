import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import {
  access,
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { before, test } from 'node:test'

const TEST_FILE = fileURLToPath(import.meta.url)
const CLI = path.resolve(path.dirname(TEST_FILE), '..', 'handoff.mjs')
const TIMEOUT_MS = 60_000

before(async () => {
  assert.equal(await exists(CLI), true, `missing CLI: ${CLI}`)
})

test('same-machine export installs a discoverable receiver Skill', async (t) => {
  const ctx = await createContext(t, 'same-machine receiver ')
  const exported = await exportSameMachine(ctx, baseState(), { noSession: true })
  const installed = path.join(ctx.project, '.agents', 'skills', 'handoff-codex-to-dsh')

  assert.equal(exported.receiver_skill.installed, true)
  assert.equal(path.resolve(exported.receiver_skill.path), path.resolve(installed))
  assert.equal(await exists(path.join(installed, 'SKILL.md')), true)
  assert.equal(
    await exists(path.join(installed, 'scripts', 'tests', 'gates-components.test.mjs')),
    false,
    'runtime receiver copy must not install its test suite',
  )

  const result = await runCli(['resume-check', '--project', ctx.project])
  assert.equal(result.code, 2, 'no-session handoff is intentionally not ready to resume')
  const report = parseJson(result.stdout)
  const gate = findGate(report, 'G6_REQUIRED_SKILLS_COMPATIBLE')
  assert.equal(gate.ok, true)
  const receiver = gate.skills.find((skill) => skill.name === 'handoff-codex-to-dsh')
  assert.equal(receiver.ok, true)
  assert.equal(path.resolve(receiver.path), path.resolve(installed))
  assert.equal(receiver.actual_digest, receiver.expected_digest)
})

test('same-machine export blocks an existing same-name Skill with a different digest', async (t) => {
  const ctx = await createContext(t, 'receiver digest conflict ')
  const target = path.join(ctx.project, '.agents', 'skills', 'handoff-codex-to-dsh')
  await mkdir(target, { recursive: true })
  await writeFile(
    path.join(target, 'SKILL.md'),
    '---\nname: handoff-codex-to-dsh\ndescription: conflicting local copy\n---\n',
    'utf8',
  )
  await writeState(ctx.state, baseState())

  const result = await runCli([
    'export', '--project', ctx.project,
    '--state', ctx.state,
    '--mode', 'same-machine',
    '--no-session',
  ])
  assert.equal(result.code, 1)
  const failure = parseJson(result.stderr)
  assert.equal(failure.code, 'SKILL_CONFLICT')
  assert.match(failure.error, /conflicts with existing copy/i)
  assert.match(await readFile(path.join(target, 'SKILL.md'), 'utf8'), /conflicting local copy/)
  assert.equal(await exists(path.join(ctx.project, '.agent-handoff')), false)
})

test('resume gate reports missing command, environment variable, and MCP namespace', async (t) => {
  const ctx = await createContext(t, 'missing capabilities ')
  const missingEnv = 'HANDOFF_TEST_ENV_MUST_BE_MISSING_7FBA'
  const missingCommand = 'handoff-command-must-not-exist-7fba'
  const missingMcp = 'handoff_test_missing_mcp_7fba'
  const state = baseState({
    environment_requirements: {
      commands: [missingCommand],
      environment_variables: [missingEnv],
      mcp_namespaces: [missingMcp],
    },
  })
  await exportSameMachine(ctx, state)

  const result = await runCli(
    ['resume-check', '--project', ctx.project, '--run-verification'],
    { env: { [missingEnv]: undefined } },
  )
  assert.equal(result.code, 2)
  const report = parseJson(result.stdout)
  const gate = findGate(report, 'G8_REQUIRED_COMMANDS')
  assert.equal(gate.ok, false)
  assert.deepEqual(gate.missing_commands, [missingCommand])
  assert.deepEqual(gate.missing_environment_variables, [missingEnv])
  assert.deepEqual(gate.missing_mcp_namespaces, [missingMcp])
  assert.ok(report.blocking_gates.includes('G8_REQUIRED_COMMANDS'))
  assert.equal(report.continuation, 'stop-before-modification')
})

test('Windows receiver verification launches npm.cmd through an argument-array command processor', async (t) => {
  if (process.platform !== 'win32') return t.skip('Windows batch launcher coverage')
  const ctx = await createContext(t, 'windows cmd verification ')
  await writeFile(path.join(ctx.project, 'package.json'), `${JSON.stringify({
    name: 'cmd-verification-fixture',
    private: true,
    scripts: { test: 'node --version' },
  }, null, 2)}\n`, 'utf8')
  const state = baseState({
    verification: [{
      id: 'npm-cmd-smoke',
      layer: 'unit-test',
      safe_auto: true,
      command: ['npm.cmd', 'test'],
      expected_exit: 0,
      network: false,
      external_write: false,
      required_on_receiver: true,
    }],
    environment_requirements: {
      commands: ['npm.cmd'],
      environment_variables: [],
      mcp_namespaces: [],
    },
  })
  await exportSameMachine(ctx, state)

  const resume = await runJsonCli(['resume-check', '--project', ctx.project, '--run-verification'])
  const gate = findGate(resume, 'G8_REQUIRED_COMMANDS')
  assert.equal(gate.ok, true)
  const receipt = gate.receipts.find((item) => item.id === 'npm-cmd-smoke')
  assert.equal(receipt.status, 'passed')
  assert.equal(receipt.exit_code, 0)
})

test('a verified DeepSeek Harness version must match at the receiver Gate', async (t) => {
  const ctx = await createContext(t, 'dsh version drift ')
  const state = baseState({
    environment_requirements: {
      commands: [],
      environment_variables: [],
      mcp_namespaces: [],
      deepseek_harness: {
        package: '@deepseek-ai/dsh',
        verified_version: '0.1.0-test',
        verified_at: '2026-08-14T00:00:00.000Z',
        evidence: 'Isolated forward acceptance fixture passed.',
      },
    },
  })
  await exportSameMachine(ctx, state)

  const mismatchResult = await runCli(['resume-check', '--project', ctx.project, '--dsh-version', '0.2.0-test'])
  assert.equal(mismatchResult.code, 2)
  const mismatch = parseJson(mismatchResult.stdout)
  const mismatchGate = findGate(mismatch, 'G8_REQUIRED_COMMANDS')
  assert.equal(mismatchGate.ok, false)
  assert.deepEqual(mismatchGate.deepseek_harness, {
    package: '@deepseek-ai/dsh',
    expected_version: '0.1.0-test',
    actual_version: '0.2.0-test',
    ok: false,
    detected_by: 'option',
    detection_output: null,
    required_action: null,
    compatibility_evidence: 'Isolated forward acceptance fixture passed.',
  })

  const matched = await runJsonCli(['resume-check', '--project', ctx.project, '--dsh-version', '0.1.0-test'])
  assert.equal(findGate(matched, 'G8_REQUIRED_COMMANDS').deepseek_harness.ok, true)
  assert.equal(matched.ok, true)
})

test('root verification cwd is normalized before receiver execution', async (t) => {
  const ctx = await createContext(t, 'root cwd normalization ')
  const state = baseState({
    verification: [{
      id: 'root-node-version',
      layer: 'static',
      command: [process.execPath, '--version'],
      cwd: '.',
      expected_exit: 0,
      safe_auto: true,
      network: false,
      external_write: false,
      required_on_receiver: true,
    }],
  })
  const exported = await exportSameMachine(ctx, state)
  assert.equal(exported.receiver_preflight.ok, true)
  assert.equal(exported.receiver_preflight.verification[0].cwd, null)

  const manifest = JSON.parse(await readFile(path.join(ctx.project, '.agent-handoff', 'manifest.json'), 'utf8'))
  assert.equal(Object.hasOwn(manifest.acceptance_and_verification.verification[0], 'cwd'), false)

  const resumed = await runJsonCli(['resume-check', '--project', ctx.project, '--run-verification'])
  const gate = findGate(resumed, 'G8_REQUIRED_COMMANDS')
  assert.equal(gate.ok, true)
  assert.equal(gate.receipts.find((item) => item.id === 'root-node-version')?.status, 'passed')
})

test('export accepts a PowerShell 5.1 style UTF-8 BOM state file with Chinese paths', async (t) => {
  const ctx = await createContext(t, 'utf8 bom state ')
  const chinesePath = '资料/交接说明.md'
  await mkdir(path.join(ctx.project, '资料'), { recursive: true })
  await writeFile(path.join(ctx.project, chinesePath), '# 当前进度\n', 'utf8')
  const state = baseState({
    objective: '继续维护中文项目',
    tasks: [
      {
        id: 'chinese-baseline',
        title: '确认中文交接文件',
        status: 'DONE',
        dependencies: [],
        evidence: [{ kind: 'file', path: chinesePath, ref: '中文交接文件已存在' }],
        next_step: null,
        validation: [],
      },
      {
        id: 'continue-chinese-project',
        title: '继续中文项目',
        status: 'NOT_DONE',
        dependencies: ['chinese-baseline'],
        evidence: [{ kind: 'user', ref: '用户要求继续项目' }],
        next_step: '完成下一个本地增量',
        validation: [],
      },
    ],
  })
  await writeFile(ctx.state, `\uFEFF${JSON.stringify(state, null, 2)}\n`, 'utf8')
  const exported = await runJsonCli([
    'export', '--project', ctx.project,
    '--state', ctx.state,
    '--mode', 'same-machine',
    '--no-session',
  ])
  assert.equal(exported.next_task_id, 'continue-chinese-project')
  assert.match(await readFile(path.join(ctx.project, '.agent-handoff', 'HANDOFF.md'), 'utf8'), /继续维护中文项目/)
})

test('deploy-only environment variables do not block local resume, while resume variables do', async (t) => {
  const deployOnly = await createContext(t, 'deploy env phase ')
  const deployVariable = 'HANDOFF_DEPLOY_ONLY_MISSING_41C2'
  const deployState = baseState({
    environment_requirements: {
      commands: [],
      environment_variables: [{ name: deployVariable, required_for: ['deploy'] }],
      mcp_namespaces: [],
    },
  })
  const exported = await exportSameMachine(deployOnly, deployState)
  assert.equal(exported.receiver_preflight.environment_variables[0].required_on_receiver, false)
  const deployResume = await runJsonCli(
    ['resume-check', '--project', deployOnly.project],
    { env: { [deployVariable]: undefined } },
  )
  const deployGate = findGate(deployResume, 'G8_REQUIRED_COMMANDS')
  assert.deepEqual(deployGate.missing_environment_variables, [])
  assert.equal(deployGate.deferred_environment_variables[0].name, deployVariable)

  const requiredNow = await createContext(t, 'resume env phase ')
  const resumeVariable = 'HANDOFF_RESUME_REQUIRED_MISSING_41C2'
  await exportSameMachine(requiredNow, baseState({
    environment_requirements: {
      commands: [],
      environment_variables: [{ name: resumeVariable, required_for: ['resume'] }],
      mcp_namespaces: [],
    },
  }))
  const missingResult = await runCli(
    ['resume-check', '--project', requiredNow.project],
    { env: { [resumeVariable]: undefined } },
  )
  assert.equal(missingResult.code, 2)
  const requiredGate = findGate(parseJson(missingResult.stdout), 'G8_REQUIRED_COMMANDS')
  assert.deepEqual(requiredGate.missing_environment_variables, [resumeVariable])
})

test('receiver auto-detects an installed DeepSeek Harness version without invoking npx', async (t) => {
  const ctx = await createContext(t, 'dsh version auto detect ')
  const expectedVersion = '0.1.0-fixture'
  const fakeBin = path.join(ctx.root, 'fake-bin')
  await mkdir(fakeBin, { recursive: true })
  const shim = process.platform === 'win32' ? path.join(fakeBin, 'dsh.cmd') : path.join(fakeBin, 'dsh')
  const shimText = process.platform === 'win32'
    ? `@echo off\r\necho @deepseek-ai/dsh ${expectedVersion}\r\n`
    : `#!/bin/sh\nprintf '%s\\n' '@deepseek-ai/dsh ${expectedVersion}'\n`
  await writeFile(shim, shimText, 'utf8')
  if (process.platform !== 'win32') await chmod(shim, 0o700)

  await exportSameMachine(ctx, baseState({
    environment_requirements: {
      commands: [],
      environment_variables: [],
      mcp_namespaces: [],
      deepseek_harness: {
        package: '@deepseek-ai/dsh',
        verified_version: expectedVersion,
        verified_at: '2026-08-14T00:00:00.000Z',
        evidence: 'Fixture receiver acceptance passed.',
      },
    },
  }))

  const pathKey = Object.keys(process.env).find((key) => key.toLowerCase() === 'path') || 'PATH'
  const pathValue = `${fakeBin}${path.delimiter}${process.env[pathKey] || ''}`
  const resumed = await runJsonCli(
    ['resume-check', '--project', ctx.project],
    { env: { PATH: pathValue, Path: pathValue } },
  )
  const harness = findGate(resumed, 'G8_REQUIRED_COMMANDS').deepseek_harness
  assert.equal(harness.ok, true)
  assert.equal(harness.actual_version, expectedVersion)
  assert.match(harness.detected_by, /^dsh(?:\.cmd)?$/)
})

test('an unreadable project subtree is reported and blocks export before any handoff write', {
  skip: process.platform !== 'win32',
}, async (t) => {
  const ctx = await createContext(t, 'unreadable project subtree ')
  const locked = path.join(ctx.project, 'locked-runtime')
  await mkdir(locked, { recursive: true })
  await writeFile(path.join(locked, 'runtime.txt'), 'fixture\n', 'utf8')
  const identity = await runExternal('whoami.exe', ['/user', '/fo', 'csv', '/nh'])
  const sid = identity.stdout.match(/S-\d-(?:\d+-)+\d+/)?.[0]
  if (!sid) return t.skip('current Windows SID is unavailable')

  const grant = await runExternal('icacls.exe', [locked, '/inheritance:r', '/grant:r', `*${sid}:(OI)(CI)F`, '/T', '/C'])
  if (grant.code !== 0) return t.skip(`unable to prepare ACL fixture: ${grant.stderr}`)
  const denied = await runExternal('icacls.exe', [locked, '/deny', `*${sid}:(OI)(CI)RX`, '/T', '/C'])
  if (denied.code !== 0) return t.skip(`unable to deny ACL fixture reads: ${denied.stderr}`)

  try {
    let reproduced = false
    try {
      await readdir(locked)
    } catch {
      reproduced = true
    }
    if (!reproduced) return t.skip('the current Windows token bypasses the deny-read fixture')

    const inspected = await inspectProject(ctx.project, ctx.root)
    assert.equal(inspected.scan_findings.some((item) => item.path === 'locked-runtime' && item.operation === 'readdir'), true)

    await writeState(ctx.state, baseState())
    const result = await runCli([
      'export', '--project', ctx.project,
      '--state', ctx.state,
      '--mode', 'same-machine',
      '--no-session',
    ])
    assert.equal(result.code, 1)
    const failure = parseJson(result.stderr)
    assert.equal(failure.code, 'PROJECT_SCAN_INCOMPLETE')
    assert.equal(await exists(path.join(ctx.project, '.agent-handoff')), false)
    assert.equal(await exists(path.join(ctx.project, '.agents', 'skills', 'handoff-codex-to-dsh')), false)
  } finally {
    await runExternal('icacls.exe', [locked, '/remove:d', `*${sid}`, '/T', '/C'])
    await runExternal('icacls.exe', [locked, '/inheritance:e', '/grant:r', `*${sid}:(OI)(CI)F`, '/T', '/C'])
  }
})

test('a Git-ignored unreadable runtime subtree is excluded from component detection', {
  skip: process.platform !== 'win32',
}, async (t) => {
  const ctx = await createContext(t, 'ignored unreadable subtree ')
  await writeFile(path.join(ctx.project, '.gitignore'), 'locked-runtime/\n', 'utf8')
  for (const args of [
    ['-C', ctx.project, 'init'],
    ['-C', ctx.project, 'config', 'user.name', 'Handoff Fixture'],
    ['-C', ctx.project, 'config', 'user.email', 'handoff-fixture@example.invalid'],
    ['-C', ctx.project, 'add', '.gitignore', 'index.html'],
    ['-C', ctx.project, 'commit', '-m', 'fixture baseline'],
  ]) {
    const result = await runExternal('git', args)
    assert.equal(result.code, 0, `git fixture command failed: git ${args.join(' ')}\n${result.stderr}`)
  }

  const locked = path.join(ctx.project, 'locked-runtime')
  await mkdir(locked, { recursive: true })
  await writeFile(path.join(locked, 'runtime.txt'), 'ignored fixture\n', 'utf8')
  const identity = await runExternal('whoami.exe', ['/user', '/fo', 'csv', '/nh'])
  const sid = identity.stdout.match(/S-\d-(?:\d+-)+\d+/)?.[0]
  if (!sid) return t.skip('current Windows SID is unavailable')
  const grant = await runExternal('icacls.exe', [locked, '/inheritance:r', '/grant:r', `*${sid}:(OI)(CI)F`, '/T', '/C'])
  if (grant.code !== 0) return t.skip(`unable to prepare ACL fixture: ${grant.stderr}`)
  const denied = await runExternal('icacls.exe', [locked, '/deny', `*${sid}:(OI)(CI)RX`, '/T', '/C'])
  if (denied.code !== 0) return t.skip(`unable to deny ACL fixture reads: ${denied.stderr}`)

  try {
    let reproduced = false
    try {
      await readdir(locked)
    } catch {
      reproduced = true
    }
    if (!reproduced) return t.skip('the current Windows token bypasses the deny-read fixture')

    const inspected = await inspectProject(ctx.project, ctx.root)
    assert.deepEqual(inspected.scan_findings, [])
    assert.equal(componentAt(inspected, '.').kinds.includes('static-web'), true)

    await writeState(ctx.state, baseState())
    const exported = await runJsonCli([
      'export', '--project', ctx.project,
      '--state', ctx.state,
      '--mode', 'same-machine',
      '--no-session',
    ])
    assert.equal(exported.receiver_preflight.project_scan_findings.length, 0)
  } finally {
    await runExternal('icacls.exe', [locked, '/remove:d', `*${sid}`, '/T', '/C'])
    await runExternal('icacls.exe', [locked, '/inheritance:e', '/grant:r', `*${sid}:(OI)(CI)F`, '/T', '/C'])
  }
})

test('DEFERRED stays frozen and next task selection requires DONE dependencies', async (t) => {
  const ctx = await createContext(t, 'deferred dependency ')
  const state = baseState({
    tasks: [
      doneTask(),
      {
        id: 'parked-feature',
        title: 'Parked feature',
        status: 'DEFERRED',
        dependencies: [],
        evidence: [{ kind: 'user', ref: 'Explicitly deferred by the user' }],
        next_step: null,
        validation: [],
        reopen_condition: 'A fresh user request explicitly reopens it',
      },
      {
        id: 'unfinished-prerequisite',
        title: 'Unfinished prerequisite',
        status: 'NOT_DONE',
        dependencies: [],
        evidence: [{ kind: 'handoff', ref: 'Known but not actionable yet' }],
        next_step: null,
        validation: [],
      },
      {
        id: 'dependency-blocked-child',
        title: 'Child with unmet dependency',
        status: 'NOT_DONE',
        dependencies: ['unfinished-prerequisite'],
        evidence: [{ kind: 'handoff', ref: 'Must wait for its prerequisite' }],
        next_step: 'Must not be selected yet',
        validation: [],
      },
      {
        id: 'dependency-ready-next',
        title: 'First dependency-ready task',
        status: 'NOT_DONE',
        dependencies: ['baseline'],
        evidence: [{ kind: 'user', ref: 'Continue this in-scope task' }],
        next_step: 'Implement the first safe incremental change',
        validation: ['Run a local smoke check'],
      },
    ],
  })

  const exported = await exportSameMachine(ctx, state)
  assert.equal(exported.next_task_id, 'dependency-ready-next')
  assert.equal(exported.ready_to_resume, true)

  const resume = await runJsonCli(['resume-check', '--project', ctx.project])
  assert.equal(resume.checkpoint.next_task.id, 'dependency-ready-next')
  assert.deepEqual(resume.checkpoint.deferred_tasks, ['parked-feature'])
  const gate = findGate(resume, 'G10_NEXT_TASK_ACTIONABLE')
  assert.equal(gate.ok, true)
  assert.deepEqual(gate.unmet_dependencies, [])

  const manifest = JSON.parse(await readFile(path.join(ctx.project, '.agent-handoff', 'manifest.json'), 'utf8'))
  assert.equal(
    manifest.tasks_and_dependencies.tasks.find((task) => task.id === 'parked-feature').status,
    'DEFERRED',
  )
  assert.equal(
    manifest.tasks_and_dependencies.tasks.find((task) => task.id === 'dependency-blocked-child').status,
    'NOT_DONE',
  )
})

test('informational limitations remain visible without blocking an otherwise actionable handoff', async (t) => {
  const ctx = await createContext(t, 'informational limitation ')
  const note = 'Only static evidence was collected; runtime acceptance remains for the receiver.'
  const exported = await exportSameMachine(ctx, baseState({ limitations: [note] }))

  assert.equal(exported.ready_to_resume, true)
  assert.ok(exported.limitations.includes(note))

  const resume = await runJsonCli(['resume-check', '--project', ctx.project])
  assert.equal(resume.ok, true)
  assert.equal(resume.continuation, 'continue-next-task-in-this-turn')

  const manifest = JSON.parse(await readFile(path.join(ctx.project, '.agent-handoff', 'manifest.json'), 'utf8'))
  assert.equal(manifest.tasks_and_dependencies.ready_to_resume, true)
  assert.ok(manifest.limitations.includes(note))
})

test('exact authorization matches literally at the receiver gate', async (t) => {
  const ctx = await createContext(t, 'exact authorization ')
  const authorization = exactAuthorization({ expires_at: '2099-01-01T00:00:00.000Z' })
  const state = baseState({
    tasks: [doneTask(), authorizedTask(authorization)],
    exact_authorizations: [authorization],
  })
  await exportSameMachine(ctx, state)

  const resume = await runJsonCli(['resume-check', '--project', ctx.project])
  const gate = findGate(resume, 'G9_STATE_RECONCILIATION')
  assert.equal(gate.ok, true)
  assert.equal(gate.authorization_id, authorization.id)
  assert.deepEqual(gate.authorization_failures, [])
  assert.equal(gate.harness_permission_still_applies, true)
})

test('expired exact authorization is rejected during export', async (t) => {
  const ctx = await createContext(t, 'expired authorization ')
  const expired = exactAuthorization({ expires_at: '2000-01-01T00:00:00.000Z' })
  const expiredState = baseState({
    tasks: [doneTask(), authorizedTask(expired)],
    exact_authorizations: [expired],
  })
  await writeState(ctx.state, expiredState)
  const result = await runCli([
    'export', '--project', ctx.project,
    '--session', ctx.session,
    '--state', ctx.state,
    '--mode', 'same-machine',
    '--raw-home', ctx.rawHome,
    '--allow-weak-private-archive',
  ])
  assert.equal(result.code, 1)
  const failure = parseJson(result.stderr)
  assert.equal(failure.code, 'STATE_INVALID')
  assert.match(JSON.stringify(failure.details), /authorization expired/i)
})

test('exact authorization rejects mismatched preconditions', async (t) => {
  const ctx = await createContext(t, 'authorization precondition mismatch ')
  const authorization = exactAuthorization({
    preconditions: ['tests-pass', 'authenticated-account-is-owner'],
  })
  const task = authorizedTask(authorization)
  task.authorization_match.preconditions = ['tests-pass']
  const state = baseState({
    tasks: [doneTask(), task],
    exact_authorizations: [authorization],
  })
  await writeState(ctx.state, state)

  const result = await runCli([
    'export', '--project', ctx.project,
    '--session', ctx.session,
    '--state', ctx.state,
    '--mode', 'same-machine',
    '--raw-home', ctx.rawHome,
    '--allow-weak-private-archive',
  ])
  assert.equal(result.code, 1, 'a subset of recorded preconditions is not an exact authorization match')
  const failure = parseJson(result.stderr)
  assert.equal(failure.code, 'STATE_INVALID')
  assert.match(JSON.stringify(failure.details), /preconditions mismatch/i)
})

test('resume blocks after project file drift', async (t) => {
  const ctx = await createContext(t, 'project drift ')
  await exportSameMachine(ctx, baseState())
  await writeFile(path.join(ctx.project, 'index.html'), '<main>drifted after export</main>\n', 'utf8')

  const result = await runCli(['resume-check', '--project', ctx.project])
  assert.equal(result.code, 2)
  const report = parseJson(result.stdout)
  const parity = findGate(report, 'G4_WORKTREE_PARITY')
  assert.equal(parity.ok, false)
  assert.ok(parity.file_failures.some((item) => item.path === 'index.html' && item.reason === 'content mismatch'))
  assert.ok(report.blocking_gates.includes('G4_WORKTREE_PARITY'))
  assert.equal(report.continuation, 'stop-before-modification')
})

test('inspect detects a Node/Vite web component', async (t) => {
  const root = await makeFixture(t, 'node web detection ')
  const project = path.join(root, 'web')
  await mkdir(project, { recursive: true })
  await writeFile(
    path.join(project, 'package.json'),
    JSON.stringify({ private: true, scripts: { build: 'vite build' }, devDependencies: { vite: '^7.0.0' } }),
    'utf8',
  )
  await writeFile(path.join(project, 'vite.config.js'), 'export default {}\n', 'utf8')

  const inspected = await inspectProject(project, root)
  assert.equal(inspected.git, false)
  const component = componentAt(inspected, '.')
  assert.ok(component.kinds.includes('node'))
  assert.ok(component.kinds.includes('web-or-node'))
  assert.ok(component.kinds.includes('web-framework'))
  assert.deepEqual(component.evidence, ['package.json', 'vite.config.js'])
})

test('inspect recognizes an Android Gradle component from Gradle and manifest evidence', async (t) => {
  const root = await makeFixture(t, 'android gradle detection ')
  const project = path.join(root, 'android-app')
  await mkdir(path.join(project, 'app', 'src', 'main'), { recursive: true })
  await writeFile(path.join(project, 'settings.gradle.kts'), 'rootProject.name = "Fixture"\ninclude(":app")\n', 'utf8')
  await writeFile(path.join(project, 'build.gradle.kts'), 'plugins { }\n', 'utf8')
  await writeFile(path.join(project, 'app', 'build.gradle.kts'), 'plugins { id("com.android.application") }\n', 'utf8')
  await writeFile(path.join(project, 'app', 'src', 'main', 'AndroidManifest.xml'), '<manifest package="test.fixture"/>\n', 'utf8')

  const inspected = await inspectProject(project, root)
  assert.ok(componentAt(inspected, '.').kinds.includes('gradle'))
  const app = componentAt(inspected, 'app')
  assert.ok(app.kinds.includes('gradle'))
  assert.ok(app.kinds.includes('android'), 'AndroidManifest.xml plus Android Gradle plugin must classify the runtime as Android')
})

test('inspect inventories root and nested Node components in a monorepo', async (t) => {
  const root = await makeFixture(t, 'monorepo detection ')
  const project = path.join(root, 'workspace')
  await mkdir(path.join(project, 'packages', 'web'), { recursive: true })
  await mkdir(path.join(project, 'packages', 'api'), { recursive: true })
  await writeFile(
    path.join(project, 'package.json'),
    JSON.stringify({ private: true, workspaces: ['packages/*'] }),
    'utf8',
  )
  await writeFile(path.join(project, 'packages', 'web', 'package.json'), JSON.stringify({ name: '@fixture/web' }), 'utf8')
  await writeFile(path.join(project, 'packages', 'api', 'package.json'), JSON.stringify({ name: '@fixture/api' }), 'utf8')

  const inspected = await inspectProject(project, root)
  assert.deepEqual(
    inspected.components.map((component) => component.root),
    ['.', 'packages/api', 'packages/web'],
  )
  for (const component of inspected.components) assert.ok(component.kinds.includes('node'))
})

test('inspect distinguishes non-Git generic and static-web roots', async (t) => {
  const root = await makeFixture(t, 'generic static detection ')
  const generic = path.join(root, 'generic')
  const staticSite = path.join(root, 'static')
  await mkdir(generic, { recursive: true })
  await mkdir(staticSite, { recursive: true })
  await writeFile(path.join(generic, 'README.md'), '# No build manifest\n', 'utf8')
  await writeFile(path.join(staticSite, 'index.html'), '<main>static</main>\n', 'utf8')
  await writeFile(path.join(staticSite, 'styles.css'), 'main { display: block; }\n', 'utf8')

  const genericResult = await inspectProject(generic, root)
  const staticResult = await inspectProject(staticSite, root)
  assert.equal(genericResult.git, false)
  assert.deepEqual(genericResult.components, [{
    id: 'root',
    root: '.',
    kinds: ['generic'],
    evidence: [],
    confidence: 0.3,
  }])
  assert.equal(staticResult.git, false)
  const staticComponent = componentAt(staticResult, '.')
  assert.deepEqual(staticComponent.kinds, ['static-web'])
  assert.deepEqual(staticComponent.evidence, ['index.html', 'styles.css'])
})

async function createContext(t, prefix) {
  const root = await makeFixture(t, prefix)
  const project = path.join(root, 'project')
  const session = path.join(root, 'session.jsonl')
  const state = path.join(root, 'state.json')
  const rawHome = path.join(root, 'source-private-raw')
  await mkdir(project, { recursive: true })
  await writeFile(path.join(project, 'index.html'), '<main>baseline</main>\n', 'utf8')
  await writeSession(session, project)
  return { root, project, session, state, rawHome }
}

function baseState(overrides = {}) {
  return {
    objective: 'Continue the bounded fixture project',
    in_scope: ['local fixture files'],
    out_of_scope: ['external writes'],
    tasks: [
      doneTask(),
      {
        id: 'continue-local-work',
        title: 'Continue local work',
        status: 'NOT_DONE',
        dependencies: ['baseline'],
        evidence: [{ kind: 'user', ref: 'Continue this bounded project' }],
        next_step: 'Make the next local incremental change',
        validation: [],
      },
    ],
    decisions: [],
    deferrals: [],
    acceptance: [],
    verification: [],
    instructions: {
      project_files: [],
      global_candidate: null,
      memory_candidate: null,
      memory_sources: [],
    },
    skills: [],
    environment_requirements: {
      commands: [],
      environment_variables: [],
      mcp_namespaces: [],
    },
    exact_authorizations: [],
    limitations: [],
    ...overrides,
  }
}

function doneTask() {
  return {
    id: 'baseline',
    title: 'Baseline file exists',
    status: 'DONE',
    dependencies: [],
    evidence: [{ kind: 'file', path: 'index.html', ref: 'index.html is the verified baseline file' }],
    next_step: null,
    validation: [],
  }
}

function exactAuthorization(overrides = {}) {
  return {
    id: 'auth-deploy-preview',
    action: 'deploy',
    target: 'preview.example.invalid/site-a',
    intent: 'Publish the already-reviewed preview',
    constraints: ['branch=fixture', 'environment=preview'],
    account_requirement: 'authenticated-account=fixture-owner',
    preconditions: ['tests-pass'],
    source_ref: 'session:test-user-authorization',
    expires_at: null,
    effect: 'necessary-not-sufficient',
    receiver_permission_required: true,
    ...overrides,
  }
}

function authorizedTask(authorization) {
  return {
    id: 'authorized-preview',
    title: 'Prepare exact authorized preview action',
    status: 'NOT_DONE',
    dependencies: ['baseline'],
    evidence: [{ kind: 'user', ref: authorization.source_ref }],
    next_step: 'Prepare the preview action after all receiver permission gates',
    validation: [],
    authorization_id: authorization.id,
    authorization_match: {
      action: authorization.action,
      target: authorization.target,
      intent: authorization.intent,
      constraints: [...authorization.constraints],
      account_requirement: authorization.account_requirement,
      preconditions: [...authorization.preconditions],
    },
  }
}

async function exportSameMachine(ctx, state, { noSession = false } = {}) {
  await writeState(ctx.state, state)
  const args = [
    'export', '--project', ctx.project,
    '--state', ctx.state,
    '--mode', 'same-machine',
  ]
  if (noSession) args.push('--no-session')
  else {
    args.push(
      '--session', ctx.session,
      '--raw-home', ctx.rawHome,
      '--allow-weak-private-archive',
    )
  }
  const exported = await runJsonCli(args)
  assert.equal(exported.command, 'export')
  assert.equal(exported.mode, 'same-machine')
  assert.equal(path.resolve(exported.package_root), path.resolve(path.join(ctx.project, '.agent-handoff')))
  return exported
}

async function inspectProject(project, fixtureRoot) {
  const codexHome = path.join(fixtureRoot, 'empty-codex-home')
  await mkdir(codexHome, { recursive: true })
  return runJsonCli(['inspect', '--project', project, '--codex-home', codexHome])
}

function componentAt(report, root) {
  const component = report.components.find((item) => item.root === root)
  assert.ok(component, `missing component root ${root}: ${JSON.stringify(report.components)}`)
  return component
}

function findGate(report, id) {
  const gate = report.gates.find((item) => item.id === id)
  assert.ok(gate, `missing gate ${id}: ${JSON.stringify(report.gates)}`)
  return gate
}

async function writeState(file, state) {
  await writeFile(file, `${JSON.stringify(state, null, 2)}\n`, 'utf8')
}

async function writeSession(file, cwd) {
  const rows = [
    {
      timestamp: '2026-08-14T00:00:00.000Z',
      type: 'session_meta',
      payload: { id: `fixture-${path.basename(path.dirname(file))}`, cwd, source: 'test' },
    },
    {
      timestamp: '2026-08-14T00:00:01.000Z',
      type: 'response_item',
      payload: {
        type: 'message',
        role: 'user',
        content: [{ type: 'input_text', text: 'Continue this bounded test project.' }],
      },
    },
    {
      timestamp: '2026-08-14T00:00:02.000Z',
      type: 'response_item',
      payload: {
        type: 'message',
        role: 'assistant',
        content: [{ type: 'output_text', text: 'The baseline was recorded.' }],
      },
    },
  ]
  await writeFile(file, `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`, 'utf8')
}

async function makeFixture(t, prefix) {
  const root = await mkdtemp(path.join(tmpdir(), prefix))
  t.after(async () => {
    const resolved = path.resolve(root)
    const tempRoot = path.resolve(tmpdir())
    assert.ok(isInside(tempRoot, resolved), `refusing to clean non-temp fixture: ${resolved}`)
    await rm(resolved, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 })
  })
  return root
}

async function runJsonCli(args, options) {
  const result = await runCli(args, options)
  assert.equal(result.code, 0, `CLI failed (${args.join(' ')}):\n${result.stderr}\n${result.stdout}`)
  return parseJson(result.stdout)
}

function parseJson(output) {
  const trimmed = output.trim()
  assert.notEqual(trimmed, '', 'CLI must emit one JSON object')
  try {
    return JSON.parse(trimmed)
  } catch (error) {
    assert.fail(`CLI output is not valid JSON: ${error.message}\n${output}`)
  }
}

function runCli(args, { env = {} } = {}) {
  const childEnv = {
    ...process.env,
    USERDOMAIN: '',
    USERNAME: '',
    CI: '1',
    FORCE_COLOR: '0',
    NO_COLOR: '1',
    ...env,
  }
  for (const [name, value] of Object.entries(childEnv)) {
    if (value === undefined) delete childEnv[name]
  }
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI, ...args], {
      cwd: path.dirname(CLI),
      shell: false,
      windowsHide: true,
      env: childEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    const stdout = []
    const stderr = []
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      child.kill()
    }, TIMEOUT_MS)
    child.stdout.on('data', (chunk) => stdout.push(chunk))
    child.stderr.on('data', (chunk) => stderr.push(chunk))
    child.once('error', (error) => {
      clearTimeout(timer)
      reject(error)
    })
    child.once('close', (code, signal) => {
      clearTimeout(timer)
      const result = {
        code: code ?? -1,
        signal,
        stdout: Buffer.concat(stdout).toString('utf8'),
        stderr: Buffer.concat(stderr).toString('utf8'),
      }
      if (timedOut) reject(new Error(`CLI timed out: ${args.join(' ')}`))
      else resolve(result)
    })
  })
}

function runExternal(command, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      shell: false,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    const stdout = []
    const stderr = []
    child.stdout.on('data', (chunk) => stdout.push(chunk))
    child.stderr.on('data', (chunk) => stderr.push(chunk))
    child.once('error', reject)
    child.once('close', (code, signal) => resolve({
      code: code ?? -1,
      signal,
      stdout: Buffer.concat(stdout).toString('utf8'),
      stderr: Buffer.concat(stderr).toString('utf8'),
    }))
  })
}

async function exists(file) {
  try {
    await access(file)
    return true
  } catch {
    return false
  }
}

function isInside(parent, child) {
  const relative = path.relative(path.resolve(parent), path.resolve(child))
  return relative !== '' && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)
}
