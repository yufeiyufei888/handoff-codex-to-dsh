import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  access,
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

/**
 * Black-box CLI contract exercised by this file:
 *
 *   node scripts/handoff.mjs inspect
 *     --project <directory> [--codex-home <directory>]
 *
 *   node scripts/handoff.mjs export
 *     --project <directory> --session <codex-rollout.jsonl>
 *     --state <state.json> --mode portable --out <new-bundle-directory>
 *     --raw-home <source-private-directory> --allow-weak-private-archive
 *
 *   node scripts/handoff.mjs verify --bundle <bundle-directory>
 *
 *   node scripts/handoff.mjs restore
 *     --bundle <bundle-directory> --dest <new-empty-directory> [--apply]
 *
 *   node scripts/handoff.mjs resume-check
 *     --project <restored-directory> [--handoff <directory>]
 *     [--run-verification]
 *
 * The raw Codex JSONL is deliberately plaintext, but it must live only below
 * --raw-home on the source machine. A portable bundle contains a sanitized
 * transcript plus manifest.json and manifest.lock.json, never the raw JSONL.
 */

const TEST_FILE = fileURLToPath(import.meta.url)
const CLI = path.resolve(path.dirname(TEST_FILE), '..', 'handoff.mjs')
const TIMEOUT_MS = 60_000
const SECRET_MARKER = 'sk-testfixture-abcdefghijklmnopqrstuvwxyz0123456789'

before(async () => {
  assert.equal(
    await exists(CLI),
    true,
    `CLI is required by the black-box contract but does not exist: ${CLI}`,
  )
})

test('inspects, exports, verifies, restores, and resumes a non-Git project with Chinese and spaced paths', async (t) => {
  const fixture = await makeFixture(t, 'handoff non-git ')
  const project = path.join(fixture, '网页 项目 中文')
  const codexHome = path.join(fixture, 'Codex 私有目录')
  const session = path.join(codexHome, 'sessions', '2026', '08', '14', '会话 记录.jsonl')
  const state = path.join(fixture, '状态 记录.json')
  const bundle = path.join(fixture, '便携 交接包')
  const rawHome = path.join(fixture, '源机 私有 raw')
  const restored = path.join(fixture, '恢复 网页')

  await mkdir(path.join(project, 'src', '组件'), { recursive: true })
  await writeFile(path.join(project, 'index.html'), '<main>继续开发：中文首页</main>\n', 'utf8')
  await writeFile(path.join(project, 'src', '组件', '应用.js'), 'export const 状态 = "待完成"\n', 'utf8')
  await writeFile(path.join(project, 'AGENTS.md'), '# 项目规范\n- 保留现有页面内容。\n', 'utf8')
  await writeCodexSession(session, project, {
    userText: `继续完成网页开发。临时密钥 ${SECRET_MARKER} 只能保留在源机原始会话中。`,
    assistantText: '首页结构已完成；下一步实现响应式导航。',
  })
  await writeValidState(state)

  const inspected = await runJsonCli([
    'inspect', '--project', project, '--codex-home', codexHome,
  ])
  assert.equal(inspected.command, 'inspect')
  assert.equal(path.resolve(inspected.project), path.resolve(project))
  assert.equal(inspected.selection.status, 'unique-exact-cwd')
  assert.equal(path.resolve(inspected.selection.session.path), path.resolve(session))

  const exported = await exportPortable({ project, session, state, bundle, rawHome })
  assert.equal(exported.ready_to_resume, true)
  assert.equal(exported.next_task_id, 'responsive-navigation')
  assert.equal(await exists(path.join(bundle, 'manifest.json')), true)
  assert.equal(await exists(path.join(bundle, 'manifest.lock.json')), true)
  assert.equal(isInside(rawHome, exported.raw_archive), true)
  assert.equal(isInside(bundle, exported.raw_archive), false)

  const rawJsonl = (await walkFiles(exported.raw_archive)).filter((file) => file.endsWith('.jsonl'))
  assert.equal(rawJsonl.length, 1)
  assert.equal((await readFile(rawJsonl[0], 'utf8')).includes(SECRET_MARKER), true)

  const bundleFiles = await walkFiles(bundle)
  assert.equal(bundleFiles.some((file) => file.endsWith('.jsonl')), false, 'portable bundle must not contain raw JSONL')
  for (const file of bundleFiles) {
    const bytes = await readFile(file)
    assert.equal(
      bytes.includes(Buffer.from(SECRET_MARKER, 'utf8')),
      false,
      `${path.relative(bundle, file)} leaked plaintext from the source session`,
    )
  }
  const sanitized = await readFile(path.join(bundle, 'transcript.sanitized.md'), 'utf8')
  assert.equal(sanitized.includes(SECRET_MARKER), false)
  assert.match(sanitized, /\[REDACTED(?::[^\]]+)?\]/)
  const manifest = JSON.parse(await readFile(path.join(bundle, 'manifest.json'), 'utf8'))
  assert.equal(manifest.transcript_and_raw_archive.raw_archive.included_in_portable_bundle, false)
  assert.ok(manifest.transcript_and_raw_archive.redaction_findings.length > 0)
  assert.equal(JSON.stringify(manifest).includes(exported.raw_archive), false, 'portable manifest must not disclose raw-home location')

  const verified = await runJsonCli(['verify', '--bundle', bundle])
  assert.equal(verified.ok, true)
  assert.equal(verified.command, 'verify')

  const dryRun = await runJsonCli(['restore', '--bundle', bundle, '--dest', restored])
  assert.equal(dryRun.ok, true)
  assert.equal(dryRun.apply, false)
  assert.equal(dryRun.dry_run, true)
  assert.equal(await exists(restored), false, 'restore without --apply must not create the destination')

  const applied = await runJsonCli(['restore', '--bundle', bundle, '--dest', restored, '--apply'])
  assert.equal(applied.ok, true)
  assert.equal(applied.apply, true)
  assert.equal(applied.dry_run, false)
  assert.equal(await readFile(path.join(restored, 'index.html'), 'utf8'), '<main>继续开发：中文首页</main>\n')
  assert.equal(
    await readFile(path.join(restored, 'src', '组件', '应用.js'), 'utf8'),
    'export const 状态 = "待完成"\n',
  )
  assert.equal(await exists(path.join(restored, '.agent-handoff', 'manifest.json')), true)
  assert.equal(
    await exists(path.join(restored, '.agent-handoff', 'manifest.lock.json')),
    true,
    'portable restore must leave an active lock beside manifest.json',
  )

  const resume = await runJsonCli([
    'resume-check', '--project', restored,
    '--handoff', path.join(restored, '.agent-handoff'),
    '--run-verification',
  ])
  assert.equal(resume.ok, true)
  assert.equal(resume.command, 'resume-check')
  assert.equal(resume.checkpoint.next_task.id, 'responsive-navigation')
  assert.equal(resume.checkpoint.next_task.status, 'NOT_DONE')
  assert.equal(resume.continuation, 'continue-next-task-in-this-turn')
  const integrityGate = resume.gates.find((gate) => gate.id === 'G1_MANIFEST_INTEGRITY')
  assert.ok(integrityGate, 'resume-check must verify the restored handoff, not merely detect manifest.json')
  assert.equal(integrityGate.ok, true)
  assert.equal(resume.gates.some((gate) => gate.id === 'G1_MANIFEST_PRESENT'), false)
  const verificationGate = resume.gates.find((gate) => gate.id === 'G8_REQUIRED_COMMANDS')
  assert.equal(verificationGate.receipts[0].status, 'passed')
})

test('a non-Git .env is excluded and blocks an applied portable restore', async (t) => {
  const fixture = await makeFixture(t, 'handoff env blocker ')
  const { project, session, state, bundle, rawHome } = await createMinimalInputs(fixture)
  const envSecret = 'password=must-stay-on-source-machine'
  await writeFile(path.join(project, '.env'), `${envSecret}\n`, 'utf8')

  const exported = await exportPortable({ project, session, state, bundle, rawHome })
  assert.equal(exported.ready_to_resume, false)
  assert.match(exported.limitations.join('\n'), /Secret-like paths are excluded/i)

  const manifest = JSON.parse(await readFile(path.join(bundle, 'manifest.json'), 'utf8'))
  assert.equal(manifest.git_or_snapshot_state.portable_ready, false)
  assert.deepEqual(manifest.git_or_snapshot_state.excluded_paths, ['.env'])
  assert.equal(await exists(path.join(bundle, 'project', 'workspace-snapshot', '.env')), false)
  for (const file of await walkFiles(bundle)) {
    assert.equal((await readFile(file)).includes(Buffer.from(envSecret)), false, `${file} leaked .env content`)
  }

  const destination = path.join(fixture, 'blocked restore')
  const result = await runCli(['restore', '--bundle', bundle, '--dest', destination, '--apply'])
  assert.notEqual(result.code, 0)
  const failure = parseJson(result.stderr)
  assert.equal(failure.code, 'PORTABLE_BLOCKED')
  assert.equal(await exists(destination), false)
})

test('round-trips Git HEAD plus staged, unstaged, and untracked state', async (t) => {
  const fixture = await makeFixture(t, 'handoff git dirty ')
  const project = path.join(fixture, '源码 项目')
  const session = path.join(fixture, 'codex rollout.jsonl')
  const state = path.join(fixture, 'state.json')
  const bundle = path.join(fixture, 'handoff package')
  const rawHome = path.join(fixture, 'private raw')
  const restored = path.join(fixture, 'restored 项目')

  await mkdir(path.join(project, 'assets'), { recursive: true })
  await git(project, ['init'])
  await git(project, ['config', 'user.name', 'Handoff Test'])
  await git(project, ['config', 'user.email', 'handoff@example.invalid'])
  await git(project, ['config', 'core.autocrlf', 'false'])
  await writeFile(path.join(project, 'index.html'), '<main>baseline</main>\n', 'utf8')
  await writeFile(path.join(project, 'app.js'), 'export const version = 1\n', 'utf8')
  await writeFile(path.join(project, '.gitignore'), 'node_modules/\n', 'utf8')
  await git(project, ['add', '.'])
  await git(project, ['commit', '-m', 'baseline'])

  await writeFile(path.join(project, 'index.html'), '<main>staged</main>\n', 'utf8')
  await git(project, ['add', 'index.html'])
  await writeFile(path.join(project, 'index.html'), '<main>staged then unstaged</main>\n', 'utf8')
  await writeFile(path.join(project, 'app.js'), 'export const version = 2\n', 'utf8')
  await writeFile(path.join(project, 'assets', '中文 图标.svg'), '<svg><text>图标</text></svg>\n', 'utf8')
  await writeCodexSession(session, project)
  await writeValidState(state)

  const sourceHead = (await git(project, ['rev-parse', 'HEAD'])).stdout.trim()
  const sourceStatus = (await git(project, ['status', '--porcelain=v2', '-z', '--untracked-files=all'])).stdout
  assert.match(sourceStatus, /index\.html/)
  assert.match(sourceStatus, /app\.js/)
  assert.match(sourceStatus, /中文 图标\.svg/)

  const exported = await exportPortable({ project, session, state, bundle, rawHome })
  assert.equal(exported.ready_to_resume, true)
  const applied = await runJsonCli(['restore', '--bundle', bundle, '--dest', restored, '--apply'])
  assert.equal(applied.parity.ok, true)

  const restoredHead = (await git(restored, ['rev-parse', 'HEAD'])).stdout.trim()
  const restoredStatus = (await git(restored, ['status', '--porcelain=v2', '-z', '--untracked-files=all'])).stdout
  assert.equal(restoredHead, sourceHead)
  assert.equal(restoredStatus, sourceStatus)
  for (const relative of ['index.html', 'app.js', path.join('assets', '中文 图标.svg')]) {
    assert.equal(await sha256File(path.join(restored, relative)), await sha256File(path.join(project, relative)))
  }
})

test('verify detects a corrupted file hash', async (t) => {
  const fixture = await makeFixture(t, 'handoff corrupt hash ')
  const ctx = await createMinimalInputs(fixture)
  await exportPortable(ctx)

  const handoffFile = path.join(ctx.bundle, 'HANDOFF.md')
  const original = await readFile(handoffFile)
  await writeFile(handoffFile, Buffer.concat([original, Buffer.from('\ncorrupted\n')]))

  const result = await runCli(['verify', '--bundle', ctx.bundle])
  assert.equal(result.code, 2)
  const report = parseJson(result.stdout)
  assert.equal(report.ok, false)
  assert.equal(report.command, 'verify')
  assert.ok(report.failures.some((failure) => failure.path === 'HANDOFF.md'))
  assert.ok(report.failures.some((failure) => /size mismatch|sha256 mismatch/i.test(failure.reason)))
})

test('restore preserves a non-empty destination and rejects a self-consistent traversal path', async (t) => {
  const fixture = await makeFixture(t, 'handoff path safety ')
  const ctx = await createMinimalInputs(fixture)
  await exportPortable(ctx)

  const occupied = path.join(fixture, 'occupied target')
  await mkdir(occupied)
  await writeFile(path.join(occupied, 'keep.txt'), 'must survive\n', 'utf8')
  const occupiedResult = await runCli([
    'restore', '--bundle', ctx.bundle, '--dest', occupied, '--apply',
  ])
  assert.notEqual(occupiedResult.code, 0)
  assert.equal(parseJson(occupiedResult.stderr).code, 'DESTINATION_NOT_EMPTY')
  assert.equal(await readFile(path.join(occupied, 'keep.txt'), 'utf8'), 'must survive\n')

  const manifestPath = path.join(ctx.bundle, 'manifest.json')
  const lockPath = path.join(ctx.bundle, 'manifest.lock.json')
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'))
  assert.ok(manifest.git_or_snapshot_state.file_index.length > 0)
  manifest.git_or_snapshot_state.file_index[0].path = '../escaped-from-handoff.txt'
  await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8')

  // Keep the tampered manifest internally hash-consistent so restore reaches
  // the path-containment gate instead of stopping at the integrity gate.
  const lock = JSON.parse(await readFile(lockPath, 'utf8'))
  lock.manifest_sha256 = sha256Text(canonicalJson(manifest))
  await writeFile(lockPath, `${JSON.stringify(lock, null, 2)}\n`, 'utf8')
  const unsafeVerify = await runCli(['verify', '--bundle', ctx.bundle])
  assert.notEqual(unsafeVerify.code, 0)
  assert.equal(parseJson(unsafeVerify.stderr).code, 'PATH_SAFETY')

  const destination = path.join(fixture, 'empty target')
  const escaped = path.join(fixture, 'escaped-from-handoff.txt')
  const traversalResult = await runCli([
    'restore', '--bundle', ctx.bundle, '--dest', destination, '--apply',
  ])
  assert.notEqual(traversalResult.code, 0)
  const traversalFailure = parseJson(traversalResult.stderr)
  assert.equal(traversalFailure.code, 'PATH_SAFETY')
  assert.equal(await exists(escaped), false)
  assert.equal(await exists(destination), false, 'unsafe bundles must fail before creating a restore destination')
})

async function createMinimalInputs(fixture) {
  const project = path.join(fixture, 'project')
  const session = path.join(fixture, 'session.jsonl')
  const state = path.join(fixture, 'state.json')
  const bundle = path.join(fixture, 'bundle')
  const rawHome = path.join(fixture, 'raw-home')
  await mkdir(project, { recursive: true })
  await writeFile(path.join(project, 'index.html'), '<main>fixture</main>\n', 'utf8')
  await writeCodexSession(session, project)
  await writeValidState(state)
  return { project, session, state, bundle, rawHome }
}

async function exportPortable({ project, session, state, bundle, rawHome }) {
  const exported = await runJsonCli([
    'export',
    '--project', project,
    '--session', session,
    '--state', state,
    '--mode', 'portable',
    '--out', bundle,
    '--raw-home', rawHome,
    '--allow-weak-private-archive',
  ])
  assert.equal(exported.ok, true)
  assert.equal(exported.command, 'export')
  assert.equal(exported.mode, 'portable')
  assert.equal(path.resolve(exported.package_root), path.resolve(bundle))
  return exported
}

async function writeValidState(file) {
  const state = {
    objective: '继续完成网页内容开发并保持已有成果。',
    in_scope: ['网页内容与响应式导航'],
    out_of_scope: ['部署和外部账号操作'],
    tasks: [
      {
        id: 'page-shell',
        title: '完成网页基础结构',
        status: 'DONE',
        dependencies: [],
        evidence: [{ kind: 'file', ref: 'index.html' }],
        next_step: null,
        validation: ['index.html 已存在'],
      },
      {
        id: 'responsive-navigation',
        title: '实现响应式导航',
        status: 'NOT_DONE',
        dependencies: ['page-shell'],
        evidence: [{ kind: 'handoff', ref: '用户要求继续下一项网页开发任务' }],
        next_step: '先读取现有页面，再实现响应式导航并运行最小验证。',
        validation: ['移动端和桌面端导航均可用'],
      },
    ],
    decisions: [{ summary: '保留现有页面结构，进行增量开发。' }],
    deferrals: [],
    acceptance: [{ id: 'navigation-visible', status: 'pending' }],
    verification: [
      {
        id: 'index-smoke',
        layer: 'static',
        safe_auto: true,
        command: [
          process.execPath,
          '-e',
          "const fs=require('node:fs');if(!fs.readFileSync('index.html','utf8').includes('<main>'))process.exit(3)",
        ],
        expected_exit: 0,
        network: false,
        external_write: false,
      },
    ],
    instructions: { project_files: ['AGENTS.md'], global_candidate: null, memory_sources: [] },
    skills: [],
    environment_requirements: { commands: ['node'], environment_variables: [], mcp_namespaces: [] },
    exact_authorizations: [],
    limitations: [],
  }
  await mkdir(path.dirname(file), { recursive: true })
  await writeFile(file, `${JSON.stringify(state, null, 2)}\n`, 'utf8')
}

async function writeCodexSession(file, cwd, overrides = {}) {
  const sessionId = `test-session-${sha256Text(path.resolve(cwd)).slice(0, 24)}`
  const rows = [
    {
      timestamp: '2026-08-14T00:00:00.000Z',
      type: 'session_meta',
      payload: { id: sessionId, cwd, source: 'test' },
    },
    {
      timestamp: '2026-08-14T00:00:01.000Z',
      type: 'response_item',
      payload: {
        type: 'message',
        role: 'user',
        content: [{ type: 'input_text', text: overrides.userText ?? '继续完成网页开发。' }],
      },
    },
    {
      timestamp: '2026-08-14T00:00:02.000Z',
      type: 'response_item',
      payload: {
        type: 'message',
        role: 'assistant',
        content: [{ type: 'output_text', text: overrides.assistantText ?? '已记录当前开发状态。' }],
      },
    },
  ]
  await mkdir(path.dirname(file), { recursive: true })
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

async function runJsonCli(args) {
  const result = await runCli(args)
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

async function runCli(args) {
  return runProcess(process.execPath, [CLI, ...args], {
    cwd: path.dirname(CLI),
    // Exercise the explicitly requested weak-private-archive fallback without
    // mutating the real Windows ACL of a test runner account.
    env: { ...process.env, USERDOMAIN: '', USERNAME: '' },
  })
}

async function git(cwd, args) {
  const result = await runProcess('git', ['-c', `safe.directory=${cwd}`, ...args], { cwd })
  assert.equal(result.code, 0, `git ${args.join(' ')} failed:\n${result.stderr}`)
  return result
}

function runProcess(command, args, { cwd, env = process.env }) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd,
      shell: false,
      windowsHide: true,
      env: { ...env, CI: '1', FORCE_COLOR: '0', NO_COLOR: '1' },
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
      if (timedOut) {
        reject(new Error(`process timed out after ${TIMEOUT_MS} ms: ${command} ${args.join(' ')}`))
      } else {
        resolve(result)
      }
    })
  })
}

async function walkFiles(root) {
  const files = []
  const entries = await readdir(root, { withFileTypes: true })
  for (const entry of entries) {
    const absolute = path.join(root, entry.name)
    if (entry.isDirectory()) files.push(...await walkFiles(absolute))
    else if (entry.isFile()) files.push(absolute)
  }
  return files.sort((a, b) => a.localeCompare(b, 'en'))
}

async function sha256File(file) {
  return sha256Buffer(await readFile(file))
}

function sha256Text(text) {
  return sha256Buffer(Buffer.from(text, 'utf8'))
}

function sha256Buffer(buffer) {
  return createHash('sha256').update(buffer).digest('hex')
}

function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(',')}]`
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`
  }
  return JSON.stringify(value)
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
  return relative !== '' && !relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative)
}
