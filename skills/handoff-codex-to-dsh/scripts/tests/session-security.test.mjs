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

const TEST_FILE = fileURLToPath(import.meta.url)
const CLI = path.resolve(path.dirname(TEST_FILE), '..', 'handoff.mjs')
const TIMEOUT_MS = 60_000

before(async () => {
  assert.equal(await exists(CLI), true, `handoff CLI is missing: ${CLI}`)
})

test('cuts JSONL at the last complete line and recursively archives child and subagent sessions', async (t) => {
  const fixture = await makeFixture(t, 'handoff session chain ')
  const ctx = await createBaseContext(fixture, 'chain')
  const sessionsDir = path.join(ctx.codexHome, 'sessions', '2026', '08', '14')
  const primaryPath = path.join(sessionsDir, 'primary.jsonl')
  const childPath = path.join(sessionsDir, 'child.jsonl')
  const subagentPath = path.join(sessionsDir, 'subagent.jsonl')
  const primaryId = 'test-primary-session'
  const childId = 'test-direct-child'
  const subagentId = 'test-second-level-subagent'
  const primarySecret = 'sk-primaryfixture-abcdefghijklmnopqrstuvwxyz012345'
  const childSecret = 'ghp_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA'
  const subagentSecret = 'SubagentBearerToken1234567890'
  const incompleteTail = '{"type":"response_item","payload":{"role":"user","text":"INCOMPLETE-SHOULD-NOT-ARCHIVE"'

  const primary = await writeSession(primaryPath, {
    id: primaryId,
    cwd: ctx.project,
    messages: [
      { role: 'user', text: `Primary secret ${primarySecret}` },
      { role: 'assistant', text: 'Primary complete response.' },
    ],
    incompleteTail,
  })
  const child = await writeSession(childPath, {
    id: childId,
    parentId: primaryId,
    cwd: ctx.project,
    messages: [{ role: 'assistant', text: `Child secret ${childSecret}` }],
  })
  const subagent = await writeSession(subagentPath, {
    id: subagentId,
    parentId: childId,
    cwd: ctx.project,
    messages: [{ role: 'assistant', text: `Authorization: Bearer ${subagentSecret}` }],
  })

  const exported = await exportPortable(ctx, {
    session: primaryPath,
    codexHome: ctx.codexHome,
  })
  assert.equal(isInside(ctx.rawHome, exported.raw_archive), true)
  assert.equal(isInside(ctx.bundle, exported.raw_archive), false)

  const rawIndex = JSON.parse(await readFile(path.join(exported.raw_archive, 'raw-index.json'), 'utf8'))
  const byId = new Map(rawIndex.files.map((item) => [item.id, item]))
  assert.deepEqual(
    Object.fromEntries([...byId].map(([id, item]) => [id, item.relation])),
    {
      [primaryId]: 'primary',
      [childId]: 'child',
      [subagentId]: 'subagent',
    },
  )

  const expected = new Map([
    [primaryId, primary.complete],
    [childId, child.complete],
    [subagentId, subagent.complete],
  ])
  for (const [id, expectedBytes] of expected) {
    const item = byId.get(id)
    assert.ok(item, `raw-index is missing ${id}`)
    const archived = await readFile(path.join(exported.raw_archive, item.file))
    assert.deepEqual(archived, expectedBytes, `${id} raw readback differs from its cutoff snapshot`)
    assert.equal(item.cutoff_bytes, expectedBytes.length)
    assert.equal(item.bytes, expectedBytes.length)
    assert.equal(item.sha256, sha256Buffer(expectedBytes))
  }
  assert.ok(primary.full.length > primary.complete.length)
  assert.equal((await readFile(path.join(exported.raw_archive, byId.get(primaryId).file), 'utf8')).includes(incompleteTail), false)

  const manifest = JSON.parse(await readFile(path.join(ctx.bundle, 'manifest.json'), 'utf8'))
  const manifestSessions = new Map(manifest.source_session_and_cutoff.sessions.map((item) => [item.id, item]))
  for (const [id, expectedBytes] of expected) {
    assert.equal(manifestSessions.get(id).relation, byId.get(id).relation)
    assert.equal(manifestSessions.get(id).cutoff_bytes, expectedBytes.length)
    assert.equal(manifestSessions.get(id).sha256, sha256Buffer(expectedBytes))
  }
  for (const item of manifest.transcript_and_raw_archive.raw_archive.files) {
    assert.equal('source_path' in item, false)
    assert.equal('file' in item, false)
  }

  const portableFiles = await walkFiles(ctx.bundle)
  assert.equal(portableFiles.some((file) => file.endsWith('.jsonl')), false)
  for (const file of portableFiles) {
    const bytes = await readFile(file)
    for (const secret of [primarySecret, childSecret, subagentSecret, 'INCOMPLETE-SHOULD-NOT-ARCHIVE']) {
      assert.equal(bytes.includes(Buffer.from(secret)), false, `${path.relative(ctx.bundle, file)} leaked ${secret}`)
    }
  }
  const transcript = await readFile(path.join(ctx.bundle, 'transcript.sanitized.md'), 'utf8')
  assert.match(transcript, /\[REDACTED(?::[^\]]+)?\]/)
})

test('streams a large JSONL cutoff and omits an oversized transcript line without losing later messages', async (t) => {
  const fixture = await makeFixture(t, 'handoff large jsonl ')
  const ctx = await createBaseContext(fixture, 'large-jsonl')
  const rowsBefore = [
    JSON.stringify({
      timestamp: '2026-08-14T00:00:00.000Z',
      type: 'session_meta',
      payload: { id: 'test-large-streaming-session', cwd: ctx.project, source: 'test' },
    }),
    JSON.stringify({
      timestamp: '2026-08-14T00:00:01.000Z',
      type: 'response_item',
      payload: { type: 'message', role: 'user', text: '请继续这个大型会话。' },
    }),
  ]
  const oversizedPrefix = Buffer.from('{"type":"response_item","payload":{"type":"message","role":"assistant","text":"OVERSIZED-START-', 'utf8')
  const oversizedBody = Buffer.alloc(40 * 1024 * 1024, 0x78)
  const oversizedSuffix = Buffer.from('"}}\n', 'utf8')
  const finalLine = Buffer.from(`${JSON.stringify({
    timestamp: '2026-08-14T00:00:03.000Z',
    type: 'response_item',
    payload: { type: 'message', role: 'assistant', text: '大行之后的有效消息仍然可读。' },
  })}\n`, 'utf8')
  const complete = Buffer.concat([
    Buffer.from(`${rowsBefore.join('\n')}\n`, 'utf8'),
    oversizedPrefix,
    oversizedBody,
    oversizedSuffix,
    finalLine,
  ])
  const incomplete = Buffer.from('{"type":"response_item","payload":{"role":"user","text":"unfinished"', 'utf8')
  await mkdir(path.dirname(ctx.session), { recursive: true })
  await writeFile(ctx.session, Buffer.concat([complete, incomplete]))

  const result = await runCli(exportArgs(ctx), { env: { NODE_OPTIONS: '--max-old-space-size=64' } })
  assert.equal(result.code, 0, `streaming export failed:\n${result.stderr}\n${result.stdout}`)
  const exported = parseJson(result.stdout)
  const rawIndex = JSON.parse(await readFile(path.join(exported.raw_archive, 'raw-index.json'), 'utf8'))
  const primary = rawIndex.files.find((item) => item.relation === 'primary')
  assert.ok(primary)
  const archived = await readFile(path.join(exported.raw_archive, primary.file))
  assert.equal(archived.length, complete.length)
  assert.equal(primary.cutoff_bytes, complete.length)
  assert.equal(primary.sha256, sha256Buffer(complete))
  assert.deepEqual(archived, complete)

  const manifest = JSON.parse(await readFile(path.join(ctx.bundle, 'manifest.json'), 'utf8'))
  assert.ok(manifest.transcript_and_raw_archive.redaction_findings.includes('oversized-jsonl-line-omitted'))
  assert.equal(manifest.transcript_and_raw_archive.sanitized_message_count, 2)
  const transcript = await readFile(path.join(ctx.bundle, 'transcript.sanitized.md'), 'utf8')
  assert.match(transcript, /请继续这个大型会话/)
  assert.match(transcript, /大行之后的有效消息仍然可读/)
  assert.equal(transcript.includes('OVERSIZED-START'), false)
  assert.equal(transcript.includes('unfinished'), false)
})

test('private raw ACL hardening preserves readback of files that existed before hardening', async (t) => {
  const fixture = await makeFixture(t, 'handoff private acl ')
  const ctx = await createBaseContext(fixture, 'strong-acl')
  const source = await writeSession(ctx.session, {
    id: 'test-private-acl-session',
    cwd: ctx.project,
    messages: [{ role: 'user', text: 'Archive this session privately.' }],
  })
  const args = exportArgs(ctx).filter((item) => item !== '--allow-weak-private-archive')
  const result = await runCli(args)
  assert.equal(result.code, 0, `strong private archive failed:\n${result.stderr}\n${result.stdout}`)
  const exported = parseJson(result.stdout)
  const rawIndexPath = path.join(exported.raw_archive, 'raw-index.json')
  const rawIndex = JSON.parse(await readFile(rawIndexPath, 'utf8'))
  assert.equal(rawIndex.acl.attempted, true)
  assert.equal(rawIndex.acl.ok, true)
  const primary = rawIndex.files.find((item) => item.relation === 'primary')
  assert.ok(primary)
  assert.deepEqual(await readFile(path.join(exported.raw_archive, primary.file)), source.complete)
})

test('enforces lock root_digest and rejects payload files absent from the lock', async (t) => {
  const fixture = await makeFixture(t, 'handoff lock security ')
  const ctx = await createBaseContext(fixture, 'lock')
  await writeSession(ctx.session, { id: 'test-lock-session', cwd: ctx.project })
  await exportPortable(ctx)

  const lockPath = path.join(ctx.bundle, 'manifest.lock.json')
  const originalText = await readFile(lockPath, 'utf8')
  const lock = JSON.parse(originalText)
  assert.equal(lock.root_digest, sha256Text(canonicalJson(lock.files)))

  lock.root_digest = '0'.repeat(64)
  await writeFile(lockPath, `${JSON.stringify(lock, null, 2)}\n`, 'utf8')
  const digestResult = await runCli(['verify', '--bundle', ctx.bundle])
  assert.equal(digestResult.code, 2)
  const digestReport = parseJson(digestResult.stdout)
  assert.equal(digestReport.ok, false)
  assert.ok(digestReport.failures.some((item) => item.path === 'manifest.lock.json' && /root digest mismatch/i.test(item.reason)))

  await writeFile(lockPath, originalText, 'utf8')
  await writeFile(path.join(ctx.bundle, 'UNREGISTERED-PAYLOAD.txt'), 'must invalidate the package\n', 'utf8')
  const extraResult = await runCli(['verify', '--bundle', ctx.bundle])
  assert.equal(extraResult.code, 2)
  const extraReport = parseJson(extraResult.stdout)
  assert.equal(extraReport.ok, false)
  assert.ok(extraReport.failures.some((item) => item.path === '.' && /actual payload file set differs/i.test(item.reason)))
})

test('resume-check blocks when the restored active handoff lock is missing', async (t) => {
  const fixture = await makeFixture(t, 'handoff missing lock ')
  const ctx = await createBaseContext(fixture, 'missing-lock')
  await writeSession(ctx.session, { id: 'test-missing-lock-session', cwd: ctx.project })
  await exportPortable(ctx)

  const restored = path.join(fixture, 'restored project')
  await runJsonCli(['restore', '--bundle', ctx.bundle, '--dest', restored, '--apply'])
  const activeLock = path.join(restored, '.agent-handoff', 'manifest.lock.json')
  assert.equal(await exists(activeLock), true)
  await rm(activeLock)

  const result = await runCli([
    'resume-check', '--project', restored, '--handoff', path.join(restored, '.agent-handoff'),
  ])
  assert.equal(result.code, 2)
  const report = parseJson(result.stdout)
  assert.equal(report.ok, false)
  assert.equal(report.continuation, 'stop-before-modification')
  assert.ok(report.blocking_gates.includes('G1_MANIFEST_INTEGRITY'))
  const gate = report.gates.find((item) => item.id === 'G1_MANIFEST_INTEGRITY')
  assert.equal(gate.ok, false)
  assert.equal(gate.status, 'FAIL')
  assert.ok(gate.failures.some((item) => item.path === 'manifest.lock.json' && /missing integrity lock/i.test(item.reason)))
})

test('rejects Windows reserved names during export and unsafe reserved or case-colliding restore metadata', async (t) => {
  const fixture = await makeFixture(t, 'handoff windows paths ')
  const reservedExport = await createBaseContext(fixture, 'reserved-export')
  await writeSession(reservedExport.session, { id: 'test-reserved-export-session', cwd: reservedExport.project })
  await writeValidState(reservedExport.state, {
    instructions: { project_files: ['CON.txt'], global_candidate: null, memory_sources: [] },
  })
  const exportResult = await runCli(exportArgs(reservedExport))
  assert.notEqual(exportResult.code, 0)
  const exportFailure = parseJson(exportResult.stderr)
  assert.equal(exportFailure.code, 'PATH_SAFETY')
  assert.match(exportFailure.error, /CON\.txt|unsafe path segment/i)

  const restoreCtx = await createBaseContext(fixture, 'unsafe-restore')
  await writeSession(restoreCtx.session, { id: 'test-unsafe-restore-session', cwd: restoreCtx.project })
  await exportPortable(restoreCtx)
  const manifestPath = path.join(restoreCtx.bundle, 'manifest.json')
  const lockPath = path.join(restoreCtx.bundle, 'manifest.lock.json')
  const originalManifestText = await readFile(manifestPath, 'utf8')
  const originalLockText = await readFile(lockPath, 'utf8')

  const reservedManifest = JSON.parse(originalManifestText)
  reservedManifest.git_or_snapshot_state.file_index[0].path = 'CON.txt'
  await writeManifestAndRehashLock(manifestPath, lockPath, reservedManifest, JSON.parse(originalLockText))
  const reservedDestination = path.join(fixture, 'reserved restore target')
  const reservedResult = await runCli([
    'restore', '--bundle', restoreCtx.bundle, '--dest', reservedDestination, '--apply',
  ])
  assert.notEqual(reservedResult.code, 0)
  assert.equal(parseJson(reservedResult.stderr).code, 'PATH_SAFETY')
  assert.equal(await exists(reservedDestination), false)

  await writeFile(manifestPath, originalManifestText, 'utf8')
  await writeFile(lockPath, originalLockText, 'utf8')
  const collisionManifest = JSON.parse(originalManifestText)
  const originalEntry = collisionManifest.git_or_snapshot_state.file_index.find((item) => item.path === 'index.html')
  assert.ok(originalEntry)
  collisionManifest.git_or_snapshot_state.file_index.push({ ...originalEntry, path: 'INDEX.HTML' })
  collisionManifest.git_or_snapshot_state.file_index_count += 1
  await writeManifestAndRehashLock(manifestPath, lockPath, collisionManifest, JSON.parse(originalLockText))
  const collisionDestination = path.join(fixture, 'collision restore target')
  const collisionResult = await runCli([
    'restore', '--bundle', restoreCtx.bundle, '--dest', collisionDestination, '--apply',
  ])
  assert.notEqual(collisionResult.code, 0)
  assert.equal(parseJson(collisionResult.stderr).code, 'PATH_COLLISION')
  assert.equal(await exists(collisionDestination), false)
})

async function createBaseContext(fixture, label) {
  const root = path.join(fixture, label)
  const project = path.join(root, 'project')
  const codexHome = path.join(root, 'codex-home')
  const session = path.join(codexHome, 'sessions', '2026', '08', '14', 'session.jsonl')
  const state = path.join(root, 'state.json')
  const bundle = path.join(root, 'portable-bundle')
  const rawHome = path.join(root, 'source-private-raw')
  await mkdir(project, { recursive: true })
  await writeFile(path.join(project, 'index.html'), '<main>security fixture</main>\n', 'utf8')
  await writeValidState(state)
  return { root, project, codexHome, session, state, bundle, rawHome }
}

async function writeValidState(file, overrides = {}) {
  const state = {
    objective: 'Resume the next dependency-ready website task.',
    in_scope: ['website'],
    out_of_scope: ['external writes'],
    tasks: [
      {
        id: 'page-shell',
        title: 'Build page shell',
        status: 'DONE',
        dependencies: [],
        evidence: [{ kind: 'file', ref: 'index.html' }],
        next_step: null,
        validation: [],
      },
      {
        id: 'next-web-task',
        title: 'Continue website work',
        status: 'NOT_DONE',
        dependencies: ['page-shell'],
        evidence: [{ kind: 'user', ref: 'Explicit handoff request' }],
        next_step: 'Read the current page and implement the next requested section.',
        validation: [],
      },
    ],
    decisions: [],
    deferrals: [],
    acceptance: [],
    verification: [],
    instructions: { project_files: [], global_candidate: null, memory_sources: [] },
    skills: [],
    environment_requirements: { commands: [], environment_variables: [], mcp_namespaces: [] },
    exact_authorizations: [],
    limitations: [],
    ...overrides,
  }
  await mkdir(path.dirname(file), { recursive: true })
  await writeFile(file, `${JSON.stringify(state, null, 2)}\n`, 'utf8')
}

async function writeSession(file, { id, cwd, parentId = null, messages = [], incompleteTail = '' }) {
  const rows = [
    {
      timestamp: '2026-08-14T00:00:00.000Z',
      type: 'session_meta',
      payload: {
        id,
        cwd,
        source: 'test',
        ...(parentId ? { parent_thread_id: parentId } : {}),
      },
    },
    ...messages.map((message, index) => ({
      timestamp: `2026-08-14T00:00:${String(index + 1).padStart(2, '0')}.000Z`,
      type: 'response_item',
      payload: {
        type: 'message',
        role: message.role,
        content: [{ type: message.role === 'user' ? 'input_text' : 'output_text', text: message.text }],
      },
    })),
  ]
  const complete = Buffer.from(`${rows.map((row) => JSON.stringify(row)).join('\n')}\n`, 'utf8')
  const full = Buffer.concat([complete, Buffer.from(incompleteTail, 'utf8')])
  await mkdir(path.dirname(file), { recursive: true })
  await writeFile(file, full)
  return { complete, full }
}

function exportArgs(ctx, overrides = {}) {
  const session = overrides.session || ctx.session
  const codexHome = overrides.codexHome || ctx.codexHome
  return [
    'export',
    '--project', ctx.project,
    '--session', session,
    '--codex-home', codexHome,
    '--state', ctx.state,
    '--mode', 'portable',
    '--out', ctx.bundle,
    '--raw-home', ctx.rawHome,
    '--allow-weak-private-archive',
  ]
}

async function exportPortable(ctx, overrides = {}) {
  const result = await runJsonCli(exportArgs(ctx, overrides))
  assert.equal(result.ok, true)
  assert.equal(result.command, 'export')
  assert.equal(result.mode, 'portable')
  return result
}

async function writeManifestAndRehashLock(manifestPath, lockPath, manifest, lock) {
  await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8')
  lock.manifest_sha256 = sha256Text(canonicalJson(manifest))
  await writeFile(lockPath, `${JSON.stringify(lock, null, 2)}\n`, 'utf8')
}

async function makeFixture(t, prefix) {
  const root = await mkdtemp(path.join(tmpdir(), prefix))
  t.after(async () => {
    const resolved = path.resolve(root)
    const temporaryRoot = path.resolve(tmpdir())
    assert.equal(isInside(temporaryRoot, resolved), true, `refusing to clean non-temporary fixture: ${resolved}`)
    await rm(resolved, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 })
  })
  return root
}

async function runJsonCli(args, options) {
  const result = await runCli(args, options)
  assert.equal(result.code, 0, `CLI failed (${args.join(' ')}):\n${result.stderr}\n${result.stdout}`)
  return parseJson(result.stdout)
}

async function runCli(args, { env = {} } = {}) {
  return runProcess(process.execPath, [CLI, ...args], {
    cwd: path.dirname(CLI),
    env: { ...process.env, USERDOMAIN: '', USERNAME: '', ...env },
  })
}

function runProcess(command, args, { cwd, env = process.env }) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd,
      env: { ...env, CI: '1', FORCE_COLOR: '0', NO_COLOR: '1' },
      shell: false,
      windowsHide: true,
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
      if (timedOut) reject(new Error(`process timed out: ${command} ${args.join(' ')}`))
      else resolve(result)
    })
  })
}

async function walkFiles(root) {
  const files = []
  for (const entry of await readdir(root, { withFileTypes: true })) {
    const absolute = path.join(root, entry.name)
    if (entry.isDirectory()) files.push(...await walkFiles(absolute))
    else if (entry.isFile()) files.push(absolute)
  }
  return files.sort((a, b) => a.localeCompare(b, 'en'))
}

function parseJson(text) {
  const trimmed = text.trim()
  assert.notEqual(trimmed, '', 'expected one JSON object')
  try {
    return JSON.parse(trimmed)
  } catch (error) {
    assert.fail(`invalid JSON output: ${error.message}\n${text}`)
  }
}

function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(',')}]`
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`
  }
  return JSON.stringify(value)
}

function sha256Text(text) {
  return sha256Buffer(Buffer.from(text, 'utf8'))
}

function sha256Buffer(bytes) {
  return createHash('sha256').update(bytes).digest('hex')
}

async function exists(target) {
  try {
    await access(target)
    return true
  } catch {
    return false
  }
}

function isInside(parent, child) {
  const relative = path.relative(path.resolve(parent), path.resolve(child))
  return relative !== '' && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)
}
