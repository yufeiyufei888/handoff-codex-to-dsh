import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  access,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { before, test } from 'node:test'

const TEST_FILE = fileURLToPath(import.meta.url)
const CLI = path.resolve(path.dirname(TEST_FILE), '..', 'handoff.mjs')
const PROCESS_TIMEOUT_MS = 120_000

before(async () => {
  assert.equal(await exists(CLI), true, `handoff CLI is missing: ${CLI}`)
  const version = await runProcess('git', ['--version'])
  assert.equal(version.code, 0, version.stderr.toString('utf8'))
})

test('Git portable restore exactly preserves staged and unstaged binary changes, rename, delete, and untracked files', { timeout: PROCESS_TIMEOUT_MS }, async (t) => {
  const fixture = await makeFixture(t, 'handoff-git-advanced-')
  const project = path.join(fixture, 'source repo')
  await initRepository(project)

  await mkdir(path.join(project, 'assets'), { recursive: true })
  await writeFile(path.join(project, 'mixed.bin'), binary(1))
  await writeFile(path.join(project, 'staged-only.bin'), binary(2))
  await writeFile(path.join(project, 'unstaged-only.bin'), binary(3))
  await writeFile(path.join(project, 'rename-source.txt'), 'rename baseline\n', 'utf8')
  await writeFile(path.join(project, 'delete-me.txt'), 'delete baseline\n', 'utf8')
  await writeFile(path.join(project, 'README.md'), '# Advanced Git fixture\n', 'utf8')
  await commitAll(project, 'baseline')

  await writeFile(path.join(project, 'mixed.bin'), binary(11))
  await git(project, ['add', 'mixed.bin'])
  await writeFile(path.join(project, 'mixed.bin'), binary(12))

  await writeFile(path.join(project, 'staged-only.bin'), binary(21))
  await git(project, ['add', 'staged-only.bin'])
  await writeFile(path.join(project, 'unstaged-only.bin'), binary(31))

  await git(project, ['mv', 'rename-source.txt', 'renamed target.txt'])
  await writeFile(path.join(project, 'renamed target.txt'), 'rename baseline\nunstaged tail\n', 'utf8')
  await git(project, ['rm', 'delete-me.txt'])
  await writeFile(path.join(project, 'assets', 'untracked payload.bin'), binary(41))

  const source = await captureGitEvidence(project)
  assert.match(source.status.toString('utf8'), /mixed\.bin/)
  assert.match(source.status.toString('utf8'), /renamed target\.txt/)
  assert.match(source.status.toString('utf8'), /delete-me\.txt/)
  assert.match(source.status.toString('utf8'), /untracked payload\.bin/)

  const transfer = await prepareTransfer(fixture, project)
  await exportPortableOk(transfer)
  const manifest = JSON.parse(await readFile(path.join(transfer.bundle, 'manifest.json'), 'utf8'))
  assert.equal(manifest.git_or_snapshot_state.portable_ready, true)

  const restored = path.join(fixture, 'restored repo')
  const restore = await runJsonCli([
    'restore', '--bundle', transfer.bundle, '--dest', restored, '--apply',
  ])
  assert.equal(restore.ok, true)
  assert.equal(restore.parity.ok, true)

  const received = await captureGitEvidence(restored)
  assert.deepEqual(received.head, source.head)
  assert.deepEqual(received.status, source.status)
  assert.deepEqual(received.index, source.index)
  assert.deepEqual(received.stagedDiff, source.stagedDiff)
  assert.deepEqual(received.unstagedDiff, source.unstagedDiff)

  for (const relative of [
    'mixed.bin',
    'staged-only.bin',
    'unstaged-only.bin',
    'renamed target.txt',
    path.join('assets', 'untracked payload.bin'),
  ]) {
    assert.deepEqual(await readFile(path.join(restored, relative)), await readFile(path.join(project, relative)))
  }
  assert.equal(await exists(path.join(restored, 'rename-source.txt')), false)
  assert.equal(await exists(path.join(restored, 'delete-me.txt')), false)
})

test('Git portable restore preserves clean LF and CRLF working-tree bytes under core.autocrlf', { timeout: PROCESS_TIMEOUT_MS }, async (t) => {
  const fixture = await makeFixture(t, 'handoff-git-eol-')
  const project = path.join(fixture, 'source repo')
  await initRepository(project)
  await git(project, ['config', 'core.autocrlf', 'true'])
  await writeFile(path.join(project, 'kept-lf.txt'), 'alpha\nbeta\n', 'utf8')
  await writeFile(path.join(project, 'kept-crlf.txt'), 'one\ntwo\n', 'utf8')
  await commitAll(project, 'line ending baseline')
  await rm(path.join(project, 'kept-crlf.txt'))
  await git(project, ['checkout', '--', 'kept-crlf.txt'])

  assert.match((await readFile(path.join(project, 'kept-crlf.txt'))).toString('binary'), /\r\n/)
  assert.doesNotMatch((await readFile(path.join(project, 'kept-lf.txt'))).toString('binary'), /\r\n/)

  const clean = await git(project, ['status', '--porcelain=v2', '-z'])
  assert.equal(clean.stdout.length, 0, 'CRLF conversion should remain Git-clean in the source')

  const transfer = await prepareTransfer(fixture, project)
  await exportPortableOk(transfer)
  const manifest = JSON.parse(await readFile(path.join(transfer.bundle, 'manifest.json'), 'utf8'))
  assert.deepEqual(manifest.git_or_snapshot_state.byte_exact_overlay_paths, ['kept-crlf.txt'])

  const restored = path.join(fixture, 'restored repo')
  const restoreResult = await runCli(['restore', '--bundle', transfer.bundle, '--dest', restored, '--apply'])
  if (restoreResult.code !== 0) {
    const status = await git(restored, ['status', '--porcelain=v2', '-z'], { allowFailure: true })
    const eol = await git(restored, ['ls-files', '--eol'], { allowFailure: true })
    const diff = await git(restored, ['diff', '--binary'], { allowFailure: true })
    const autocrlf = await git(restored, ['config', '--get', 'core.autocrlf'], { allowFailure: true })
    assert.equal(restoreResult.code, 0, `${diagnostic('CLI restore failed', restoreResult)}\nstatus=${JSON.stringify(status.stdout.toString('utf8'))}\nautocrlf=${autocrlf.stdout.toString('utf8')}\neol=${eol.stdout.toString('utf8')}\ndiff=${diff.stdout.toString('utf8')}`)
  }
  const restore = parseJson(restoreResult.stdout)
  assert.equal(restore.parity.ok, true)
  assert.deepEqual(await readFile(path.join(restored, 'kept-lf.txt')), await readFile(path.join(project, 'kept-lf.txt')))
  assert.deepEqual(await readFile(path.join(restored, 'kept-crlf.txt')), await readFile(path.join(project, 'kept-crlf.txt')))
  assert.equal((await git(restored, ['status', '--porcelain=v2', '-z'])).stdout.length, 0)
})

test('an unmerged index is an explicit portable blocker', { timeout: PROCESS_TIMEOUT_MS }, async (t) => {
  const fixture = await makeFixture(t, 'handoff-git-unmerged-')
  const project = path.join(fixture, 'repo')
  await initRepository(project)
  await writeFile(path.join(project, 'conflict.txt'), 'base\n', 'utf8')
  await commitAll(project, 'base')

  await git(project, ['switch', '-c', 'topic'])
  await writeFile(path.join(project, 'conflict.txt'), 'topic\n', 'utf8')
  await commitAll(project, 'topic change')
  await git(project, ['switch', 'main'])
  await writeFile(path.join(project, 'conflict.txt'), 'main\n', 'utf8')
  await commitAll(project, 'main change')
  const merge = await git(project, ['merge', 'topic'], { allowFailure: true })
  assert.notEqual(merge.code, 0, 'fixture must contain an unresolved merge')
  assert.match((await git(project, ['status', '--porcelain=v2'])).stdout.toString('utf8'), /^u /m)

  await expectPortableBlocker(await prepareTransfer(fixture, project), /unmerged|merge conflict|conflict/i)
})

test('intent-to-add is an explicit portable blocker', { timeout: PROCESS_TIMEOUT_MS }, async (t) => {
  const fixture = await makeFixture(t, 'handoff-git-ita-')
  const project = path.join(fixture, 'repo')
  await initRepository(project)
  await writeFile(path.join(project, 'README.md'), '# baseline\n', 'utf8')
  await commitAll(project, 'base')
  await writeFile(path.join(project, 'intent.txt'), 'intent-to-add content\n', 'utf8')
  await git(project, ['add', '-N', 'intent.txt'])
  assert.match((await git(project, ['status', '--porcelain=v2'])).stdout.toString('utf8'), /intent\.txt/)

  await expectPortableBlocker(await prepareTransfer(fixture, project), /intent[- ]to[- ]add|index.*intent/i)
})

test('a Git submodule is recorded as a portable blocker', { timeout: PROCESS_TIMEOUT_MS }, async (t) => {
  const fixture = await makeFixture(t, 'handoff-git-submodule-')
  const child = path.join(fixture, 'child repo')
  await initRepository(child)
  await writeFile(path.join(child, 'child.txt'), 'submodule content\n', 'utf8')
  await commitAll(child, 'child base')

  const project = path.join(fixture, 'repo')
  await initRepository(project)
  await writeFile(path.join(project, 'README.md'), '# parent\n', 'utf8')
  await commitAll(project, 'parent base')
  await git(project, [
    '-c', 'protocol.file.allow=always',
    'submodule', 'add', child, 'vendor/submodule',
  ])
  await git(project, ['commit', '-m', 'add submodule'])
  assert.match((await git(project, ['submodule', 'status', '--recursive'])).stdout.toString('utf8'), /vendor\/submodule/)

  await expectPortableBlocker(await prepareTransfer(fixture, project), /submodule/i)
})

test('Git LFS attributes are recorded as a portable blocker without requiring git-lfs', { timeout: PROCESS_TIMEOUT_MS }, async (t) => {
  const fixture = await makeFixture(t, 'handoff-git-lfs-')
  const project = path.join(fixture, 'repo')
  await initRepository(project)
  await writeFile(path.join(project, 'asset.bin'), binary(5))
  await commitAll(project, 'asset before attributes')
  await writeFile(path.join(project, '.gitattributes'), '*.bin filter=lfs diff=lfs merge=lfs -text\n', 'utf8')
  await git(project, ['add', '.gitattributes'])
  await git(project, ['commit', '-m', 'declare LFS'])

  await expectPortableBlocker(await prepareTransfer(fixture, project), /git lfs|\blfs\b/i)
})

test('a secret-like path in reachable Git history blocks portable export', { timeout: PROCESS_TIMEOUT_MS }, async (t) => {
  const fixture = await makeFixture(t, 'handoff-git-history-path-')
  const project = path.join(fixture, 'repo')
  await initRepository(project)
  await writeFile(path.join(project, '.env'), 'SAFE_TEST_TOKEN=historical-path-only-value\n', 'utf8')
  await commitAll(project, 'historical secret path')
  await git(project, ['rm', '.env'])
  await git(project, ['commit', '-m', 'remove historical path'])
  assert.match((await git(project, ['show', 'HEAD^:.env'])).stdout.toString('utf8'), /historical-path-only-value/)

  await expectPortableBlocker(await prepareTransfer(fixture, project), /secret|credential|history/i)
})

test('a secret-like value in reachable Git history blocks portable export', { timeout: PROCESS_TIMEOUT_MS }, async (t) => {
  const fixture = await makeFixture(t, 'handoff-git-history-value-')
  const project = path.join(fixture, 'repo')
  await initRepository(project)
  await writeFile(path.join(project, 'config.txt'), 'password=historical-value-only-123456\n', 'utf8')
  await commitAll(project, 'historical secret value')
  await writeFile(path.join(project, 'config.txt'), 'mode=safe\n', 'utf8')
  await commitAll(project, 'replace historical value')
  assert.match((await git(project, ['show', 'HEAD^:config.txt'])).stdout.toString('utf8'), /password=historical-value/)

  await expectPortableBlocker(await prepareTransfer(fixture, project), /secret|credential|history/i)
})

test('restore parity failure does not install the receiver Skill or transferred Skills', { timeout: PROCESS_TIMEOUT_MS }, async (t) => {
  const fixture = await makeFixture(t, 'handoff-parity-skills-')
  const project = path.join(fixture, 'plain project')
  await mkdir(project, { recursive: true })
  await writeFile(path.join(project, 'index.html'), '<main>source bytes</main>\n', 'utf8')

  const helperSkill = path.join(fixture, 'source skills', 'portable-helper')
  await mkdir(helperSkill, { recursive: true })
  await writeFile(
    path.join(helperSkill, 'SKILL.md'),
    '---\nname: portable-helper\ndescription: A portable fixture Skill.\n---\n\n# Portable helper\n',
    'utf8',
  )

  const transfer = await prepareTransfer(fixture, project, {
    skills: [{ name: 'portable-helper', required: false, source: helperSkill }],
  })
  await exportPortableOk(transfer)
  assert.equal(await exists(path.join(transfer.bundle, 'skills', 'portable-helper', 'SKILL.md')), true)

  const payload = path.join(transfer.bundle, 'project', 'workspace-snapshot', 'index.html')
  await writeFile(payload, '<main>tampered after export</main>\n', 'utf8')
  await refreshLockEntry(transfer.bundle, 'project/workspace-snapshot/index.html')
  const verified = await runJsonCli(['verify', '--bundle', transfer.bundle])
  assert.equal(verified.ok, true, 'fixture tampering must remain transport-integrity consistent')

  const destination = path.join(fixture, 'restore destination')
  const restored = await runCli([
    'restore', '--bundle', transfer.bundle, '--dest', destination, '--apply',
  ])
  assert.notEqual(restored.code, 0, 'parity mismatch must fail restore')
  assert.equal(
    await exists(path.join(destination, '.agents', 'skills', 'handoff-codex-to-dsh', 'SKILL.md')),
    false,
    'receiver Skill must not be installed after parity failure',
  )
  assert.equal(
    await exists(path.join(destination, '.agents', 'skills', 'portable-helper', 'SKILL.md')),
    false,
    'transferred Skills must not be installed after parity failure',
  )
})

async function prepareTransfer(fixture, project, overrides = {}) {
  const state = path.join(fixture, `state-${createHash('sha256').update(project).digest('hex').slice(0, 8)}.json`)
  const bundle = path.join(fixture, 'portable bundle')
  await writeState(state, overrides)
  return { project, state, bundle }
}

async function writeState(file, overrides = {}) {
  const state = {
    objective: 'Continue the project after an exact handoff.',
    in_scope: ['local implementation and verification'],
    out_of_scope: ['deployment and external writes'],
    tasks: [{
      id: 'continue-project',
      title: 'Continue the first unfinished task',
      status: 'NOT_DONE',
      dependencies: [],
      evidence: [{ kind: 'handoff', ref: 'Advanced black-box fixture.' }],
      next_step: 'Inspect the restored state and continue locally.',
      validation: ['Workspace parity remains exact.'],
    }],
    decisions: [],
    deferrals: [],
    acceptance: [],
    verification: [],
    instructions: { project_files: [], global_candidate: null, memory_sources: [] },
    skills: overrides.skills || [],
    environment_requirements: { commands: [], environment_variables: [], mcp_namespaces: [] },
    exact_authorizations: [],
    limitations: [],
  }
  await writeFile(file, `${JSON.stringify(state, null, 2)}\n`, 'utf8')
}

async function exportPortableOk(transfer) {
  const result = await runCli(exportArguments(transfer))
  assert.equal(result.code, 0, diagnostic('portable export failed', result))
  const output = parseJson(result.stdout)
  assert.equal(output.ok, true)
  return output
}

async function expectPortableBlocker(transfer, expectedPattern) {
  const result = await runCli(exportArguments(transfer))
  if (result.code !== 0) {
    assert.match(`${result.stdout.toString('utf8')}\n${result.stderr.toString('utf8')}`, expectedPattern)
    return
  }

  const output = parseJson(result.stdout)
  const manifest = JSON.parse(await readFile(path.join(transfer.bundle, 'manifest.json'), 'utf8'))
  const reasons = [
    ...(output.limitations || []),
    ...(manifest.limitations || []),
    ...(manifest.git_or_snapshot_state.portable_blockers || []),
  ].join('\n')
  assert.equal(output.ready_to_resume, false, `export incorrectly reported ready:\n${reasons}`)
  assert.equal(manifest.git_or_snapshot_state.portable_ready, false, `manifest incorrectly reported portable:\n${reasons}`)
  assert.match(reasons, expectedPattern)
}

function exportArguments({ project, state, bundle }) {
  return [
    'export',
    '--project', project,
    '--state', state,
    '--mode', 'portable',
    '--out', bundle,
    '--no-session',
  ]
}

async function refreshLockEntry(bundle, relative) {
  const lockPath = path.join(bundle, 'manifest.lock.json')
  const lock = JSON.parse(await readFile(lockPath, 'utf8'))
  const normalized = relative.replaceAll('\\', '/')
  const entry = lock.files.find((item) => item.path === normalized)
  assert.ok(entry, `lock entry is missing: ${normalized}`)
  const bytes = await readFile(path.join(bundle, ...normalized.split('/')))
  entry.bytes = bytes.length
  entry.sha256 = sha256(bytes)
  lock.root_digest = sha256(Buffer.from(canonicalJson(lock.files)))
  await writeFile(lockPath, `${JSON.stringify(lock, null, 2)}\n`, 'utf8')
}

async function captureGitEvidence(repository) {
  const [head, status, index, stagedDiff, unstagedDiff] = await Promise.all([
    git(repository, ['rev-parse', 'HEAD']),
    git(repository, ['status', '--porcelain=v2', '-z', '--untracked-files=all']),
    git(repository, ['ls-files', '--stage', '-z']),
    git(repository, ['diff', '--cached', '--binary', '--full-index', '--no-ext-diff']),
    git(repository, ['diff', '--binary', '--full-index', '--no-ext-diff']),
  ])
  return {
    head: head.stdout.toString('utf8').trim(),
    status: status.stdout,
    index: index.stdout,
    stagedDiff: stagedDiff.stdout,
    unstagedDiff: unstagedDiff.stdout,
  }
}

async function initRepository(repository) {
  await mkdir(repository, { recursive: true })
  await git(repository, ['init', '-b', 'main'])
  await git(repository, ['config', 'user.name', 'Handoff Advanced Test'])
  await git(repository, ['config', 'user.email', 'handoff-advanced@example.invalid'])
  await git(repository, ['config', 'core.autocrlf', 'false'])
  await git(repository, ['config', 'core.filemode', 'false'])
}

async function commitAll(repository, message) {
  await git(repository, ['add', '-A'])
  await git(repository, ['commit', '-m', message])
}

async function git(repository, args, options = {}) {
  const result = await runProcess('git', [
    '-c', `safe.directory=${path.resolve(repository)}`,
    '-C', repository,
    ...args,
  ])
  if (!options.allowFailure && result.code !== 0) {
    throw new Error(diagnostic(`git ${args.join(' ')} failed`, result))
  }
  return result
}

async function runJsonCli(args) {
  const result = await runCli(args)
  assert.equal(result.code, 0, diagnostic(`CLI ${args[0]} failed`, result))
  return parseJson(result.stdout)
}

function runCli(args) {
  return runProcess(process.execPath, [CLI, ...args])
}

async function runProcess(executable, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(executable, args, {
      windowsHide: true,
      shell: false,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    const stdout = []
    const stderr = []
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      child.kill()
    }, PROCESS_TIMEOUT_MS)
    child.stdout.on('data', (chunk) => stdout.push(chunk))
    child.stderr.on('data', (chunk) => stderr.push(chunk))
    child.on('error', (error) => {
      clearTimeout(timer)
      reject(error)
    })
    child.on('close', (code, signal) => {
      clearTimeout(timer)
      if (timedOut) {
        reject(new Error(`${executable} timed out after ${PROCESS_TIMEOUT_MS} ms`))
        return
      }
      resolve({
        code: code ?? -1,
        signal,
        stdout: Buffer.concat(stdout),
        stderr: Buffer.concat(stderr),
      })
    })
  })
}

async function makeFixture(t, prefix) {
  const fixture = await mkdtemp(path.join(tmpdir(), prefix))
  t.after(async () => {
    await rm(fixture, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  })
  return fixture
}

function binary(seed) {
  const bytes = Buffer.alloc(1024)
  for (let index = 0; index < bytes.length; index += 1) {
    bytes[index] = (index * 37 + seed * 53) % 256
  }
  return bytes
}

function canonicalize(value) {
  if (Array.isArray(value)) return value.map(canonicalize)
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value).sort().map((key) => [key, canonicalize(value[key])]))
  }
  return value
}

function canonicalJson(value) {
  return JSON.stringify(canonicalize(value))
}

function sha256(value) {
  return createHash('sha256').update(value).digest('hex')
}

function parseJson(value) {
  const text = Buffer.isBuffer(value) ? value.toString('utf8') : String(value)
  try {
    return JSON.parse(text)
  } catch (error) {
    throw new Error(`Expected JSON, received:\n${text}\n${error.message}`)
  }
}

function diagnostic(message, result) {
  return `${message}\nexit=${result.code}\nstdout:\n${result.stdout.toString('utf8')}\nstderr:\n${result.stderr.toString('utf8')}`
}

async function exists(target) {
  try {
    await access(target)
    return true
  } catch {
    return false
  }
}
