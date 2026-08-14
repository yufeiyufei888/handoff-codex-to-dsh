#!/usr/bin/env node

import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import {
  access,
  appendFile,
  chmod,
  copyFile,
  cp,
  lstat,
  mkdir,
  open,
  readFile,
  readdir,
  readlink,
  realpath,
  rename,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { homedir, platform, tmpdir } from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const SCRIPT_PATH = fileURLToPath(import.meta.url);
const SKILL_ROOT = path.dirname(path.dirname(SCRIPT_PATH));
const TASK_STATUSES = new Set(['DONE', 'PARTIALLY_DONE', 'NOT_DONE', 'DEFERRED', 'BLOCKED']);
const EVIDENCE_KINDS = new Set(['handoff', 'transcript', 'file', 'git', 'command', 'user', 'other']);
const VERIFICATION_LEVELS = new Set(['static', 'build', 'unit-test', 'integration', 'runtime', 'visual', 'device-physical']);
const TEXT_LIMIT = 2 * 1024 * 1024;
const DEFAULT_MAX_FILE_BYTES = 100 * 1024 * 1024;
const JSONL_CHUNK_BYTES = 1024 * 1024;
const TRANSCRIPT_MAX_LINE_BYTES = 8 * 1024 * 1024;
const ENVIRONMENT_PHASES = new Set(['resume', 'verification', 'build', 'runtime', 'deploy', 'cloud-write']);
const SECRET_PATH_RE = /(^|\/)(?:\.env(?:\.[^/]*)?|id_(?:rsa|dsa|ecdsa|ed25519)(?:\.pub)?|credentials?(?:\.[^/]*)?|secrets?(?:\.[^/]*)?|[^/]+\.(?:pem|p12|pfx|key|keystore|jks))$/i;
const SECRET_VALUE_PATTERNS = [
  { name: 'openai-style-key', re: /\bsk-[A-Za-z0-9_-]{16,}\b/g },
  { name: 'github-token', re: /\bgh[pousr]_[A-Za-z0-9]{20,}\b/g },
  { name: 'aws-access-key', re: /\bAKIA[0-9A-Z]{16}\b/g },
  { name: 'bearer-token', re: /\bBearer\s+[A-Za-z0-9._~+/=-]{16,}\b/gi },
  { name: 'secret-assignment', re: /\b(?:api[_-]?key|access[_-]?token|secret|password|passwd)\s*[:=]\s*['\"]?[^\s'\"]{8,}/gi },
];
const IGNORED_DIRS = new Set([
  '.git', '.agent-handoff', 'node_modules', '.next', '.nuxt', 'dist', 'build', 'target',
  '.gradle', '.idea', '.vscode', '.venv', 'venv', '__pycache__', '.pytest_cache', '.mypy_cache',
  'DerivedData', '.dart_tool', '.terraform',
]);
const RESERVED_WINDOWS_NAME_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i;

function fail(message, code = 'HANDOFF_ERROR', details = undefined) {
  const error = new Error(message);
  error.code = code;
  error.details = details;
  throw error;
}

function parseArgs(argv) {
  const [command, ...rest] = argv;
  const options = {};
  const positional = [];
  for (let i = 0; i < rest.length; i += 1) {
    const token = rest[i];
    if (!token.startsWith('--')) {
      positional.push(token);
      continue;
    }
    const eq = token.indexOf('=');
    if (eq > 2) {
      options[token.slice(2, eq)] = token.slice(eq + 1);
      continue;
    }
    const key = token.slice(2);
    const next = rest[i + 1];
    if (next !== undefined && !next.startsWith('--')) {
      options[key] = next;
      i += 1;
    } else {
      options[key] = true;
    }
  }
  return { command, options, positional };
}

function json(value) {
  return `${JSON.stringify(value, null, 2)}\n`;
}

function canonicalize(value) {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value).sort().map((key) => [key, canonicalize(value[key])]));
  }
  return value;
}

function canonicalJson(value) {
  return JSON.stringify(canonicalize(value));
}

function sha256Buffer(buffer) {
  return createHash('sha256').update(buffer).digest('hex');
}

function gitBlobOid(buffer, objectFormat) {
  return createHash(objectFormat)
    .update(Buffer.from(`blob ${buffer.length}\0`, 'utf8'))
    .update(buffer)
    .digest('hex');
}

async function sha256File(file) {
  const hash = createHash('sha256');
  await new Promise((resolve, reject) => {
    const stream = createReadStream(file);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('error', reject);
    stream.on('end', resolve);
  });
  return hash.digest('hex');
}

async function exists(target) {
  try {
    await access(target);
    return true;
  } catch {
    return false;
  }
}

async function isEmptyDirectory(target) {
  if (!(await exists(target))) return true;
  const info = await lstat(target);
  if (!info.isDirectory()) return false;
  return (await readdir(target)).length === 0;
}

function normalizeSlashes(value) {
  return value.replaceAll('\\', '/');
}

function normalizeComparablePath(value) {
  const normalized = normalizeSlashes(path.resolve(value)).replace(/\/$/, '');
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

function safeRelative(relativePath) {
  if (typeof relativePath !== 'string' || relativePath.length === 0 || relativePath.includes('\0')) {
    fail(`Unsafe empty or NUL path: ${String(relativePath)}`, 'PATH_SAFETY');
  }
  const normalized = normalizeSlashes(relativePath);
  if (path.posix.isAbsolute(normalized) || /^[A-Za-z]:/.test(normalized) || normalized.startsWith('//')) {
    fail(`Absolute path is not allowed: ${relativePath}`, 'PATH_SAFETY');
  }
  const parts = normalized.split('/');
  for (const part of parts) {
    if (!part || part === '.' || part === '..' || part.includes(':') || /[. ]$/.test(part) || RESERVED_WINDOWS_NAME_RE.test(part)) {
      fail(`Unsafe path segment '${part}' in ${relativePath}`, 'PATH_SAFETY');
    }
  }
  return parts.join('/');
}

function resolveInside(root, relativePath) {
  const safe = safeRelative(relativePath);
  const resolvedRoot = path.resolve(root);
  const resolved = path.resolve(resolvedRoot, ...safe.split('/'));
  const prefix = resolvedRoot.endsWith(path.sep) ? resolvedRoot : `${resolvedRoot}${path.sep}`;
  const comparableResolved = process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  const comparablePrefix = process.platform === 'win32' ? prefix.toLowerCase() : prefix;
  if (!comparableResolved.startsWith(comparablePrefix)) fail(`Path escapes root: ${relativePath}`, 'PATH_SAFETY');
  return resolved;
}

function normalizeVerificationCwd(value) {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string' || value.length === 0) {
    fail(`Verification cwd must be a relative path, null, or omitted: ${String(value)}`, 'CWD_INVALID');
  }
  if (normalizeSlashes(value) === '.') return null;
  return safeRelative(value);
}

function resolveVerificationCwd(projectRoot, value) {
  const relative = normalizeVerificationCwd(value);
  return relative === null ? path.resolve(projectRoot) : resolveInside(projectRoot, relative);
}

function normalizeEnvironmentVariableRequirement(entry) {
  const source = typeof entry === 'string'
    ? { name: entry, required_for: ['resume'], required_on_receiver: true, secret: null }
    : entry;
  if (!source || typeof source !== 'object' || Array.isArray(source)) {
    fail('Environment-variable requirements must be names or objects', 'STATE_INVALID', entry);
  }
  const allowed = new Set(['name', 'required_for', 'required_on_receiver', 'secret', 'description']);
  const unknown = Object.keys(source).filter((key) => !allowed.has(key));
  if (unknown.length) fail(`Environment-variable requirement has unknown keys: ${unknown.join(', ')}`, 'STATE_INVALID', entry);
  if (typeof source.name !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(source.name)) {
    fail(`Invalid environment-variable name: ${String(source.name)}`, 'STATE_INVALID', entry);
  }
  const requiredFor = source.required_for ?? ['resume'];
  if (!Array.isArray(requiredFor) || requiredFor.length === 0 ||
      requiredFor.some((phase) => typeof phase !== 'string' || !ENVIRONMENT_PHASES.has(phase))) {
    fail(`Environment variable ${source.name} has invalid required_for phases`, 'STATE_INVALID', entry);
  }
  const requiredOnReceiver = source.required_on_receiver ??
    requiredFor.some((phase) => ['resume', 'verification', 'build', 'runtime'].includes(phase));
  if (typeof requiredOnReceiver !== 'boolean') {
    fail(`Environment variable ${source.name} requires a boolean required_on_receiver`, 'STATE_INVALID', entry);
  }
  const secrecy = source.secret ?? null;
  if (secrecy !== null && typeof secrecy !== 'boolean') {
    fail(`Environment variable ${source.name} secret must be boolean or null`, 'STATE_INVALID', entry);
  }
  if (source.description !== undefined && (typeof source.description !== 'string' || !source.description.trim())) {
    fail(`Environment variable ${source.name} description must be a non-empty string`, 'STATE_INVALID', entry);
  }
  return {
    name: source.name,
    required_for: [...new Set(requiredFor)],
    required_on_receiver: requiredOnReceiver,
    ['secret']: secrecy,
    ...(source.description ? { description: source.description } : {}),
  };
}

function normalizeStateForExport(state) {
  const verification = (state.verification || []).map((item) => {
    const normalized = { ...item };
    const cwd = normalizeVerificationCwd(item.cwd);
    if (cwd === null) delete normalized.cwd;
    else normalized.cwd = cwd;
    return normalized;
  });
  const environment = state.environment_requirements || {};
  return {
    ...state,
    verification,
    environment_requirements: {
      ...environment,
      environment_variables: (environment.environment_variables || []).map(normalizeEnvironmentVariableRequirement),
    },
  };
}

function assertNoCaseCollisions(paths) {
  const seen = new Map();
  for (const entry of paths) {
    const safe = safeRelative(entry);
    const folded = safe.toLowerCase();
    if (seen.has(folded) && seen.get(folded) !== safe) {
      fail(`Case-insensitive path collision: ${seen.get(folded)} and ${safe}`, 'PATH_COLLISION');
    }
    seen.set(folded, safe);
  }
}

async function assertNoSymlinkParents(root, relativePath) {
  const safe = safeRelative(relativePath);
  let current = path.resolve(root);
  for (const segment of safe.split('/').slice(0, -1)) {
    current = path.join(current, segment);
    if (!(await exists(current))) continue;
    const info = await lstat(current);
    if (info.isSymbolicLink()) fail(`Path crosses a symbolic-link parent: ${relativePath}`, 'PATH_SAFETY');
    if (!info.isDirectory()) fail(`Path parent is not a directory: ${relativePath}`, 'PATH_SAFETY');
  }
}

function commandLaunch(executable, args) {
  if (process.platform === 'win32' && /\.(?:cmd|bat)$/i.test(String(executable))) {
    const commandProcessor = process.env.ComSpec || path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'cmd.exe');
    return { executable: commandProcessor, args: ['/d', '/s', '/c', 'call', executable, ...args] };
  }
  return { executable, args };
}

async function run(executable, args, options = {}) {
  const { cwd, allowFailure = false, input, env } = options;
  const launch = commandLaunch(executable, args);
  const result = await new Promise((resolve, reject) => {
    const child = spawn(launch.executable, launch.args, {
      cwd,
      env: env ?? process.env,
      shell: false,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const stdout = [];
    const stderr = [];
    child.stdout.on('data', (chunk) => stdout.push(chunk));
    child.stderr.on('data', (chunk) => stderr.push(chunk));
    child.on('error', reject);
    child.on('close', (code, signal) => resolve({
      code: code ?? -1,
      signal,
      stdout: Buffer.concat(stdout),
      stderr: Buffer.concat(stderr),
    }));
    if (input !== undefined) child.stdin.end(input);
    else child.stdin.end();
  });
  if (!allowFailure && result.code !== 0) {
    fail(
      `${executable} ${args.join(' ')} failed with ${result.code}: ${result.stderr.toString('utf8').trim()}`,
      'COMMAND_FAILED',
      { executable, args, cwd, exit_code: result.code },
    );
  }
  return result;
}

async function git(args, cwd, options = {}) {
  return run('git', ['-c', `safe.directory=${path.resolve(cwd)}`, ...args], { cwd, ...options });
}

async function atomicWrite(file, data) {
  await mkdir(path.dirname(file), { recursive: true });
  const temporary = `${file}.${process.pid}.${randomUUID()}.tmp`;
  await writeFile(temporary, data, { flag: 'wx' });
  await rename(temporary, file);
}

async function writeJson(file, value) {
  await atomicWrite(file, json(value));
}

function splitNul(buffer) {
  return buffer.toString('utf8').split('\0').filter(Boolean);
}

async function walk(root, options = {}) {
  const {
    includeDirectories = false,
    maxDepth = Infinity,
    ignoreDirs = IGNORED_DIRS,
    includeHidden = true,
    findings = [],
    tolerateReadErrors = false,
  } = options;
  const output = [];
  async function visit(directory, relative, depth) {
    let entries;
    try {
      entries = await readdir(directory, { withFileTypes: true });
    } catch (error) {
      if (!tolerateReadErrors) throw error;
      findings.push({
        path: relative || '.',
        operation: 'readdir',
        code: error.code || 'READ_FAILED',
        message: error.message,
      });
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (!includeHidden && entry.name.startsWith('.')) continue;
      const rel = relative ? `${relative}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        if (ignoreDirs.has(entry.name) || depth >= maxDepth) continue;
        if (includeDirectories) output.push({ relative: rel, absolute: path.join(directory, entry.name), dirent: entry });
        await visit(path.join(directory, entry.name), rel, depth + 1);
      } else {
        output.push({ relative: rel, absolute: path.join(directory, entry.name), dirent: entry });
      }
    }
  }
  await visit(root, '', 0);
  return output;
}

async function findGitRoot(project) {
  const result = await run('git', ['-C', project, 'rev-parse', '--show-toplevel'], { allowFailure: true });
  if (result.code !== 0) return null;
  return path.resolve(result.stdout.toString('utf8').trim());
}

function detectorForFile(name) {
  const lower = name.toLowerCase();
  const exact = {
    'package.json': ['node', 'web-or-node'],
    'pyproject.toml': ['python'],
    'requirements.txt': ['python'],
    'cargo.toml': ['rust'],
    'go.mod': ['go'],
    'pubspec.yaml': ['dart-or-flutter'],
    'settings.gradle': ['gradle'],
    'settings.gradle.kts': ['gradle'],
    'build.gradle': ['gradle'],
    'build.gradle.kts': ['gradle'],
    'androidmanifest.xml': ['android'],
    'gradlew': ['gradle'],
    'pom.xml': ['maven'],
    'cmakelists.txt': ['cmake'],
    'meson.build': ['meson'],
    'makefile': ['make'],
    'composer.json': ['php'],
    'gemfile': ['ruby'],
    'project.toml': ['julia'],
    'platformio.ini': ['embedded', 'c-or-cpp'],
  };
  if (exact[lower]) return exact[lower];
  if (/\.(?:sln|csproj|fsproj|vbproj)$/i.test(name)) return ['dotnet'];
  if (/\.(?:m|mlx|slx|mdl)$/i.test(name)) return ['matlab-or-simulink'];
  if (/\.(?:ioc|uvprojx|ewp)$/i.test(name)) return ['embedded', 'c-or-cpp'];
  if (/\.(?:xcodeproj|xcworkspace)$/i.test(name) || lower === 'package.swift') return ['swift-or-xcode'];
  if (/^(?:vite|next|nuxt|astro|svelte|angular)\.config\./i.test(name)) return ['web-framework'];
  return null;
}

async function detectComponents(projectRoot, options = {}) {
  const findings = options.findings || [];
  let files;
  const gitRoot = await findGitRoot(projectRoot);
  if (gitRoot && normalizeComparablePath(gitRoot) === normalizeComparablePath(projectRoot)) {
    const listed = await git(['ls-files', '--cached', '--others', '--exclude-standard', '-z'], projectRoot, { allowFailure: true });
    for (const line of listed.stderr.toString('utf8').split(/\r?\n/).filter(Boolean)) {
      const pathMatch = line.match(/(?:could not open directory|unable to access)\s+['"]?(.+?)['"]?:\s*(.+)$/i);
      const relative = pathMatch ? normalizeSlashes(pathMatch[1]).replace(/\/$/, '') : '.';
      const message = pathMatch?.[2] || line;
      findings.push({
        path: relative || '.',
        operation: 'git-ls-files',
        code: /permission denied/i.test(message) ? 'EACCES' : /operation not permitted/i.test(message) ? 'EPERM' : 'GIT_SCAN_WARNING',
        message,
      });
    }
    if (listed.code === 0) {
      files = splitNul(listed.stdout).map((relative) => ({
        relative: normalizeSlashes(relative),
        absolute: path.join(projectRoot, relative),
      }));
    } else {
      findings.push({
        path: '.',
        operation: 'git-ls-files',
        code: `EXIT_${listed.code}`,
        message: 'Git could not enumerate tracked and non-ignored project files.',
      });
    }
  }
  if (!files) files = await walk(projectRoot, { maxDepth: 5, findings, tolerateReadErrors: true });
  const byRoot = new Map();
  for (const entry of files) {
    const kinds = detectorForFile(path.basename(entry.relative));
    if (!kinds) continue;
    const componentRoot = normalizeSlashes(path.dirname(entry.relative)) === '.' ? '.' : normalizeSlashes(path.dirname(entry.relative));
    const current = byRoot.get(componentRoot) ?? { root: componentRoot, kinds: new Set(), evidence: [] };
    kinds.forEach((kind) => current.kinds.add(kind));
    current.evidence.push(normalizeSlashes(entry.relative));
    byRoot.set(componentRoot, current);
  }
  for (const [componentRoot, component] of [...byRoot.entries()]) {
    if (!component.kinds.has('android')) continue;
    const parentRoot = [...byRoot.entries()]
      .filter(([candidateRoot, candidate]) => candidateRoot !== componentRoot && candidate.kinds.has('gradle') &&
        (candidateRoot === '.' || componentRoot.startsWith(`${candidateRoot}/`)))
      .sort((a, b) => b[0].length - a[0].length)[0];
    if (!parentRoot) continue;
    component.kinds.forEach((kind) => parentRoot[1].kinds.add(kind));
    parentRoot[1].evidence.push(...component.evidence);
    byRoot.delete(componentRoot);
  }
  if (byRoot.size === 0) {
    const hasStatic = files.some((entry) => /\.(?:html|css|js)$/i.test(entry.relative));
    return [{
      id: 'root',
      root: '.',
      kinds: [hasStatic ? 'static-web' : 'generic'],
      evidence: hasStatic ? files.filter((entry) => /\.(?:html|css|js)$/i.test(entry.relative)).slice(0, 10).map((entry) => entry.relative) : [],
      confidence: hasStatic ? 0.8 : 0.3,
    }];
  }
  return [...byRoot.values()]
    .sort((a, b) => a.root.localeCompare(b.root))
    .map((component, index) => ({
      id: component.root === '.' ? 'root' : `component-${index + 1}`,
      root: component.root,
      kinds: [...component.kinds].sort(),
      evidence: component.evidence.sort(),
      confidence: component.evidence.length > 1 ? 0.95 : 0.8,
    }));
}

function firstJsonLines(buffer, maxBytes = 256 * 1024) {
  const text = buffer.subarray(0, Math.min(buffer.length, maxBytes)).toString('utf8');
  return text.split(/\r?\n/).filter(Boolean);
}

function sessionMetaFromBuffer(buffer) {
  for (const line of firstJsonLines(buffer)) {
    try {
      const record = JSON.parse(line);
      if (record?.type === 'session_meta' && record.payload) return record.payload;
      if (record?.session_meta) return record.session_meta;
    } catch {
      // Ignore a partial or non-JSON line while probing metadata.
    }
  }
  return {};
}

function codexHome(options) {
  return path.resolve(String(options['codex-home'] || process.env.CODEX_HOME || path.join(homedir(), '.codex')));
}

async function sessionFiles(root) {
  const sessions = path.join(root, 'sessions');
  if (!(await exists(sessions))) return [];
  return (await walk(sessions, { maxDepth: 5, ignoreDirs: new Set() }))
    .filter((entry) => entry.relative.toLowerCase().endsWith('.jsonl'));
}

async function findSessionCandidates(projectRoot, options = {}) {
  const files = await sessionFiles(codexHome(options));
  const projectComparable = normalizeComparablePath(projectRoot);
  const candidates = [];
  for (const entry of files) {
    const info = await stat(entry.absolute);
    const handle = await open(entry.absolute, 'r');
    const probe = Buffer.alloc(Math.min(info.size, 256 * 1024));
    await handle.read(probe, 0, probe.length, 0);
    await handle.close();
    const meta = sessionMetaFromBuffer(probe);
    const cwd = meta.cwd || meta.project_path || meta.workspace;
    let score = 0;
    if (cwd) {
      const comparable = normalizeComparablePath(cwd);
      if (comparable === projectComparable) score = 100;
      else if (comparable.startsWith(`${projectComparable}/`) || projectComparable.startsWith(`${comparable}/`)) score = 75;
    }
    const id = String(meta.id || meta.session_id || path.basename(entry.absolute, '.jsonl'));
    candidates.push({
      id,
      path: path.resolve(entry.absolute),
      cwd: cwd ? path.resolve(cwd) : null,
      modified_at: info.mtime.toISOString(),
      bytes: info.size,
      score,
      parent_id: meta.parent_thread_id || meta.parent_session_id || meta.parent_id || null,
    });
  }
  return candidates.sort((a, b) => b.score - a.score || b.modified_at.localeCompare(a.modified_at));
}

async function resolveSession(projectRoot, selector, options = {}) {
  const candidates = await findSessionCandidates(projectRoot, options);
  if (selector) {
    const direct = path.resolve(selector);
    if (await exists(direct)) return { primary: direct, candidates };
    const matching = candidates.filter((candidate) => candidate.id === selector || candidate.path.includes(selector));
    if (matching.length !== 1) fail(`Session selector matched ${matching.length} sessions`, 'SESSION_AMBIGUOUS', matching);
    return { primary: matching[0].path, candidates };
  }
  const top = candidates.filter((candidate) => candidate.score === 100);
  if (top.length !== 1) fail(`Expected exactly one exact-cwd Codex session, found ${top.length}; pass --session`, 'SESSION_AMBIGUOUS', top);
  return { primary: top[0].path, candidates };
}

async function snapshotJsonl(file) {
  const resolved = path.resolve(file);
  const handle = await open(resolved, 'r');
  try {
    const before = await handle.stat();
    let cutoff = 0;
    const search = Buffer.allocUnsafe(Math.min(JSONL_CHUNK_BYTES, Math.max(1, before.size)));
    let end = before.size;
    while (end > 0) {
      const start = Math.max(0, end - search.length);
      const length = end - start;
      const { bytesRead } = await handle.read(search, 0, length, start);
      if (bytesRead !== length) fail(`Session changed while locating its cutoff: ${resolved}`, 'SESSION_CHANGED');
      const lastLf = search.subarray(0, bytesRead).lastIndexOf(0x0a);
      if (lastLf >= 0) {
        cutoff = start + lastLf + 1;
        break;
      }
      end = start;
    }

    const hash = createHash('sha256');
    const chunk = Buffer.allocUnsafe(Math.min(JSONL_CHUNK_BYTES, Math.max(1, cutoff)));
    let position = 0;
    while (position < cutoff) {
      const wanted = Math.min(chunk.length, cutoff - position);
      const { bytesRead } = await handle.read(chunk, 0, wanted, position);
      if (bytesRead === 0) fail(`Session was truncated while hashing its cutoff: ${resolved}`, 'SESSION_CHANGED');
      hash.update(chunk.subarray(0, bytesRead));
      position += bytesRead;
    }
    const after = await handle.stat();
    const pathAfter = await stat(resolved);
    const sameIdentity = (before.ino === 0 || pathAfter.ino === 0 || before.ino === pathAfter.ino) &&
      (before.dev === 0 || pathAfter.dev === 0 || before.dev === pathAfter.dev);
    return {
      file: resolved,
      cutoff_bytes: cutoff,
      source_size_before: before.size,
      source_size_after: after.size,
      source_mtime_before: before.mtime.toISOString(),
      source_mtime_after: after.mtime.toISOString(),
      sha256: hash.digest('hex'),
      stable_during_read: sameIdentity && before.size === after.size && before.mtimeMs === after.mtimeMs &&
        after.size === pathAfter.size && after.mtimeMs === pathAfter.mtimeMs,
    };
  } finally {
    await handle.close();
  }
}

async function sessionMetaFromSnapshot(snapshot) {
  const handle = await open(snapshot.file, 'r');
  try {
    const length = Math.min(snapshot.cutoff_bytes, 256 * 1024);
    const probe = Buffer.alloc(length);
    if (length) await handle.read(probe, 0, length, 0);
    return sessionMetaFromBuffer(probe);
  } finally {
    await handle.close();
  }
}

function extractMessageText(record) {
  const payload = record?.type === 'response_item' ? record.payload : record?.payload ?? record;
  if (!payload || typeof payload !== 'object') return null;
  const role = payload.role || (payload.type === 'user_message' ? 'user' : null);
  if (!['user', 'assistant'].includes(role)) return null;
  let text = '';
  if (typeof payload.message === 'string') text = payload.message;
  else if (typeof payload.text === 'string') text = payload.text;
  else if (typeof payload.content === 'string') text = payload.content;
  else if (Array.isArray(payload.content)) {
    text = payload.content.map((item) => {
      if (typeof item === 'string') return item;
      if (item && typeof item === 'object') return item.text || item.input_text || item.output_text || '';
      return '';
    }).filter(Boolean).join('\n');
  }
  return text.trim() ? { role, text: text.trim() } : null;
}

function sanitizeText(input) {
  let output = input;
  const findings = [];
  for (const pattern of SECRET_VALUE_PATTERNS) {
    output = output.replace(pattern.re, (match) => {
      findings.push(pattern.name);
      const assignment = match.match(/^([^:=]+[:=]\s*)/);
      return assignment ? `${assignment[1]}[REDACTED]` : `[REDACTED:${pattern.name}]`;
    });
  }
  const home = normalizeSlashes(homedir());
  if (home && home !== '/') {
    const escaped = home.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    output = output.replace(new RegExp(escaped, process.platform === 'win32' ? 'gi' : 'g'), '<USER_HOME>');
    output = output.replace(new RegExp(escaped.replaceAll('/', '\\\\'), 'gi'), '<USER_HOME>');
  }
  return { text: output, findings: [...new Set(findings)] };
}

async function sanitizedTranscript(snapshot) {
  const seen = new Set();
  const messages = [];
  const findings = new Set();
  const handle = await open(snapshot.file, 'r');
  try {
    const chunk = Buffer.allocUnsafe(Math.min(JSONL_CHUNK_BYTES, Math.max(1, snapshot.cutoff_bytes)));
    let position = 0;
    let parts = [];
    let lineBytes = 0;
    let oversized = false;
    const consumeLine = () => {
      if (oversized) {
        findings.add('oversized-jsonl-line-omitted');
      } else if (lineBytes > 0) {
        let bytes = parts.length === 1 ? parts[0] : Buffer.concat(parts, lineBytes);
        if (bytes.length && bytes[bytes.length - 1] === 0x0d) bytes = bytes.subarray(0, bytes.length - 1);
        if (bytes.length) {
          try {
            const record = JSON.parse(bytes.toString('utf8'));
            const message = extractMessageText(record);
            if (message) {
              const clean = sanitizeText(message.text);
              clean.findings.forEach((item) => findings.add(item));
              const key = sha256Buffer(Buffer.from(`${message.role}\0${clean.text}`));
              if (!seen.has(key)) {
                seen.add(key);
                messages.push(`## ${message.role === 'user' ? 'User' : 'Assistant'}\n\n${clean.text}`);
              }
            }
          } catch {
            // The source-private archive retains malformed lines; the working transcript omits them.
          }
        }
      }
      parts = [];
      lineBytes = 0;
      oversized = false;
    };

    while (position < snapshot.cutoff_bytes) {
      const wanted = Math.min(chunk.length, snapshot.cutoff_bytes - position);
      const { bytesRead } = await handle.read(chunk, 0, wanted, position);
      if (bytesRead === 0) fail(`Archived session ended before its cutoff: ${snapshot.file}`, 'RAW_ARCHIVE_VERIFY_FAILED');
      let segmentStart = 0;
      for (let index = 0; index < bytesRead; index += 1) {
        if (chunk[index] !== 0x0a) continue;
        if (!oversized && index > segmentStart) {
          const segment = Buffer.from(chunk.subarray(segmentStart, index));
          lineBytes += segment.length;
          if (lineBytes <= TRANSCRIPT_MAX_LINE_BYTES) parts.push(segment);
          else oversized = true;
        }
        consumeLine();
        segmentStart = index + 1;
      }
      if (!oversized && segmentStart < bytesRead) {
        const segment = Buffer.from(chunk.subarray(segmentStart, bytesRead));
        lineBytes += segment.length;
        if (lineBytes <= TRANSCRIPT_MAX_LINE_BYTES) parts.push(segment);
        else oversized = true;
      }
      position += bytesRead;
    }
  } finally {
    await handle.close();
  }
  return {
    markdown: `# Sanitized Codex Transcript\n\n${messages.join('\n\n')}\n`,
    message_count: messages.length,
    findings: [...findings].sort(),
  };
}

async function relatedSessionSnapshots(primaryPath, candidates) {
  const primary = await snapshotJsonl(primaryPath);
  const primaryMeta = await sessionMetaFromSnapshot(primary);
  const primaryId = String(primaryMeta.id || primaryMeta.session_id || path.basename(primaryPath, '.jsonl'));
  const selected = [{ id: primaryId, relation: 'primary', snapshot: primary }];
  const selectedIds = new Set([primaryId]);
  let frontier = [primaryId];
  let depth = 0;
  while (frontier.length) {
    const next = [];
    for (const candidate of candidates) {
      if (path.resolve(candidate.path) === path.resolve(primaryPath) || selectedIds.has(candidate.id)) continue;
      if (candidate.parent_id && frontier.includes(String(candidate.parent_id))) {
        selectedIds.add(candidate.id);
        next.push(candidate.id);
        selected.push({
          id: candidate.id,
          relation: depth === 0 ? 'child' : 'subagent',
          snapshot: await snapshotJsonl(candidate.path),
        });
      }
    }
    frontier = next;
    depth += 1;
  }
  return selected;
}

async function copyFilePrefixAtomic(source, target, cutoff, expectedSha256) {
  await mkdir(path.dirname(target), { recursive: true });
  const temporary = `${target}.${process.pid}.${randomUUID()}.tmp`;
  const sourceHandle = await open(source, 'r');
  const targetHandle = await open(temporary, 'wx');
  const hash = createHash('sha256');
  let position = 0;
  try {
    const chunk = Buffer.allocUnsafe(Math.min(JSONL_CHUNK_BYTES, Math.max(1, cutoff)));
    while (position < cutoff) {
      const wanted = Math.min(chunk.length, cutoff - position);
      const { bytesRead } = await sourceHandle.read(chunk, 0, wanted, position);
      if (bytesRead === 0) fail(`Source session ended before cutoff while archiving: ${source}`, 'SESSION_CHANGED');
      const bytes = chunk.subarray(0, bytesRead);
      hash.update(bytes);
      let written = 0;
      while (written < bytes.length) {
        const result = await targetHandle.write(bytes, written, bytes.length - written, position + written);
        if (result.bytesWritten === 0) fail(`Unable to write raw archive: ${target}`, 'RAW_ARCHIVE_VERIFY_FAILED');
        written += result.bytesWritten;
      }
      position += bytesRead;
    }
    await targetHandle.sync();
  } catch (error) {
    await targetHandle.close().catch(() => {});
    await sourceHandle.close().catch(() => {});
    await rm(temporary, { force: true }).catch(() => {});
    throw error;
  }
  await targetHandle.close();
  await sourceHandle.close();
  const actualSha256 = hash.digest('hex');
  if (position !== cutoff || actualSha256 !== expectedSha256) {
    await rm(temporary, { force: true });
    fail(`Source session prefix changed while archiving: ${source}`, 'SESSION_CHANGED', {
      expected_bytes: cutoff,
      actual_bytes: position,
      expected_sha256: expectedSha256,
      actual_sha256: actualSha256,
    });
  }
  await rename(temporary, target);
}

function privateDataHome(options) {
  if (options['raw-home']) return path.resolve(String(options['raw-home']));
  if (process.platform === 'win32' && process.env.LOCALAPPDATA) return path.join(process.env.LOCALAPPDATA, 'agent-handoffs', 'raw');
  if (process.platform === 'darwin') return path.join(homedir(), 'Library', 'Application Support', 'agent-handoffs', 'raw');
  return path.join(process.env.XDG_DATA_HOME || path.join(homedir(), '.local', 'share'), 'agent-handoffs', 'raw');
}

async function hardenPrivateDirectory(directory, existingFiles = []) {
  const result = { attempted: true, method: process.platform === 'win32' ? 'icacls' : 'chmod-700', ok: false, warning: null };
  const preexistingProbe = path.join(directory, `.acl-existing-${process.pid}-${randomUUID()}`);
  try {
    await writeFile(preexistingProbe, 'existing-probe', { flag: 'wx' });
    await chmod(directory, 0o700);
    if (process.platform === 'win32') {
      const identity = await run('whoami.exe', ['/user', '/fo', 'csv', '/nh'], { allowFailure: true });
      const sid = identity.stdout.toString('utf8').match(/S-\d-(?:\d+-)+\d+/)?.[0];
      if (!sid) fail('Unable to determine current Windows user SID', 'ACL_USER_UNKNOWN');
      const acl = await run('icacls.exe', [directory, '/inheritance:r', '/grant:r', `*${sid}:(OI)(CI)F`, '/T', '/C'], { allowFailure: true });
      if (acl.code !== 0) fail(acl.stderr.toString('utf8') || 'icacls failed', 'ACL_FAILED');
      for (const file of [...existingFiles, preexistingProbe]) {
        const direct = await run('icacls.exe', [file, '/inheritance:r', '/grant:r', `*${sid}:F`, '/C'], { allowFailure: true });
        if (direct.code !== 0) fail(direct.stderr.toString('utf8') || `icacls failed for ${file}`, 'ACL_FAILED');
      }
    } else {
      for (const file of [...existingFiles, preexistingProbe]) await chmod(file, 0o600);
    }
    if (await readFile(preexistingProbe, 'utf8') !== 'existing-probe') fail('Unable to read pre-hardening ACL probe', 'ACL_FAILED');
    for (const file of existingFiles) await sha256File(file);
    const probe = path.join(directory, `.acl-probe-${process.pid}-${randomUUID()}`);
    await writeFile(probe, 'probe', { flag: 'wx' });
    if (await readFile(probe, 'utf8') !== 'probe') fail('Unable to read post-hardening ACL probe', 'ACL_FAILED');
    await rm(probe, { force: true });
    await rm(preexistingProbe, { force: true });
    result.ok = true;
  } catch (error) {
    result.warning = error.message;
    await rm(preexistingProbe, { force: true }).catch(() => {});
  }
  return result;
}

async function archiveRawSessions(handoffId, snapshots, options) {
  const root = path.join(privateDataHome(options), handoffId);
  if (!(await isEmptyDirectory(root))) fail(`Raw archive directory is not empty: ${root}`, 'OUTPUT_EXISTS');
  await mkdir(root, { recursive: true });
  const files = [];
  for (const item of snapshots) {
    const name = `${item.relation}-${item.id.replace(/[^A-Za-z0-9._-]/g, '_')}.jsonl`;
    const target = path.join(root, name);
    await copyFilePrefixAtomic(item.snapshot.file, target, item.snapshot.cutoff_bytes, item.snapshot.sha256);
    const archivedInfo = await stat(target);
    if (archivedInfo.size !== item.snapshot.cutoff_bytes || await sha256File(target) !== item.snapshot.sha256) {
      fail(`Raw archive readback failed for ${item.id}`, 'RAW_ARCHIVE_VERIFY_FAILED');
    }
    files.push({
      id: item.id,
      relation: item.relation,
      file: name,
      source_path: item.snapshot.file,
      bytes: item.snapshot.cutoff_bytes,
      sha256: item.snapshot.sha256,
      cutoff_bytes: item.snapshot.cutoff_bytes,
      stable_during_read: item.snapshot.stable_during_read,
      archive_path: target,
    });
  }
  const acl = process.platform === 'win32' && options['allow-weak-private-archive']
    ? { attempted: false, method: 'weak-permissions-explicitly-accepted', ok: false, warning: 'Windows ACL hardening was explicitly skipped.' }
    : await hardenPrivateDirectory(root, files.map((item) => item.archive_path));
  if (!acl.ok && !options['allow-weak-private-archive']) {
    fail(`Private archive ACL hardening failed: ${acl.warning}`, 'ACL_FAILED');
  }
  const indexFiles = files.map(({ archive_path: _archivePath, ...item }) => item);
  await writeJson(path.join(root, 'raw-index.json'), { handoff_id: handoffId, plaintext: true, files: indexFiles, acl });
  if (!options['allow-weak-private-archive']) {
    if (process.platform === 'win32') {
      const identity = await run('whoami.exe', ['/user', '/fo', 'csv', '/nh'], { allowFailure: true });
      const sid = identity.stdout.toString('utf8').match(/S-\d-(?:\d+-)+\d+/)?.[0];
      if (!sid) fail('Unable to determine current Windows user SID for raw index', 'ACL_USER_UNKNOWN');
      const indexAcl = await run('icacls.exe', [path.join(root, 'raw-index.json'), '/inheritance:r', '/grant:r', `*${sid}:F`, '/C'], { allowFailure: true });
      if (indexAcl.code !== 0) fail(indexAcl.stderr.toString('utf8') || 'raw-index ACL failed', 'ACL_FAILED');
    } else {
      await chmod(path.join(root, 'raw-index.json'), 0o600);
    }
  }
  return { location: root, plaintext: true, included_in_portable_bundle: false, acl, files };
}

function defaultState() {
  return {
    objective: 'Reconstruct the project state before continuing development.',
    in_scope: [],
    out_of_scope: [],
    tasks: [{
      id: 'reconstruct-state',
      title: 'Reconstruct authoritative task state',
      status: 'BLOCKED',
      dependencies: [],
      evidence: [{ kind: 'handoff', ref: 'No --state file was supplied during export.' }],
      next_step: null,
      validation: [],
    }],
    decisions: [],
    deferrals: [],
    acceptance: [],
    verification: [],
    instructions: { project_files: [], global_candidate: null, memory_candidate: null, memory_sources: [] },
    skills: [],
    environment_requirements: {
      commands: [],
      environment_variables: [],
      mcp_namespaces: [],
      services: [],
      devices: [],
      deepseek_harness: {
        package: '@deepseek-ai/dsh',
        verified_version: null,
        verified_at: null,
        evidence: null,
      },
    },
    exact_authorizations: [],
    limitations: ['No structured state input was supplied.'],
  };
}

async function loadState(options) {
  if (!options.state) return defaultState();
  const suppliedText = await readFile(path.resolve(String(options.state)), 'utf8');
  const supplied = JSON.parse(suppliedText.replace(/^\uFEFF/, ''));
  const defaults = defaultState();
  return {
    ...defaults,
    ...supplied,
    instructions: { ...defaults.instructions, ...(supplied.instructions || {}) },
    environment_requirements: {
      ...defaults.environment_requirements,
      ...(supplied.environment_requirements || {}),
      deepseek_harness: {
        ...defaults.environment_requirements.deepseek_harness,
        ...(supplied.environment_requirements?.deepseek_harness || {}),
      },
    },
  };
}

function validateState(state) {
  state = normalizeStateForExport(state);
  const allowedKeys = new Set([
    'objective', 'in_scope', 'out_of_scope', 'tasks', 'decisions', 'deferrals', 'acceptance',
    'verification', 'instructions', 'skills', 'environment_requirements', 'exact_authorizations', 'limitations',
  ]);
  const unknownKeys = Object.keys(state || {}).filter((key) => !allowedKeys.has(key));
  if (unknownKeys.length) fail(`State contains unknown keys: ${unknownKeys.join(', ')}`, 'STATE_INVALID');
  if (typeof state.objective !== 'string' || !state.objective.trim()) fail('State objective is required', 'STATE_INVALID');
  const ids = new Set();
  for (const task of state.tasks || []) {
    if (!task.id || ids.has(task.id)) fail(`Task id is missing or duplicated: ${task.id}`, 'STATE_INVALID');
    ids.add(task.id);
    if (!TASK_STATUSES.has(task.status)) fail(`Unsupported task status: ${task.status}`, 'STATE_INVALID');
    if (!Array.isArray(task.evidence) || task.evidence.length === 0) fail(`Task ${task.id} has no evidence`, 'STATE_INVALID');
    for (const evidence of task.evidence) {
      if (!evidence || !EVIDENCE_KINDS.has(evidence.kind) || typeof evidence.ref !== 'string' || !evidence.ref.trim()) {
        fail(`Task ${task.id} contains invalid evidence`, 'STATE_INVALID', evidence);
      }
      if (evidence.path !== undefined) safeRelative(evidence.path);
    }
    if (task.status === 'DEFERRED' && (typeof task.reopen_condition !== 'string' || !task.reopen_condition.trim())) {
      fail(`Deferred task ${task.id} requires reopen_condition`, 'STATE_INVALID');
    }
    if (task.status === 'BLOCKED' && (typeof task.blocker !== 'string' || !task.blocker.trim())) {
      fail(`Blocked task ${task.id} requires blocker`, 'STATE_INVALID');
    }
    if (['DONE', 'DEFERRED', 'BLOCKED'].includes(task.status) && task.next_step) {
      fail(`Task ${task.id} cannot be ${task.status} with an automatic next_step`, 'STATE_INVALID');
    }
    if (task.authorization_id && !task.authorization_match) {
      fail(`Task ${task.id} requires authorization_match with authorization_id`, 'STATE_INVALID');
    }
    if (task.authorization_id) {
      const match = task.authorization_match;
      if (!match.action || !match.target || !match.intent || !Array.isArray(match.constraints) ||
          !Array.isArray(match.preconditions) || !Object.hasOwn(match, 'account_requirement')) {
        fail(`Task ${task.id} authorization_match is incomplete`, 'STATE_INVALID');
      }
    }
  }
  for (const task of state.tasks || []) {
    for (const dependency of task.dependencies || []) {
      if (!ids.has(dependency)) fail(`Task ${task.id} depends on unknown task ${dependency}`, 'STATE_INVALID');
    }
  }
  const authorizationIds = new Set();
  const authorizationById = new Map();
  for (const authorization of state.exact_authorizations || []) {
    if (!authorization.id || authorizationIds.has(authorization.id)) {
      fail(`Authorization id is missing or duplicated: ${authorization.id}`, 'STATE_INVALID');
    }
    authorizationIds.add(authorization.id);
    authorizationById.set(authorization.id, authorization);
    if (!authorization.action || !authorization.target || !authorization.intent || !authorization.source_ref ||
        !Array.isArray(authorization.constraints) || !Array.isArray(authorization.preconditions) ||
        !Object.hasOwn(authorization, 'account_requirement') || authorization.target.includes('*') || authorization.target.includes('?') ||
        authorization.effect !== 'necessary-not-sufficient' || authorization.receiver_permission_required !== true) {
      fail('Each exact authorization requires literal action, target, intent, constraints, account_requirement, preconditions, source_ref, and receiver boundary fields', 'STATE_INVALID', authorization);
    }
    if (authorization.expires_at && Number.isNaN(Date.parse(authorization.expires_at))) {
      fail(`Authorization ${authorization.id} has invalid expires_at`, 'STATE_INVALID');
    }
  }
  for (const task of state.tasks || []) {
    if (task.authorization_id && !authorizationIds.has(task.authorization_id)) {
      fail(`Task ${task.id} references unknown authorization ${task.authorization_id}`, 'STATE_INVALID');
    }
    if (task.authorization_id) {
      const match = exactAuthorizationMatch(task.authorization_match, authorizationById.get(task.authorization_id));
      if (!match.ok) fail(`Task ${task.id} does not exactly match authorization ${task.authorization_id}`, 'STATE_INVALID', match.failures);
    }
  }
  const verificationIds = new Set();
  for (const item of state.verification || []) {
    if (!item.id || !item.layer) fail('Each verification item requires id and layer', 'STATE_INVALID', item);
    if (!VERIFICATION_LEVELS.has(item.layer)) fail(`Unsupported verification layer: ${item.layer}`, 'STATE_INVALID');
    if (verificationIds.has(item.id)) fail(`Verification id is duplicated: ${item.id}`, 'STATE_INVALID');
    verificationIds.add(item.id);
    if (item.command !== undefined && (!Array.isArray(item.command) || item.command.length === 0)) {
      fail(`Verification ${item.id} command must be a non-empty argument array`, 'STATE_INVALID');
    }
    if (item.command?.some((argument) => typeof argument !== 'string')) {
      fail(`Verification ${item.id} command arguments must be strings`, 'STATE_INVALID');
    }
    normalizeVerificationCwd(item.cwd);
  }
  for (const key of ['commands', 'mcp_namespaces']) {
    if (!Array.isArray(state.environment_requirements?.[key])) fail(`environment_requirements.${key} must be an array`, 'STATE_INVALID');
  }
  if (!Array.isArray(state.environment_requirements?.environment_variables)) {
    fail('environment_requirements.environment_variables must be an array', 'STATE_INVALID');
  }
  const environmentNames = new Set();
  for (const requirement of state.environment_requirements.environment_variables) {
    const normalized = normalizeEnvironmentVariableRequirement(requirement);
    if (environmentNames.has(normalized.name)) fail(`Environment variable is duplicated: ${normalized.name}`, 'STATE_INVALID');
    environmentNames.add(normalized.name);
  }
  const harness = state.environment_requirements?.deepseek_harness;
  if (!harness || harness.package !== '@deepseek-ai/dsh') {
    fail('environment_requirements.deepseek_harness.package must be @deepseek-ai/dsh', 'STATE_INVALID');
  }
  if (harness.verified_version !== null && (typeof harness.verified_version !== 'string' || !harness.verified_version.trim())) {
    fail('A verified DeepSeek Harness version must be a non-empty string or null', 'STATE_INVALID');
  }
  if (harness.verified_version !== null &&
      (typeof harness.verified_at !== 'string' || Number.isNaN(Date.parse(harness.verified_at)) ||
       typeof harness.evidence !== 'string' || !harness.evidence.trim())) {
    fail('A verified DeepSeek Harness version requires verified_at and evidence', 'STATE_INVALID');
  }
  if (!Array.isArray(state.instructions?.project_files) || !Array.isArray(state.instructions?.memory_sources)) {
    fail('instructions.project_files and instructions.memory_sources must be arrays', 'STATE_INVALID');
  }
  for (const skill of state.skills || []) {
    const name = typeof skill === 'string' ? skill : skill?.name;
    if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name || '')) fail(`Invalid Skill name: ${name}`, 'STATE_INVALID');
  }
  return state;
}

function exactAuthorizationMatch(request, authorization, now = Date.now()) {
  const failures = [];
  if (!request || !authorization) return { ok: false, failures: ['missing request or authorization'] };
  for (const field of ['action', 'target', 'intent', 'account_requirement']) {
    if ((request[field] ?? null) !== (authorization[field] ?? null)) failures.push(`${field} mismatch`);
  }
  const requestedConstraints = [...(request.constraints || [])].map(String).sort();
  const allowedConstraints = [...(authorization.constraints || [])].map(String).sort();
  if (canonicalJson(requestedConstraints) !== canonicalJson(allowedConstraints)) failures.push('constraints mismatch');
  const requestedPreconditions = [...(request.preconditions || [])].map(String).sort();
  const allowedPreconditions = [...(authorization.preconditions || [])].map(String).sort();
  if (canonicalJson(requestedPreconditions) !== canonicalJson(allowedPreconditions)) failures.push('preconditions mismatch');
  if (authorization.expires_at && Date.parse(authorization.expires_at) <= now) failures.push('authorization expired');
  if (authorization.effect !== 'necessary-not-sufficient') failures.push('authorization effect is not bounded');
  if (authorization.receiver_permission_required !== true) failures.push('receiver permission boundary missing');
  return { ok: failures.length === 0, failures };
}

function assertStructuredStateNoSecrets(state) {
  const text = JSON.stringify(state);
  const findings = [];
  for (const pattern of SECRET_VALUE_PATTERNS) {
    pattern.re.lastIndex = 0;
    if (pattern.re.test(text)) findings.push(pattern.name);
  }
  if (findings.length) fail('Structured state contains secret-like values; redact it before export', 'STATE_SECRET', [...new Set(findings)]);
}

function nextActionableTask(tasks) {
  const byId = new Map(tasks.map((task) => [task.id, task]));
  return tasks.find((task) => {
    if (!['PARTIALLY_DONE', 'NOT_DONE'].includes(task.status)) return false;
    if (!task.next_step) return false;
    return (task.dependencies || []).every((dependency) => byId.get(dependency)?.status === 'DONE');
  }) || null;
}

async function gitState(root) {
  const [head, branch, statusResult, staged, working, untracked, ignored, autocrlf, filemode, submodules, unmerged, workingAdded, stagedAdded] = await Promise.all([
    git(['rev-parse', 'HEAD'], root),
    git(['symbolic-ref', '--quiet', '--short', 'HEAD'], root, { allowFailure: true }),
    git(['status', '--porcelain=v2', '-z', '--untracked-files=all'], root),
    git(['diff', '--cached', '--binary', '--full-index', '--no-ext-diff'], root),
    git(['diff', '--binary', '--full-index', '--no-ext-diff'], root),
    git(['ls-files', '--others', '--exclude-standard', '-z'], root),
    git(['ls-files', '--others', '-i', '--exclude-standard', '-z'], root),
    git(['config', '--get', 'core.autocrlf'], root, { allowFailure: true }),
    git(['config', '--get', 'core.filemode'], root, { allowFailure: true }),
    git(['submodule', 'status', '--recursive'], root, { allowFailure: true }),
    git(['ls-files', '--unmerged', '-z'], root),
    git(['diff', '--name-only', '--diff-filter=A', '-z'], root),
    git(['diff', '--cached', '--name-only', '--diff-filter=A', '-z'], root),
  ]);
  const changed = splitNul((await git(['diff', '--name-only', '-z', 'HEAD'], root)).stdout);
  const stagedAddedSet = new Set(splitNul(stagedAdded.stdout).map(normalizeSlashes));
  const intentToAdd = splitNul(workingAdded.stdout).map(normalizeSlashes).filter((entry) => !stagedAddedSet.has(entry));
  return {
    head: head.stdout.toString('utf8').trim(),
    branch: branch.code === 0 ? branch.stdout.toString('utf8').trim() : null,
    detached: branch.code !== 0,
    status_porcelain_v2_z_base64: statusResult.stdout.toString('base64'),
    status_sha256: sha256Buffer(statusResult.stdout),
    changed_paths: [...new Set(changed)].sort(),
    untracked_paths: splitNul(untracked.stdout).sort(),
    ignored_paths: splitNul(ignored.stdout).sort(),
    staged_patch: staged.stdout,
    working_patch: working.stdout,
    core_autocrlf: autocrlf.code === 0 ? autocrlf.stdout.toString('utf8').trim() : null,
    core_filemode: filemode.code === 0 ? filemode.stdout.toString('utf8').trim() : null,
    submodules: submodules.code === 0 ? submodules.stdout.toString('utf8').trim().split(/\r?\n/).filter(Boolean) : [],
    unmerged_paths: [...new Set(splitNul(unmerged.stdout).map((entry) => normalizeSlashes(entry.replace(/^.*\t/, ''))))].sort(),
    intent_to_add_paths: [...new Set(intentToAdd)].sort(),
    lfs_detected: await exists(path.join(root, '.gitattributes'))
      ? /filter=lfs/i.test(await readFile(path.join(root, '.gitattributes'), 'utf8'))
      : false,
  };
}

async function indexProjectFiles(root, relativePaths = null, options = {}) {
  let paths;
  if (relativePaths) {
    paths = [...new Set(relativePaths.map(normalizeSlashes))];
  } else {
    paths = (await walk(root, options)).map((entry) => entry.relative);
  }
  paths = paths.filter((entry) => entry && !entry.startsWith('.agent-handoff/'));
  assertNoCaseCollisions(paths);
  const files = [];
  for (const relative of paths.sort()) {
    const safe = safeRelative(relative);
    const absolute = resolveInside(root, safe);
    if (!(await exists(absolute))) {
      files.push({ path: safe, type: 'deleted' });
      continue;
    }
    const info = await lstat(absolute);
    if (info.isSymbolicLink()) {
      files.push({ path: safe, type: 'symlink', target: await readlink(absolute) });
    } else if (info.isFile()) {
      files.push({ path: safe, type: 'file', bytes: info.size, sha256: await sha256File(absolute), mode: info.mode & 0o777 });
    }
  }
  return files;
}

async function secretFindings(root, entries) {
  const findings = [];
  for (const entry of entries) {
    if (entry.type !== 'file') continue;
    if (SECRET_PATH_RE.test(entry.path)) {
      findings.push({ path: entry.path, kind: 'secret-path' });
      continue;
    }
    if (entry.bytes > TEXT_LIMIT) continue;
    const absolute = resolveInside(root, entry.path);
    const buffer = await readFile(absolute);
    if (buffer.includes(0)) continue;
    const text = buffer.toString('utf8');
    for (const pattern of SECRET_VALUE_PATTERNS) {
      pattern.re.lastIndex = 0;
      if (pattern.re.test(text)) findings.push({ path: entry.path, kind: pattern.name });
    }
  }
  return findings;
}

function unsafeSymlinks(root, entries) {
  const rootResolved = path.resolve(root);
  const prefix = rootResolved.endsWith(path.sep) ? rootResolved : `${rootResolved}${path.sep}`;
  return entries.filter((entry) => {
    if (entry.type !== 'symlink') return false;
    if (path.isAbsolute(entry.target)) return true;
    const linkParent = path.dirname(resolveInside(root, entry.path));
    const target = path.resolve(linkParent, entry.target);
    const comparableTarget = process.platform === 'win32' ? target.toLowerCase() : target;
    const comparablePrefix = process.platform === 'win32' ? prefix.toLowerCase() : prefix;
    return !comparableTarget.startsWith(comparablePrefix);
  }).map((entry) => entry.path);
}

async function copyIndexedFiles(sourceRoot, targetRoot, entries, maxFileBytes = DEFAULT_MAX_FILE_BYTES) {
  for (const entry of entries) {
    if (entry.type === 'deleted') continue;
    const source = resolveInside(sourceRoot, entry.path);
    const target = resolveInside(targetRoot, entry.path);
    await mkdir(path.dirname(target), { recursive: true });
    if (entry.type === 'symlink') {
      await symlink(entry.target, target);
    } else if (entry.type === 'file') {
      if (entry.bytes > maxFileBytes) fail(`File exceeds maximum portable size: ${entry.path}`, 'FILE_TOO_LARGE');
      await copyFile(source, target);
    }
  }
}

async function findConventionallyExcludedDirectories(root) {
  const excluded = [];
  async function visit(directory, relative, depth) {
    if (depth > 5) return;
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const rel = relative ? `${relative}/${entry.name}` : entry.name;
      if (IGNORED_DIRS.has(entry.name)) {
        excluded.push(normalizeSlashes(rel));
        continue;
      }
      await visit(path.join(directory, entry.name), rel, depth + 1);
    }
  }
  await visit(root, '', 0);
  return excluded.sort();
}

async function auditReachableGitHistory(root) {
  const commits = (await git(['rev-list', 'HEAD'], root)).stdout.toString('utf8').split(/\r?\n/).filter(Boolean);
  const names = splitNul((await git(['log', '--format=', '--name-only', '-z', 'HEAD'], root)).stdout)
    .map((entry) => normalizeSlashes(entry.replace(/^\r?\n+/, '')))
    .filter(Boolean);
  const findings = [];
  for (const historicalPath of names) {
    if (SECRET_PATH_RE.test(historicalPath)) findings.push({ kind: 'secret-path-in-history', path: historicalPath });
  }
  const grepPattern = '(sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|AKIA[0-9A-Z]{16}|Bearer[[:space:]]+[A-Za-z0-9._~+/=-]{16,}|(api[_-]?key|access[_-]?token|secret|password|passwd)[[:space:]]*[:=][[:space:]]*[^[:space:]]{8,})';
  for (let index = 0; index < commits.length; index += 50) {
    const chunk = commits.slice(index, index + 50);
    const result = await git(['grep', '-I', '-E', '-l', grepPattern, ...chunk], root, { allowFailure: true });
    if (![0, 1].includes(result.code)) fail('Unable to audit reachable Git history for secrets', 'GIT_HISTORY_AUDIT_FAILED');
    for (const line of result.stdout.toString('utf8').split(/\r?\n/).filter(Boolean)) {
      const separator = line.indexOf(':');
      findings.push({
        kind: 'secret-value-in-history',
        commit: separator > 0 ? line.slice(0, separator) : null,
        path: separator > 0 ? normalizeSlashes(line.slice(separator + 1)) : normalizeSlashes(line),
      });
    }
  }
  const unique = new Map();
  for (const finding of findings) unique.set(canonicalJson(finding), finding);
  return { commits_scanned: commits.length, findings: [...unique.values()] };
}

async function findByteExactOverlayPaths(root, trackedPaths, changedPaths) {
  const formatResult = await git(['rev-parse', '--show-object-format'], root, { allowFailure: true });
  const objectFormat = formatResult.code === 0 ? formatResult.stdout.toString('utf8').trim() : 'sha1';
  if (!['sha1', 'sha256'].includes(objectFormat)) {
    fail(`Unsupported Git object format: ${objectFormat}`, 'GIT_OBJECT_FORMAT_UNSUPPORTED');
  }

  const staged = splitNul((await git(['ls-files', '--stage', '-z'], root)).stdout);
  const indexOids = new Map();
  for (const record of staged) {
    const tab = record.indexOf('\t');
    if (tab < 0) continue;
    const [mode, oid, stage] = record.slice(0, tab).trim().split(/\s+/);
    if (stage === '0' && mode !== '160000') indexOids.set(normalizeSlashes(record.slice(tab + 1)), oid);
  }

  const changed = new Set(changedPaths.map(normalizeSlashes));
  const paths = [];
  for (const trackedPath of trackedPaths.map(normalizeSlashes)) {
    if (changed.has(trackedPath)) continue;
    const expectedOid = indexOids.get(trackedPath);
    if (!expectedOid) continue;
    const absolute = resolveInside(root, trackedPath);
    if (!(await exists(absolute))) continue;
    const info = await lstat(absolute);
    let bytes;
    if (info.isSymbolicLink()) bytes = Buffer.from(await readlink(absolute), 'utf8');
    else if (info.isFile()) bytes = await readFile(absolute);
    else continue;
    if (gitBlobOid(bytes, objectFormat) !== expectedOid) paths.push(trackedPath);
  }
  return { object_format: objectFormat, paths: paths.sort() };
}

async function captureGitProject(root, packageRoot, state) {
  const captured = await gitState(root);
  const historyAudit = await auditReachableGitHistory(root);
  if (historyAudit.findings.length) {
    fail('Reachable Git history contains secret-like paths or values; plaintext portable history is blocked', 'GIT_HISTORY_SECRET', historyAudit.findings);
  }
  const tracked = splitNul((await git(['ls-files', '-z'], root)).stdout);
  const byteExactOverlay = await findByteExactOverlayPaths(root, tracked, captured.changed_paths);
  const overlayPaths = [...new Set([
    ...captured.changed_paths,
    ...captured.untracked_paths,
    ...byteExactOverlay.paths,
  ])];
  const overlayIndex = await indexProjectFiles(root, overlayPaths);
  const securityFindings = await secretFindings(root, overlayIndex);
  const externalSymlinks = unsafeSymlinks(root, overlayIndex);
  const trackedSet = new Set(tracked.map(normalizeSlashes));
  const trackedSecretPaths = [...new Set([
    ...tracked.filter((entry) => SECRET_PATH_RE.test(normalizeSlashes(entry))),
    ...securityFindings.filter((finding) => trackedSet.has(finding.path)).map((finding) => finding.path),
  ])];
  if (trackedSecretPaths.length) {
    fail('Tracked secret-like files prevent creation of a plaintext portable Git bundle', 'TRACKED_SECRET', trackedSecretPaths);
  }
  const sensitivePaths = new Set(securityFindings.map((finding) => finding.path));
  const externalSymlinkSet = new Set(externalSymlinks);
  const largeFiles = overlayIndex.filter((entry) => entry.type === 'file' && entry.bytes > DEFAULT_MAX_FILE_BYTES).map((entry) => entry.path);
  const largeFileSet = new Set(largeFiles);
  const safeOverlayIndex = overlayIndex.filter((entry) => !sensitivePaths.has(entry.path) && !externalSymlinkSet.has(entry.path) && !largeFileSet.has(entry.path));
  const blockers = [];
  if (securityFindings.length) blockers.push('Secret-like changed or untracked files require explicit external handling.');
  if (externalSymlinks.length) blockers.push('External symlinks are detected and are not portable.');
  if (captured.submodules.length) blockers.push('Submodules are detected but not bundled by v1.');
  if (captured.lfs_detected) blockers.push('Git LFS is detected; object availability must be verified separately.');
  if (captured.unmerged_paths.length) blockers.push('Unmerged index entries must be resolved before portable export.');
  if (captured.intent_to_add_paths.length) blockers.push('Intent-to-add index entries cannot be restored exactly by v1.');
  if (largeFiles.length) blockers.push('Changed or untracked files above the portable size threshold require an explicit transport choice.');

  const projectDir = path.join(packageRoot, 'project');
  await mkdir(projectDir, { recursive: true });
  await git(['bundle', 'create', path.join(projectDir, 'repo.bundle'), 'HEAD'], root);
  await atomicWrite(path.join(projectDir, 'staged.patch'), captured.staged_patch);
  await atomicWrite(path.join(projectDir, 'working.patch'), captured.working_patch);
  await writeJson(path.join(projectDir, 'overlay-index.json'), safeOverlayIndex);
  await copyIndexedFiles(root, path.join(projectDir, 'workspace-overlay'), safeOverlayIndex);
  const safeUntracked = captured.untracked_paths.filter((entry) => !sensitivePaths.has(normalizeSlashes(entry)));
  const fileIndex = await indexProjectFiles(root, [...new Set([...tracked, ...safeUntracked])]);
  await writeJson(path.join(projectDir, 'files-index.json'), fileIndex);
  const { staged_patch: _stagedPatch, working_patch: _workingPatch, ...manifestGitState } = captured;
  return {
    vcs: 'git',
    ...manifestGitState,
    staged_patch_sha256: sha256Buffer(captured.staged_patch),
    working_patch_sha256: sha256Buffer(captured.working_patch),
    object_format: byteExactOverlay.object_format,
    byte_exact_overlay_paths: byteExactOverlay.paths,
    overlay_index: safeOverlayIndex,
    file_index: fileIndex,
    file_index_count: fileIndex.length,
    security_findings: securityFindings,
    excluded_sensitive_paths: [...sensitivePaths].sort(),
    external_symlinks: externalSymlinks,
    large_files: largeFiles,
    portable_blockers: blockers,
    portable_ready: blockers.length === 0,
    ignored_count: captured.ignored_paths.length,
    ignored_sample: captured.ignored_paths.slice(0, 100),
    history_security_audit: { commits_scanned: historyAudit.commits_scanned, findings: [] },
    external_requirements: state.environment_requirements || {},
  };
}

async function captureNonGitProject(root, packageRoot, state, options = {}) {
  const fileIndex = await indexProjectFiles(root, null, options);
  const securityFindings = await secretFindings(root, fileIndex);
  const externalSymlinks = unsafeSymlinks(root, fileIndex);
  const sensitivePaths = new Set(securityFindings.map((finding) => finding.path));
  const externalSymlinkSet = new Set(externalSymlinks);
  const largeFiles = fileIndex.filter((entry) => entry.type === 'file' && entry.bytes > DEFAULT_MAX_FILE_BYTES).map((entry) => entry.path);
  const largeFileSet = new Set(largeFiles);
  const included = fileIndex.filter((entry) => !sensitivePaths.has(entry.path) && !externalSymlinkSet.has(entry.path) && !largeFileSet.has(entry.path));
  const excluded = fileIndex.filter((entry) => sensitivePaths.has(entry.path) || externalSymlinkSet.has(entry.path) || largeFileSet.has(entry.path));
  const conventionalExclusions = await findConventionallyExcludedDirectories(root);
  const projectDir = path.join(packageRoot, 'project');
  await mkdir(projectDir, { recursive: true });
  await writeJson(path.join(projectDir, 'files-index.json'), included);
  await copyIndexedFiles(root, path.join(projectDir, 'workspace-snapshot'), included);
  return {
    vcs: 'none',
    file_index: included,
    file_index_count: included.length,
    excluded_paths: excluded.map((entry) => entry.path),
    security_findings: securityFindings,
    external_symlinks: externalSymlinks,
    large_files: largeFiles,
    conventionally_excluded_directories: conventionalExclusions,
    portable_blockers: [
      ...(securityFindings.length ? ['Secret-like paths are excluded and must be reconfigured on the target.'] : []),
      ...(externalSymlinks.length ? ['External symlinks are detected and are not portable.'] : []),
      ...(largeFiles.length ? ['Files above the portable size threshold require an explicit transport choice.'] : []),
    ],
    portable_ready: excluded.length === 0 && externalSymlinks.length === 0 && largeFiles.length === 0,
    external_requirements: state.environment_requirements || {},
  };
}

async function skillCompatibility(skillPath) {
  const entries = await walk(skillPath, { maxDepth: 8, ignoreDirs: new Set(['.git', 'node_modules']) });
  const textParts = [];
  for (const entry of entries) {
    const info = await lstat(entry.absolute);
    if (!info.isFile() || info.size > TEXT_LIMIT || !/\.(?:md|ya?ml|json|js|mjs|cjs|ts|py|ps1|sh)$/i.test(entry.relative)) continue;
    textParts.push(await readFile(entry.absolute, 'utf8'));
  }
  const text = textParts.join('\n');
  const blockedMarkers = ['codex_app__', '::code-comment', '::created-thread', '.codex/plugins/', 'computer-use:', 'chatcut:'];
  const adaptMarkers = ['python3', '/tmp/', '$HOME', 'jq ', 'sed ', 'find ', '#!/usr/bin/env bash'];
  const blocked = blockedMarkers.filter((marker) => text.includes(marker));
  const adaptations = adaptMarkers.filter((marker) => text.includes(marker));
  return { blocked_markers: blocked, adaptation_markers: adaptations };
}

async function skillMetadata(skillPath, entries) {
  const skillText = await readFile(path.join(skillPath, 'SKILL.md'), 'utf8');
  const declared = skillText.match(/^license:\s*["']?([^\r\n"']+)/m)?.[1]?.trim() || null;
  const licenseEntry = entries.find((entry) => /^licen[cs]e(?:\.[^/]*)?$/i.test(entry.path));
  return {
    license: declared || (licenseEntry ? 'see-packaged-license-file' : 'not-declared'),
    license_file: licenseEntry?.path || null,
    content: {
      scripts: entries.filter((entry) => entry.path.startsWith('scripts/')).length,
      references: entries.filter((entry) => entry.path.startsWith('references/')).length,
      assets: entries.filter((entry) => entry.path.startsWith('assets/')).length,
    },
  };
}

async function directoryDigest(root, runtimeOnly = false) {
  const entries = (await indexProjectFiles(root)).filter((entry) => !runtimeOnly || !entry.path.startsWith('scripts/tests/'));
  return sha256Buffer(Buffer.from(canonicalJson(entries)));
}

async function locateSkill(name, projectRoot, receiverOnly = false) {
  const roots = [
    path.join(projectRoot, '.dsh', 'skills'),
    path.join(projectRoot, '.agents', 'skills'),
    path.join(homedir(), '.dsh', 'skills'),
    path.join(homedir(), '.agents', 'skills'),
    ...(!receiverOnly ? [path.join(homedir(), '.codex', 'skills')] : []),
  ];
  for (const root of roots) {
    const candidate = path.join(root, name);
    if (await exists(path.join(candidate, 'SKILL.md'))) return candidate;
  }
  return null;
}

async function installSkillCopy(source, target, runtimeOnly = false) {
  if (normalizeComparablePath(source) === normalizeComparablePath(target)) {
    return { path: target, installed: false, reused: true, digest: await directoryDigest(source, runtimeOnly) };
  }
  const sourceDigest = await directoryDigest(source, runtimeOnly);
  if (await exists(target)) {
    const targetDigest = await directoryDigest(target, runtimeOnly);
    if (sourceDigest !== targetDigest) fail(`Receiver Skill conflicts with existing copy: ${target}`, 'SKILL_CONFLICT');
    return { path: target, installed: false, reused: true, digest: sourceDigest };
  }
  await mkdir(path.dirname(target), { recursive: true });
  await cp(source, target, {
    recursive: true,
    force: false,
    errorOnExist: true,
    filter: (entry) => !runtimeOnly || !normalizeSlashes(entry).includes('/scripts/tests/'),
  });
  const targetDigest = await directoryDigest(target, runtimeOnly);
  if (targetDigest !== sourceDigest) fail(`Receiver Skill copy failed digest verification: ${target}`, 'SKILL_COPY_VERIFY_FAILED');
  return { path: target, installed: true, reused: false, digest: sourceDigest };
}

async function auditSkills(projectRoot, state, packageRoot, portable) {
  const requested = new Map();
  for (const item of state.skills || []) {
    const normalized = typeof item === 'string' ? { name: item, required: true } : item;
    if (normalized?.name) requested.set(normalized.name, { ...normalized, explicit: true });
  }
  requested.set('handoff-codex-to-dsh', {
    name: 'handoff-codex-to-dsh',
    required: true,
    source: SKILL_ROOT,
    explicit: true,
    receiver_skill: true,
  });
  for (const projectSkills of [path.join(projectRoot, '.dsh', 'skills'), path.join(projectRoot, '.agents', 'skills')]) {
    if (await exists(projectSkills)) {
      for (const entry of await readdir(projectSkills, { withFileTypes: true })) {
        if (entry.isDirectory() && await exists(path.join(projectSkills, entry.name, 'SKILL.md'))) {
          if (!requested.has(entry.name)) requested.set(entry.name, { name: entry.name, required: false, explicit: false });
        }
      }
    }
  }
  const reports = [];
  for (const item of requested.values()) {
    const source = item.source ? path.resolve(item.source) : await locateSkill(item.name, projectRoot, false);
    if (!source) {
      reports.push({
        name: item.name,
        required: item.required !== false,
        verdict: item.explicit ? 'blocked' : 'not-required',
        reason: 'Skill source was not found.',
      });
      continue;
    }
    const compatibility = item.receiver_skill
      ? { blocked_markers: [], adaptation_markers: [] }
      : await skillCompatibility(source);
    const digestEntries = (await indexProjectFiles(source)).filter((entry) => !item.receiver_skill || !entry.path.startsWith('scripts/tests/'));
    const skillSecurityFindings = await secretFindings(source, digestEntries);
    const skillExternalSymlinks = unsafeSymlinks(source, digestEntries);
    const metadata = await skillMetadata(source, digestEntries);
    const digest = sha256Buffer(Buffer.from(canonicalJson(digestEntries)));
    let verdict;
    let reason = null;
    if (!item.explicit) verdict = 'not-required';
    else if (skillSecurityFindings.length || skillExternalSymlinks.length) {
      verdict = 'blocked';
      reason = skillSecurityFindings.length
        ? 'The selected Skill contains secret-like paths or values.'
        : 'The selected Skill contains a link outside its root.';
    } else if (compatibility.blocked_markers.length) {
      verdict = 'blocked';
      reason = 'Codex-specific runtime markers require a replacement implementation.';
    } else if (compatibility.adaptation_markers.length && item.adapted !== true) {
      verdict = 'blocked';
      reason = 'The selected Skill still contains receiver-incompatible command or path markers.';
    } else if (compatibility.adaptation_markers.length) verdict = 'adapted';
    else verdict = 'portable';
    const report = {
      name: item.name,
      required: item.required !== false,
      source: portable ? undefined : source,
      source_hint: portable ? path.basename(path.dirname(source)) : undefined,
      source_path_sha256: portable ? sha256Buffer(Buffer.from(normalizeComparablePath(source))) : undefined,
      digest,
      verdict,
      reason,
      receiver_skill: Boolean(item.receiver_skill),
      security_findings: skillSecurityFindings,
      external_symlinks: skillExternalSymlinks,
      ...metadata,
      ...compatibility,
    };
    reports.push(report);
    if (portable && !item.receiver_skill && ['portable', 'adapted'].includes(verdict)) {
      await cp(source, path.join(packageRoot, 'skills', item.name), { recursive: true, force: false, errorOnExist: true });
    }
  }
  if (portable) {
    await cp(SKILL_ROOT, path.join(packageRoot, 'receiver-skill', 'handoff-codex-to-dsh'), {
      recursive: true,
      force: false,
      errorOnExist: true,
      filter: (entry) => !normalizeSlashes(entry).includes('/scripts/tests/'),
    });
  }
  return reports;
}

async function assertTextHasNoSecrets(file, label) {
  const info = await stat(file);
  if (info.size > TEXT_LIMIT) fail(`${label} exceeds the text safety limit`, 'CONTEXT_TOO_LARGE');
  const text = await readFile(file, 'utf8');
  const findings = [];
  for (const pattern of SECRET_VALUE_PATTERNS) {
    pattern.re.lastIndex = 0;
    if (pattern.re.test(text)) findings.push(pattern.name);
  }
  if (findings.length) fail(`${label} contains secret-like values`, 'CONTEXT_SECRET', findings);
  return text;
}

async function collectInstructionContext(projectRoot, state, packageRoot) {
  const requested = new Set([
    'AGENTS.md', 'AGENTS.local.md', 'AGENTS.override.md', 'CLAUDE.md', 'CLAUDE.local.md',
    ...((state.instructions?.project_files || []).map(String)),
  ]);
  const contextRoot = path.join(packageRoot, 'context');
  const projectRecords = [];
  for (const item of requested) {
    const relative = safeRelative(normalizeSlashes(item));
    const source = resolveInside(projectRoot, relative);
    if (!(await exists(source))) continue;
    const info = await lstat(source);
    if (!info.isFile()) continue;
    await assertTextHasNoSecrets(source, `Project instruction ${relative}`);
    const targetRelative = `project/${relative}`;
    const target = resolveInside(contextRoot, targetRelative);
    await mkdir(path.dirname(target), { recursive: true });
    await copyFile(source, target);
    projectRecords.push({
      path: relative,
      receiver_path: relative === 'AGENTS.override.md' ? 'AGENTS.local.md' : relative,
      mapping: relative === 'AGENTS.override.md' ? 'load-as-dsh-local-overlay-candidate' : 'preserve',
      packaged_path: `context/${targetRelative}`,
      sha256: await sha256File(source),
    });
  }
  let globalCandidate = null;
  if (state.instructions?.global_candidate) {
    const source = path.resolve(String(state.instructions.global_candidate));
    if (!(await exists(source))) fail(`Global rules candidate does not exist: ${source}`, 'CONTEXT_MISSING');
    const text = await assertTextHasNoSecrets(source, 'Global rules candidate');
    const target = path.join(contextRoot, 'AGENTS.global.proposed.md');
    await atomicWrite(target, text);
    globalCandidate = { packaged_path: 'context/AGENTS.global.proposed.md', sha256: sha256Buffer(Buffer.from(text)) };
  }
  let memoryCandidate = null;
  if (state.instructions?.memory_candidate) {
    const source = path.resolve(String(state.instructions.memory_candidate));
    if (!(await exists(source))) fail(`Memory candidate does not exist: ${source}`, 'CONTEXT_MISSING');
    const text = await assertTextHasNoSecrets(source, 'Memory candidate');
    const target = path.join(contextRoot, 'memory.project.md');
    await atomicWrite(target, text);
    memoryCandidate = { packaged_path: 'context/memory.project.md', sha256: sha256Buffer(Buffer.from(text)) };
  }
  const overrideRecord = projectRecords.find((item) => item.path === 'AGENTS.override.md');
  const localRecord = projectRecords.find((item) => item.path === 'AGENTS.local.md');
  const contextConflicts = overrideRecord && localRecord && overrideRecord.sha256 !== localRecord.sha256
    ? [{
      source: 'AGENTS.override.md',
      receiver: 'AGENTS.local.md',
      reason: 'Both local instruction files exist with different content; merge is a user-visible choice.',
    }]
    : [];
  const memorySources = (state.instructions?.memory_sources || []).map((source) => ({
    source_ref_sha256: sha256Buffer(Buffer.from(String(source))),
    disposition: memoryCandidate ? 'represented-by-curated-memory-candidate' : 'omitted-no-curated-candidate',
  }));
  return {
    project_instructions: projectRecords,
    global_candidate: globalCandidate,
    memory_candidate: memoryCandidate,
    memory_sources: memorySources,
    context_conflicts: contextConflicts,
    mapping_policy: 'project-rules-in-AGENTS; volatile-state-in-handoff; curated-memory-only',
  };
}

async function installManagedGlobalRules(packageRoot, options) {
  const candidate = path.join(packageRoot, 'context', 'AGENTS.global.proposed.md');
  if (!(await exists(candidate))) return { installed: false, reason: 'no-global-candidate' };
  const dshHome = path.resolve(String(options['dsh-home'] || process.env.DSH_HOME || path.join(homedir(), '.dsh')));
  const target = path.join(dshHome, 'AGENTS.md');
  const proposed = await assertTextHasNoSecrets(candidate, 'Global rules candidate');
  const begin = '<!-- handoff-codex-to-dsh:begin -->';
  const end = '<!-- handoff-codex-to-dsh:end -->';
  const managed = `${begin}\n${proposed.trim()}\n${end}`;
  await mkdir(dshHome, { recursive: true });
  const current = await exists(target) ? await readFile(target, 'utf8') : '';
  if (current.includes(begin) !== current.includes(end)) fail('Existing DSH AGENTS managed markers are incomplete', 'GLOBAL_RULES_CONFLICT');
  let next;
  if (current.includes(begin)) {
    const start = current.indexOf(begin);
    const finish = current.indexOf(end, start) + end.length;
    next = `${current.slice(0, start)}${managed}${current.slice(finish)}`;
  } else {
    next = `${current.trimEnd()}${current.trim() ? '\n\n' : ''}${managed}\n`;
  }
  if (next === current) return { installed: false, reason: 'already-current', target };
  let backup = null;
  if (await exists(target)) {
    backup = `${target}.bak-${new Date().toISOString().replace(/[:.]/g, '-')}`;
    await copyFile(target, backup);
  }
  await atomicWrite(target, next);
  return { installed: true, target, backup, candidate_sha256: sha256Buffer(Buffer.from(proposed)) };
}

function handoffMarkdown(state, manifestSeed) {
  const taskLines = (state.tasks || []).map((task) => `- [${task.status}] **${task.id}** — ${task.title || task.next_step || '(untitled)'}`);
  const decisionLines = (state.decisions || []).map((item) => `- ${typeof item === 'string' ? item : item.summary || JSON.stringify(item)}`);
  const deferralLines = (state.deferrals || []).map((item) => `- ${typeof item === 'string' ? item : item.reason || item.id || JSON.stringify(item)}`);
  return `# Project Handoff\n\n` +
    `## Objective\n\n${state.objective || '(not supplied)'}\n\n` +
    `## Project\n\n- Root at export: \`${manifestSeed.project_root}\`\n- Transport: \`${manifestSeed.transport}\`\n\n` +
    `## Tasks\n\n${taskLines.join('\n') || '- None recorded'}\n\n` +
    `## Decisions\n\n${decisionLines.join('\n') || '- None recorded'}\n\n` +
    `## Deferred\n\n${deferralLines.join('\n') || '- None recorded'}\n\n` +
    `## Resume contract\n\nValidate \`manifest.json\` and the current workspace. Preserve every DEFERRED item. ` +
    `When all gates pass, continue the first actionable task in the same turn and run its smallest relevant verification.\n`;
}

async function collectLockFiles(root) {
  const files = (await walk(root, { ignoreDirs: new Set() }))
    .filter((entry) => !['manifest.lock.json'].includes(entry.relative));
  const records = [];
  for (const entry of files) {
    const info = await lstat(entry.absolute);
    if (info.isFile()) {
      records.push({ path: safeRelative(entry.relative), type: 'file', bytes: info.size, sha256: await sha256File(entry.absolute) });
    } else if (info.isSymbolicLink()) {
      const target = await readlink(entry.absolute);
      records.push({
        path: safeRelative(entry.relative),
        type: 'symlink',
        target,
        bytes: Buffer.byteLength(target),
        sha256: sha256Buffer(Buffer.from(target)),
      });
    }
  }
  assertNoCaseCollisions(records.map((entry) => entry.path));
  return records.sort((a, b) => a.path.localeCompare(b.path));
}

async function writeLock(root, manifest) {
  const lock = {
    schema_version: 1,
    manifest_sha256: sha256Buffer(Buffer.from(canonicalJson(manifest))),
    files: (await collectLockFiles(root)).filter((entry) => entry.path !== 'manifest.json'),
  };
  lock.root_digest = sha256Buffer(Buffer.from(canonicalJson(lock.files)));
  await writeJson(path.join(root, 'manifest.lock.json'), lock);
  return lock;
}

function manifestRequiredKeys() {
  return [
    'schema_version', 'handoff_id', 'source_session_and_cutoff', 'project_and_components',
    'git_or_snapshot_state', 'tasks_and_dependencies', 'decisions_and_deferrals',
    'acceptance_and_verification', 'instructions_and_memory', 'skills_and_compatibility',
    'environment_requirements', 'exact_authorizations', 'transcript_and_raw_archive',
    'integrity', 'limitations',
  ];
}

function requireObject(value, label) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail(`${label} must be an object`, 'MANIFEST_INVALID');
  return value;
}

function requireSha256(value, label) {
  if (typeof value !== 'string' || !/^[a-f0-9]{64}$/.test(value)) fail(`${label} must be a lowercase SHA-256 digest`, 'MANIFEST_INVALID');
}

function validateFileEntries(entries, label) {
  if (!Array.isArray(entries)) fail(`${label} must be an array`, 'MANIFEST_INVALID');
  const paths = [];
  for (const entry of entries) {
    requireObject(entry, `${label} entry`);
    paths.push(safeRelative(entry.path));
    if (!['file', 'symlink', 'deleted'].includes(entry.type)) fail(`${label} has unsupported file type`, 'MANIFEST_INVALID', entry);
    if (entry.type === 'file') {
      if (!Number.isInteger(entry.bytes) || entry.bytes < 0) fail(`${label} file bytes are invalid`, 'MANIFEST_INVALID', entry);
      requireSha256(entry.sha256, `${label} file sha256`);
    }
    if (entry.type === 'symlink' && (typeof entry.target !== 'string' || !entry.target)) fail(`${label} symlink target is invalid`, 'MANIFEST_INVALID', entry);
  }
  assertNoCaseCollisions(paths);
}

function validateManifestShape(manifest) {
  requireObject(manifest, 'manifest');
  const requiredKeys = manifestRequiredKeys();
  for (const key of requiredKeys) {
    if (!(key in manifest)) fail(`Manifest is missing required key: ${key}`, 'MANIFEST_INVALID');
  }
  const unknownKeys = Object.keys(manifest).filter((key) => !requiredKeys.includes(key));
  if (unknownKeys.length) fail(`Manifest contains unknown top-level keys: ${unknownKeys.join(', ')}`, 'MANIFEST_INVALID');
  if (manifest.schema_version !== 1) fail(`Unsupported schema version: ${manifest.schema_version}`, 'MANIFEST_INVALID');
  if (typeof manifest.handoff_id !== 'string' || !manifest.handoff_id) fail('handoff_id is required', 'MANIFEST_INVALID');

  const source = requireObject(manifest.source_session_and_cutoff, 'source_session_and_cutoff');
  if (source.source_agent !== 'codex' || source.target_agent !== 'deepseek-harness' || !Array.isArray(source.sessions)) {
    fail('source_session_and_cutoff has invalid agent or sessions data', 'MANIFEST_INVALID');
  }
  for (const session of source.sessions) {
    requireObject(session, 'session cutoff');
    if (!session.id || !['primary', 'child', 'subagent'].includes(session.relation)) fail('Session cutoff identity is invalid', 'MANIFEST_INVALID', session);
    safeRelative(session.source_file);
    if (!Number.isInteger(session.cutoff_bytes) || session.cutoff_bytes < 0) fail('Session cutoff bytes are invalid', 'MANIFEST_INVALID', session);
    requireSha256(session.sha256, 'session cutoff sha256');
    if (typeof session.stable_during_read !== 'boolean') fail('Session stability flag is required', 'MANIFEST_INVALID', session);
  }

  const project = requireObject(manifest.project_and_components, 'project_and_components');
  if (!['same-machine', 'portable'].includes(project.transport)) fail('Unsupported transport', 'MANIFEST_INVALID');
  if (project.transport === 'portable' && project.source_root !== null) fail('Portable manifest must not disclose source_root', 'MANIFEST_INVALID');
  if (project.transport === 'same-machine' && (typeof project.source_root !== 'string' || !path.isAbsolute(project.source_root))) {
    fail('Same-machine manifest requires an absolute source_root', 'MANIFEST_INVALID');
  }
  requireSha256(project.source_root_sha256, 'source_root_sha256');
  if (!Array.isArray(project.components) || project.components.length === 0) fail('At least one component is required', 'MANIFEST_INVALID');
  for (const component of project.components) {
    requireObject(component, 'component');
    if (!component.id || !Array.isArray(component.kinds) || component.kinds.length === 0 || !Array.isArray(component.evidence)) {
      fail('Component fields are incomplete', 'MANIFEST_INVALID', component);
    }
    if (component.root !== '.') safeRelative(component.root);
    component.evidence.forEach((entry) => safeRelative(entry));
  }
  if (project.scan_findings !== undefined) {
    if (!Array.isArray(project.scan_findings)) fail('project_and_components.scan_findings must be an array', 'MANIFEST_INVALID');
    for (const finding of project.scan_findings) {
      requireObject(finding, 'project scan finding');
      if (finding.path !== '.') safeRelative(finding.path);
      if (typeof finding.operation !== 'string' || typeof finding.code !== 'string' || typeof finding.message !== 'string') {
        fail('Project scan finding is incomplete', 'MANIFEST_INVALID', finding);
      }
    }
  }

  const projectState = requireObject(manifest.git_or_snapshot_state, 'git_or_snapshot_state');
  if (!['git', 'none'].includes(projectState.vcs)) fail('Unsupported project state kind', 'MANIFEST_INVALID');
  validateFileEntries(projectState.file_index || [], 'file_index');
  if (projectState.file_index_count !== projectState.file_index.length) fail('file_index_count mismatch', 'MANIFEST_INVALID');
  if (projectState.overlay_index !== undefined) validateFileEntries(projectState.overlay_index, 'overlay_index');
  if (projectState.vcs === 'git') {
    if (typeof projectState.head !== 'string' || !projectState.head) fail('Git HEAD is required', 'MANIFEST_INVALID');
    requireSha256(projectState.status_sha256, 'Git status sha256');
  }

  const tasks = requireObject(manifest.tasks_and_dependencies, 'tasks_and_dependencies');
  if (!Array.isArray(tasks.tasks) || typeof tasks.ready_to_resume !== 'boolean') fail('Task state is invalid', 'MANIFEST_INVALID');
  validateState({
    ...defaultState(),
    objective: 'Validate exported manifest state.',
    tasks: tasks.tasks,
    exact_authorizations: manifest.exact_authorizations || [],
    verification: manifest.acceptance_and_verification.verification || [],
    environment_requirements: manifest.environment_requirements,
  });
  const computedNext = nextActionableTask(tasks.tasks);
  if ((computedNext?.id || null) !== (tasks.next_task_id || null)) fail('next_task_id does not match dependency-ready task order', 'MANIFEST_INVALID');

  const instructions = requireObject(manifest.instructions_and_memory, 'instructions_and_memory');
  for (const item of instructions.project_instructions || []) {
    safeRelative(item.path);
    safeRelative(item.packaged_path);
    requireSha256(item.sha256, 'project instruction sha256');
  }
  for (const candidate of [instructions.global_candidate, instructions.memory_candidate].filter(Boolean)) {
    safeRelative(candidate.packaged_path);
    requireSha256(candidate.sha256, 'instruction candidate sha256');
  }

  if (!Array.isArray(manifest.skills_and_compatibility)) fail('skills_and_compatibility must be an array', 'MANIFEST_INVALID');
  for (const skill of manifest.skills_and_compatibility) {
    if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(skill.name || '') || !['portable', 'adapted', 'blocked', 'not-required'].includes(skill.verdict)) {
      fail('Skill compatibility entry is invalid', 'MANIFEST_INVALID', skill);
    }
    if (skill.digest) requireSha256(skill.digest, `Skill ${skill.name} digest`);
  }

  const environment = requireObject(manifest.environment_requirements, 'environment_requirements');
  for (const key of ['commands', 'mcp_namespaces']) {
    if (!Array.isArray(environment[key])) fail(`environment_requirements.${key} must be an array`, 'MANIFEST_INVALID');
  }
  if (!Array.isArray(environment.environment_variables)) fail('environment_requirements.environment_variables must be an array', 'MANIFEST_INVALID');
  const environmentNames = new Set();
  for (const entry of environment.environment_variables) {
    const requirement = normalizeEnvironmentVariableRequirement(entry);
    if (environmentNames.has(requirement.name)) fail(`Environment variable is duplicated: ${requirement.name}`, 'MANIFEST_INVALID');
    environmentNames.add(requirement.name);
  }
  const transcript = requireObject(manifest.transcript_and_raw_archive, 'transcript_and_raw_archive');
  safeRelative(transcript.sanitized_path);
  if (transcript.raw_archive) {
    if (transcript.raw_archive.included_in_portable_bundle !== false || transcript.raw_archive.plaintext !== true || 'location' in transcript.raw_archive || 'acl' in transcript.raw_archive) {
      fail('Raw archive metadata violates the source-private boundary', 'MANIFEST_INVALID');
    }
    for (const item of transcript.raw_archive.files || []) {
      requireSha256(item.sha256, 'raw archive file sha256');
      if (!Number.isInteger(item.cutoff_bytes) || item.cutoff_bytes < 0) fail('Raw archive cutoff is invalid', 'MANIFEST_INVALID');
    }
  }
  if (manifest.integrity.algorithm !== 'sha256' || manifest.integrity.lock_path !== 'manifest.lock.json') {
    fail('Integrity declaration is invalid', 'MANIFEST_INVALID');
  }
  if (!Array.isArray(manifest.limitations)) fail('limitations must be an array', 'MANIFEST_INVALID');
}

function preflightReceiverSemantics(manifest) {
  const verification = (manifest.acceptance_and_verification.verification || []).map((item) => ({
    id: item.id,
    cwd: normalizeVerificationCwd(item.cwd),
    command: Array.isArray(item.command) ? item.command.map(String) : null,
    required_on_receiver: item.required_on_receiver !== false,
  }));
  const environmentVariables = (manifest.environment_requirements.environment_variables || [])
    .map(normalizeEnvironmentVariableRequirement);
  return {
    ok: true,
    verification,
    environment_variables: environmentVariables,
    project_scan_findings: manifest.project_and_components.scan_findings || [],
  };
}

async function verifyPackage(packageRoot) {
  const root = path.resolve(packageRoot);
  const manifestPath = path.join(root, 'manifest.json');
  const lockPath = path.join(root, 'manifest.lock.json');
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
  const lock = JSON.parse(await readFile(lockPath, 'utf8'));
  validateManifestShape(manifest);
  const receiverPreflight = preflightReceiverSemantics(manifest);
  const failures = [];
  if (lock.schema_version !== 1) failures.push({ path: 'manifest.lock.json', reason: 'unsupported lock schema version' });
  if (!Array.isArray(lock.files)) failures.push({ path: 'manifest.lock.json', reason: 'files must be an array' });
  const expectedManifest = sha256Buffer(Buffer.from(canonicalJson(manifest)));
  if (expectedManifest !== lock.manifest_sha256) failures.push({ path: 'manifest.json', reason: 'manifest hash mismatch' });
  const expectedRootDigest = sha256Buffer(Buffer.from(canonicalJson(lock.files || [])));
  if (expectedRootDigest !== lock.root_digest) failures.push({ path: 'manifest.lock.json', reason: 'root digest mismatch' });
  assertNoCaseCollisions((lock.files || []).map((entry) => entry.path));
  for (const entry of lock.files || []) {
    try {
      const target = resolveInside(root, entry.path);
      await assertNoSymlinkParents(root, entry.path);
      const info = await lstat(target);
      if (entry.type === 'symlink') {
        if (!info.isSymbolicLink()) failures.push({ path: entry.path, reason: 'not a symbolic link' });
        else {
          const linkTarget = await readlink(target);
          if (linkTarget !== entry.target || sha256Buffer(Buffer.from(linkTarget)) !== entry.sha256) {
            failures.push({ path: entry.path, reason: 'symlink target mismatch' });
          }
        }
      } else if (!info.isFile()) failures.push({ path: entry.path, reason: 'not a regular file' });
      else if (info.size !== entry.bytes) failures.push({ path: entry.path, reason: 'size mismatch' });
      else if (await sha256File(target) !== entry.sha256) failures.push({ path: entry.path, reason: 'sha256 mismatch' });
    } catch (error) {
      failures.push({ path: entry.path, reason: error.message });
    }
  }
  const actualFiles = (await collectLockFiles(root))
    .filter((entry) => entry.path !== 'manifest.json' && !entry.path.startsWith('receipts/'));
  const expectedFiles = (lock.files || []).filter((entry) => !entry.path.startsWith('receipts/'));
  if (canonicalJson(actualFiles) !== canonicalJson(expectedFiles)) {
    failures.push({ path: '.', reason: 'actual payload file set differs from manifest.lock.json' });
  }
  const report = {
    ok: failures.length === 0,
    gate: 'G1_MANIFEST_INTEGRITY',
    package_root: root,
    handoff_id: manifest.handoff_id,
    checked_files: (lock.files || []).length + 1,
    failures,
    receiver_preflight: receiverPreflight,
    manifest,
  };
  return report;
}

async function addLocalExclude(projectRoot, entries) {
  const gitRoot = await findGitRoot(projectRoot);
  if (!gitRoot) return;
  const gitDirResult = await git(['rev-parse', '--git-dir'], gitRoot);
  const gitDirRaw = gitDirResult.stdout.toString('utf8').trim();
  const gitDir = path.isAbsolute(gitDirRaw) ? gitDirRaw : path.join(gitRoot, gitDirRaw);
  const exclude = path.join(gitDir, 'info', 'exclude');
  await mkdir(path.dirname(exclude), { recursive: true });
  const current = await exists(exclude) ? await readFile(exclude, 'utf8') : '';
  const additions = entries.filter((entry) => !current.split(/\r?\n/).includes(entry));
  if (additions.length) await appendFile(exclude, `${current && !current.endsWith('\n') ? '\n' : ''}${additions.join('\n')}\n`);
}

async function commandInspect(options) {
  const project = path.resolve(String(options.project || process.cwd()));
  const projectRoot = await findGitRoot(project) || project;
  const scanFindings = [];
  const [components, sessions] = await Promise.all([
    detectComponents(projectRoot, { findings: scanFindings }),
    findSessionCandidates(projectRoot, options),
  ]);
  let selection;
  if (options.session) {
    const resolved = await resolveSession(projectRoot, String(options.session), options);
    selection = { status: 'explicit', session: resolved.primary };
  } else {
    selection = sessions.filter((candidate) => candidate.score === 100).length === 1
      ? { status: 'unique-exact-cwd', session: sessions.find((candidate) => candidate.score === 100) }
      : { status: 'explicit-session-required' };
  }
  return {
    command: 'inspect',
    ok: true,
    project: projectRoot,
    git: Boolean(await findGitRoot(projectRoot)),
    components,
    scan_findings: scanFindings,
    session_candidates: sessions,
    session_summary: {
      count: sessions.length,
      exact_cwd_count: sessions.filter((candidate) => candidate.score === 100).length,
      total_bytes: sessions.reduce((sum, candidate) => sum + candidate.bytes, 0),
      exact_cwd_bytes: sessions.filter((candidate) => candidate.score === 100).reduce((sum, candidate) => sum + candidate.bytes, 0),
    },
    selection,
  };
}

async function commandExport(options) {
  const projectInput = path.resolve(String(options.project || process.cwd()));
  const gitRoot = await findGitRoot(projectInput);
  const projectRoot = gitRoot || projectInput;
  const mode = String(options.mode || 'same-machine');
  if (!['same-machine', 'portable'].includes(mode)) fail(`Unsupported export mode: ${mode}`, 'ARGUMENT_INVALID');
  const state = validateState(await loadState(options));
  assertStructuredStateNoSecrets(state);
  const scanFindings = [];
  const components = await detectComponents(projectRoot, { findings: scanFindings });
  if (scanFindings.length && !options['allow-unreadable']) {
    fail(
      'Project scan found unreadable paths. Fix their permissions or rerun with --allow-unreadable to create a blocked diagnostic handoff.',
      'PROJECT_SCAN_INCOMPLETE',
      scanFindings,
    );
  }
  const handoffId = String(options['handoff-id'] || `${new Date().toISOString().replace(/[:.]/g, '-')}-${randomUUID().slice(0, 8)}`);
  let packageRoot;
  if (mode === 'same-machine') packageRoot = path.resolve(String(options.out || path.join(projectRoot, '.agent-handoff')));
  else packageRoot = path.resolve(String(options.out || path.join(privateDataHome(options), '..', 'bundles', `${handoffId}.codex-dsh-handoff`)));
  if (mode === 'portable') {
    const projectComparable = normalizeComparablePath(projectRoot);
    const packageComparable = normalizeComparablePath(packageRoot);
    if (packageComparable === projectComparable || packageComparable.startsWith(`${projectComparable}/`)) {
      fail('Portable output must be outside the project root', 'OUTPUT_INSIDE_PROJECT');
    }
  }
  if (!(await isEmptyDirectory(packageRoot))) fail(`Output directory is not empty: ${packageRoot}`, 'OUTPUT_EXISTS');
  let receiverSkill = { installed: false, reused: false, path: null, reason: 'portable-package-installs-on-restore' };
  if (mode === 'same-machine') {
    const receiverTarget = path.join(projectRoot, '.agents', 'skills', 'handoff-codex-to-dsh');
    receiverSkill = await installSkillCopy(SKILL_ROOT, receiverTarget, true);
    if (gitRoot) await addLocalExclude(projectRoot, ['/.agent-handoff/', '/.agents/skills/handoff-codex-to-dsh/']);
  }
  await mkdir(packageRoot, { recursive: true });
  if (mode === 'portable') await mkdir(path.join(packageRoot, 'skills'), { recursive: true });

  let sessionInfo = { primary: null, snapshots: [], transcript: { markdown: '# Sanitized Codex Transcript\n\nNo session was supplied.\n', message_count: 0, findings: [] }, raw: null };
  if (!options['no-session']) {
    const resolved = await resolveSession(projectRoot, options.session ? String(options.session) : null, options);
    const snapshots = await relatedSessionSnapshots(resolved.primary, resolved.candidates);
    sessionInfo = { ...sessionInfo, primary: resolved.primary, snapshots };
  }

  let projectState;
  if (mode === 'portable') {
    projectState = gitRoot
      ? await captureGitProject(projectRoot, packageRoot, state)
      : await captureNonGitProject(projectRoot, packageRoot, state, {
        findings: scanFindings,
        tolerateReadErrors: Boolean(options['allow-unreadable']),
      });
  } else if (gitRoot) {
    const captured = await gitState(projectRoot);
    const tracked = splitNul((await git(['ls-files', '-z'], projectRoot)).stdout);
    const fileIndex = await indexProjectFiles(projectRoot, [...new Set([...tracked, ...captured.untracked_paths])]);
    const { staged_patch: _stagedPatch, working_patch: _workingPatch, ...manifestGitState } = captured;
    projectState = { vcs: 'git', ...manifestGitState, file_index: fileIndex, file_index_count: fileIndex.length, portable_ready: null, portable_blockers: [] };
  } else {
    const fileIndex = await indexProjectFiles(projectRoot, null, {
      findings: scanFindings,
      tolerateReadErrors: Boolean(options['allow-unreadable']),
    });
    projectState = { vcs: 'none', file_index: fileIndex, file_index_count: fileIndex.length, portable_ready: null, portable_blockers: [] };
  }

  const uniqueScanFindings = [...new Map(scanFindings.map((finding) => [canonicalJson(finding), finding])).values()];
  scanFindings.splice(0, scanFindings.length, ...uniqueScanFindings);

  const skills = await auditSkills(projectRoot, state, packageRoot, mode === 'portable');
  if (mode === 'portable') {
    await writeJson(path.join(packageRoot, 'skills', 'index.json'), skills.map((skill) => ({
      name: skill.name,
      required: skill.required,
      verdict: skill.verdict,
      digest: skill.digest || null,
      receiver_skill: Boolean(skill.receiver_skill),
    })));
  }
  const instructionContext = await collectInstructionContext(projectRoot, state, packageRoot);
  if (sessionInfo.snapshots.length) {
    const raw = await archiveRawSessions(handoffId, sessionInfo.snapshots, options);
    const primaryArchive = raw.files.find((item) => item.relation === 'primary');
    const transcript = await sanitizedTranscript({ file: primaryArchive.archive_path, cutoff_bytes: primaryArchive.cutoff_bytes });
    sessionInfo = { ...sessionInfo, transcript, raw };
  }
  const next = nextActionableTask(state.tasks || []);
  const sourceCutoffs = sessionInfo.snapshots.map((item) => ({
    id: item.id,
    relation: item.relation,
    source_file: path.basename(item.snapshot.file),
    cutoff_bytes: item.snapshot.cutoff_bytes,
    sha256: item.snapshot.sha256,
    stable_during_read: item.snapshot.stable_during_read,
  }));
  const requiredSkillBlockers = skills.filter((skill) => skill.required && !['portable', 'adapted'].includes(skill.verdict));
  const unstableSnapshots = sessionInfo.snapshots.filter((item) => !item.snapshot.stable_during_read);
  const blockingLimitations = [
    ...(projectState.portable_blockers || []),
    ...requiredSkillBlockers.map((skill) => `Required skill ${skill.name} is ${skill.verdict}.`),
    ...(instructionContext.context_conflicts || []).map((conflict) => `Instruction mapping conflict: ${conflict.source} -> ${conflict.receiver}.`),
    ...unstableSnapshots.map((snapshot) => `Session ${snapshot.id} changed while its cutoff was captured.`),
    ...scanFindings.map((finding) => `Project path ${finding.path} was unreadable during ${finding.operation}: ${finding.code}.`),
    ...(options['no-session'] ? ['No Codex source session was archived.'] : []),
  ];
  const limitations = [
    ...(state.limitations || []),
    ...blockingLimitations,
    'Model hidden state, live processes, credentials, approvals, and native session identity are not transferred.',
    'Opaque attachments and sidecars are not transferred unless explicitly represented in structured state.',
  ];
  const ready = Boolean(next) && blockingLimitations.length === 0 && !options['no-session'] && (mode !== 'portable' || projectState.portable_ready !== false);
  const rawPublic = sessionInfo.raw ? {
    archive_id: handoffId,
    plaintext: true,
    available_on_source: true,
    included_in_portable_bundle: false,
    acl_hardened: sessionInfo.raw.acl.ok,
    files: sessionInfo.raw.files.map(({ id, relation, bytes, sha256, cutoff_bytes, stable_during_read }) => ({
      id, relation, bytes, sha256, cutoff_bytes, stable_during_read,
    })),
  } : null;
  const manifest = {
    schema_version: 1,
    handoff_id: handoffId,
    source_session_and_cutoff: {
      source_agent: 'codex',
      target_agent: 'deepseek-harness',
      primary_session: sourceCutoffs.find((item) => item.relation === 'primary')?.id || null,
      sessions: sourceCutoffs,
      coverage: options['no-session'] ? 'none' : 'locally-available-through-cutoff',
    },
    project_and_components: {
      source_root: mode === 'same-machine' ? projectRoot : null,
      source_root_name: path.basename(projectRoot),
      source_root_sha256: sha256Buffer(Buffer.from(normalizeComparablePath(projectRoot))),
      transport: mode,
      components,
      scan_findings: scanFindings,
      operating_system: platform(),
      node_version: process.version,
      created_at: new Date().toISOString(),
    },
    git_or_snapshot_state: projectState,
    tasks_and_dependencies: {
      in_scope: state.in_scope || [],
      out_of_scope: state.out_of_scope || [],
      tasks: state.tasks || [],
      next_task_id: next?.id || null,
      ready_to_resume: ready,
    },
    decisions_and_deferrals: { decisions: state.decisions || [], deferrals: state.deferrals || [] },
    acceptance_and_verification: { acceptance: state.acceptance || [], verification: state.verification || [] },
    instructions_and_memory: instructionContext,
    skills_and_compatibility: skills,
    environment_requirements: state.environment_requirements || {},
    exact_authorizations: state.exact_authorizations || [],
    transcript_and_raw_archive: {
      sanitized_path: 'transcript.sanitized.md',
      sanitized_message_count: sessionInfo.transcript.message_count,
      redaction_findings: sessionInfo.transcript.findings,
      raw_archive: rawPublic,
    },
    integrity: { algorithm: 'sha256', lock_path: 'manifest.lock.json' },
    limitations,
  };

  await atomicWrite(path.join(packageRoot, 'HANDOFF.md'), handoffMarkdown(state, {
    project_root: mode === 'same-machine' ? projectRoot : path.basename(projectRoot),
    transport: mode,
  }));
  await atomicWrite(path.join(packageRoot, 'transcript.sanitized.md'), sessionInfo.transcript.markdown);
  await writeJson(path.join(packageRoot, 'tasks.json'), state.tasks || []);
  await writeJson(path.join(packageRoot, 'decisions.json'), state.decisions || []);
  await writeJson(path.join(packageRoot, 'deferrals.json'), state.deferrals || []);
  await writeJson(path.join(packageRoot, 'acceptance.json'), state.acceptance || []);
  await writeJson(path.join(packageRoot, 'verification.json'), state.verification || []);
  await writeJson(path.join(packageRoot, 'skills-lock.json'), skills);
  await writeJson(path.join(packageRoot, 'inclusion-report.json'), {
    project_file_count: projectState.file_index_count,
    ignored_count: projectState.ignored_count || 0,
    ignored_sample: projectState.ignored_sample || [],
    excluded_paths: projectState.excluded_paths || projectState.excluded_sensitive_paths || [],
    security_findings: projectState.security_findings || [],
    conventionally_excluded_directories: projectState.conventionally_excluded_directories || [],
    scan_findings: scanFindings,
  });
  await mkdir(path.join(packageRoot, 'receiver'), { recursive: true });
  await atomicWrite(path.join(packageRoot, 'receiver', 'FIRST_PROMPT.md'), '继续这个项目。\n');
  await writeJson(path.join(packageRoot, 'manifest.json'), manifest);
  const lock = await writeLock(packageRoot, manifest);
  const globalRules = options['install-global-rules'] && mode === 'same-machine'
    ? await installManagedGlobalRules(packageRoot, options)
    : { installed: false, reason: options['install-global-rules'] ? 'portable-export-defers-global-install-to-receiver' : 'not-requested' };

  const packageVerification = await verifyPackage(packageRoot);
  if (!packageVerification.ok) {
    fail('Exported package failed its post-write verification', 'EXPORT_VERIFY_FAILED', packageVerification.failures);
  }

  if (mode === 'same-machine') await addLocalExclude(projectRoot, ['/.agent-handoff/', '/.agents/skills/handoff-codex-to-dsh/']);
  return {
    command: 'export',
    ok: true,
    handoff_id: handoffId,
    mode,
    package_root: packageRoot,
    raw_archive: sessionInfo.raw?.location || null,
    ready_to_resume: ready,
    next_task_id: next?.id || null,
    limitations,
    lock_root_digest: lock.root_digest,
    receiver_preflight: packageVerification.receiver_preflight,
    global_rules: globalRules,
    receiver_skill: receiverSkill,
  };
}

async function applyOverlay(sourceRoot, destinationRoot, index) {
  assertNoCaseCollisions(index.map((entry) => entry.path));
  for (const entry of index) {
    const destination = resolveInside(destinationRoot, entry.path);
    await assertNoSymlinkParents(destinationRoot, entry.path);
    if (entry.type === 'deleted') {
      await rm(destination, { recursive: true, force: true });
      continue;
    }
    const source = resolveInside(sourceRoot, entry.path);
    await mkdir(path.dirname(destination), { recursive: true });
    await rm(destination, { recursive: true, force: true });
    if (entry.type === 'symlink') await symlink(entry.target, destination);
    else await copyFile(source, destination);
  }
}

async function restoreGit(packageRoot, destination, manifest) {
  const projectDir = path.join(packageRoot, 'project');
  const state = manifest.git_or_snapshot_state;
  await mkdir(destination, { recursive: true });
  await run('git', ['init', destination]);
  await git(['config', 'core.autocrlf', 'false'], destination);
  if (state.core_filemode !== null) await git(['config', 'core.filemode', state.core_filemode || 'false'], destination);
  await git(['bundle', 'verify', path.join(projectDir, 'repo.bundle')], destination);
  await git(['fetch', path.join(projectDir, 'repo.bundle'), 'HEAD'], destination);
  await git(['checkout', '--detach', 'FETCH_HEAD'], destination);
  if (state.branch) await git(['switch', '-c', state.branch], destination);
  if (state.core_autocrlf !== null) await git(['config', 'core.autocrlf', state.core_autocrlf || 'false'], destination);
  const stagedPatch = await readFile(path.join(projectDir, 'staged.patch'));
  if (stagedPatch.length) await git(['apply', '--index', '--binary', path.join(projectDir, 'staged.patch')], destination);
  const workingPatch = await readFile(path.join(projectDir, 'working.patch'));
  if (workingPatch.length) await git(['apply', '--binary', path.join(projectDir, 'working.patch')], destination);
  const overlayIndex = JSON.parse(await readFile(path.join(projectDir, 'overlay-index.json'), 'utf8'));
  await applyOverlay(path.join(projectDir, 'workspace-overlay'), destination, overlayIndex);
  for (let index = 0; index < (state.byte_exact_overlay_paths || []).length; index += 100) {
    await git(['add', '--', ...state.byte_exact_overlay_paths.slice(index, index + 100)], destination);
  }
  await git(['diff', '--quiet', '--no-ext-diff'], destination, { allowFailure: true });
  await git(['update-index', '--refresh'], destination, { allowFailure: true });
  return compareProjectState(destination, manifest);
}

async function restoreSnapshot(packageRoot, destination, manifest) {
  await mkdir(destination, { recursive: true });
  const index = JSON.parse(await readFile(path.join(packageRoot, 'project', 'files-index.json'), 'utf8'));
  await applyOverlay(path.join(packageRoot, 'project', 'workspace-snapshot'), destination, index);
  return compareProjectState(destination, manifest);
}

async function copyActiveHandoff(packageRoot, handoffDir) {
  const entries = await readdir(packageRoot, { withFileTypes: true });
  const excluded = new Set(['project', 'receiver-skill', 'skills', 'manifest.lock.json', 'receipts']);
  for (const entry of entries) {
    if (excluded.has(entry.name)) continue;
    const source = path.join(packageRoot, entry.name);
    const target = path.join(handoffDir, entry.name);
    if (entry.isDirectory()) await cp(source, target, { recursive: true, force: false, errorOnExist: true });
    else if (entry.isFile()) await copyFile(source, target);
  }
}

async function commandRestore(options) {
  const packageRoot = path.resolve(String(options.bundle || options.handoff || ''));
  if (!packageRoot || !(await exists(packageRoot))) fail('Pass an existing --bundle directory', 'ARGUMENT_INVALID');
  const destination = path.resolve(String(options.dest || ''));
  if (!options.dest) fail('Pass --dest for a new restore directory', 'ARGUMENT_INVALID');
  const verification = await verifyPackage(packageRoot);
  if (!verification.ok) fail('Bundle integrity verification failed', 'INTEGRITY_FAILED', verification.failures);
  const manifest = verification.manifest;
  if (manifest.project_and_components.transport !== 'portable') fail('Only portable handoffs can be restored', 'RESTORE_UNSUPPORTED');
  if (!(await isEmptyDirectory(destination))) fail(`Restore destination must be new or empty: ${destination}`, 'DESTINATION_NOT_EMPTY');
  const plan = {
    command: 'restore',
    apply: Boolean(options.apply),
    bundle: packageRoot,
    destination,
    vcs: manifest.git_or_snapshot_state.vcs,
    files: manifest.git_or_snapshot_state.file_index_count,
    portable_ready: manifest.git_or_snapshot_state.portable_ready,
    blockers: manifest.git_or_snapshot_state.portable_blockers || [],
  };
  if (!options.apply) return { ...plan, ok: true, dry_run: true };
  if (!manifest.git_or_snapshot_state.portable_ready) fail('Portable bundle has unresolved blockers', 'PORTABLE_BLOCKED', plan.blockers);
  let parity;
  let globalRules = { installed: false, reason: 'not-requested' };
  try {
    parity = manifest.git_or_snapshot_state.vcs === 'git'
      ? await restoreGit(packageRoot, destination, manifest)
      : await restoreSnapshot(packageRoot, destination, manifest);
    if (!parity.ok) fail('Restored project does not match the recorded source state', 'RESTORE_PARITY_FAILED', parity.gates);
    const handoffDir = path.join(destination, '.agent-handoff');
    await mkdir(handoffDir, { recursive: true });
    await copyActiveHandoff(packageRoot, handoffDir);
    await copyFile(path.join(packageRoot, 'manifest.lock.json'), path.join(handoffDir, 'source-manifest.lock.json'));
    const targetSkill = path.join(destination, '.agents', 'skills', 'handoff-codex-to-dsh');
    await installSkillCopy(path.join(packageRoot, 'receiver-skill', 'handoff-codex-to-dsh'), targetSkill, true);
    if (await exists(path.join(packageRoot, 'skills'))) {
      for (const skill of await readdir(path.join(packageRoot, 'skills'), { withFileTypes: true })) {
        if (!skill.isDirectory()) continue;
        await installSkillCopy(path.join(packageRoot, 'skills', skill.name), path.join(destination, '.agents', 'skills', skill.name));
      }
    }
    await writeJson(path.join(handoffDir, 'restore-receipt.json'), {
      handoff_id: manifest.handoff_id,
      restored_at: new Date().toISOString(),
      source_bundle: packageRoot,
      destination,
      parity,
    });
    await writeLock(handoffDir, manifest);
    if (manifest.git_or_snapshot_state.vcs === 'git') {
      await addLocalExclude(destination, ['/.agent-handoff/', '/.agents/skills/handoff-codex-to-dsh/']);
    }
    if (options['install-global-rules']) globalRules = await installManagedGlobalRules(packageRoot, options);
  } catch (error) {
    if (await exists(destination)) {
      const failureDir = path.join(destination, '.agent-handoff');
      await mkdir(failureDir, { recursive: true });
      await writeJson(path.join(failureDir, 'restore-failed.json'), {
        failed_at: new Date().toISOString(),
        handoff_id: manifest.handoff_id,
        error: error.message,
        code: error.code || 'UNEXPECTED',
      });
    }
    throw error;
  }
  return { ...plan, ok: parity.ok, dry_run: false, parity, global_rules: globalRules };
}

async function compareFileIndex(projectRoot, expected) {
  const failures = [];
  for (const entry of expected || []) {
    const target = resolveInside(projectRoot, entry.path);
    const present = await exists(target);
    if (entry.type === 'deleted') {
      if (present) failures.push({ path: entry.path, reason: 'expected deleted' });
      continue;
    }
    if (!present) {
      failures.push({ path: entry.path, reason: 'missing' });
      continue;
    }
    const info = await lstat(target);
    if (entry.type === 'symlink') {
      if (!info.isSymbolicLink() || await readlink(target) !== entry.target) failures.push({ path: entry.path, reason: 'symlink mismatch' });
    } else if (!info.isFile()) failures.push({ path: entry.path, reason: 'not a file' });
    else if (info.size !== entry.bytes || await sha256File(target) !== entry.sha256) failures.push({ path: entry.path, reason: 'content mismatch' });
    else if (entry.mode !== undefined && (info.mode & 0o777) !== entry.mode) failures.push({ path: entry.path, reason: 'mode mismatch' });
  }
  return failures;
}

async function compareProjectState(projectRoot, manifest) {
  const state = manifest.git_or_snapshot_state;
  let head = { ok: true, expected: null, actual: null };
  let status = { ok: true, expected: null, actual: null };
  if (state.vcs === 'git') {
    const currentHead = (await git(['rev-parse', 'HEAD'], projectRoot)).stdout.toString('utf8').trim();
    head = { ok: currentHead === state.head, expected: state.head, actual: currentHead };
    const currentStatus = (await git(['status', '--porcelain=v2', '-z', '--untracked-files=all'], projectRoot)).stdout;
    status = { ok: sha256Buffer(currentStatus) === state.status_sha256, expected: state.status_sha256, actual: sha256Buffer(currentStatus) };
  }
  const expectedIndex = state.vcs === 'git'
    ? (state.file_index || (await exists(path.join(projectRoot, '.agent-handoff', 'files-index.json')) ? JSON.parse(await readFile(path.join(projectRoot, '.agent-handoff', 'files-index.json'), 'utf8')) : []))
    : state.file_index || [];
  const fileFailures = await compareFileIndex(projectRoot, expectedIndex);
  const extraFiles = [];
  if (state.vcs === 'none') {
    const expectedPaths = new Set(expectedIndex.filter((entry) => entry.type !== 'deleted').map((entry) => entry.path));
    const actualIndex = await indexProjectFiles(projectRoot);
    for (const entry of actualIndex) {
      if (entry.path.startsWith('.agents/skills/handoff-codex-to-dsh/') && !expectedPaths.has(entry.path)) continue;
      if (!expectedPaths.has(entry.path)) extraFiles.push(entry.path);
    }
  }
  const gates = [
    { id: 'G3_PROJECT_RESTORE', ok: head.ok, ...head },
    { id: 'G4_WORKTREE_PARITY', ok: status.ok && fileFailures.length === 0 && extraFiles.length === 0, status, file_failures: fileFailures, extra_files: extraFiles },
  ];
  return { ok: gates.every((gate) => gate.ok), gates, head, status, file_failures: fileFailures, extra_files: extraFiles };
}

async function loadHandoffForProject(projectRoot, options) {
  const handoffDir = path.resolve(String(options.handoff || path.join(projectRoot, '.agent-handoff')));
  const manifest = JSON.parse(await readFile(path.join(handoffDir, 'manifest.json'), 'utf8'));
  validateManifestShape(manifest);
  return { handoffDir, manifest };
}

async function runVerificationCommands(projectRoot, verificationItems) {
  const receipts = [];
  for (const item of verificationItems || []) {
    if (!item.safe_auto || !Array.isArray(item.command) || item.command.length === 0) {
      receipts.push({ id: item.id || null, status: 'agent-or-user-check-required', reason: 'safe_auto command array not provided' });
      continue;
    }
    if (item.network || item.external_write) {
      receipts.push({ id: item.id || null, status: 'permission-required', reason: 'network or external write' });
      continue;
    }
    const [executable, ...args] = item.command.map(String);
    const cwd = resolveVerificationCwd(projectRoot, item.cwd);
    const started = Date.now();
    const result = await run(executable, args, { cwd, allowFailure: true });
    receipts.push({
      id: item.id || null,
      status: result.code === (item.expected_exit ?? 0) ? 'passed' : 'failed',
      exit_code: result.code,
      duration_ms: Date.now() - started,
      stdout_tail: result.stdout.toString('utf8').slice(-4000),
      stderr_tail: result.stderr.toString('utf8').slice(-4000),
    });
  }
  return receipts;
}

async function executableOnPath(name) {
  const value = String(name);
  if (!value) return null;
  const direct = path.isAbsolute(value) || value.includes('/') || value.includes('\\') ? path.resolve(value) : null;
  const directories = direct
    ? ['']
    : [...new Set(Object.entries(process.env)
      .filter(([key]) => key.toLowerCase() === 'path')
      .flatMap(([, entry]) => String(entry || '').split(path.delimiter))
      .map((entry) => entry.replace(/^"|"$/g, ''))
      .filter(Boolean))];
  const extensions = process.platform === 'win32' && path.extname(value) === ''
    ? [...new Set(String(process.env.PATHEXT || '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean).map((entry) => entry.toLowerCase()))]
    : [''];
  for (const directory of directories) {
    for (const extension of extensions) {
      const candidate = direct ? `${direct}${extension}` : path.resolve(directory, `${value}${extension}`);
      try {
        const info = await stat(candidate);
        if (info.isFile() && (process.platform === 'win32' || (info.mode & 0o111) !== 0)) return candidate;
      } catch {
        // Continue through the deterministic PATH candidate list.
      }
    }
  }
  return null;
}

async function commandExists(name) {
  return Boolean(await executableOnPath(name));
}

async function detectDeepSeekHarnessVersion() {
  const candidates = process.platform === 'win32' ? ['dsh.cmd', 'dsh.exe', 'dsh'] : ['dsh'];
  for (const executable of candidates) {
    const located = await executableOnPath(executable);
    if (!located) continue;
    const result = await run(located, ['--version'], { allowFailure: true });
    const output = `${result.stdout.toString('utf8')}\n${result.stderr.toString('utf8')}`.trim();
    const version = output.match(/\b\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?\b/)?.[0] || null;
    if (result.code === 0 && version) return { version, source: executable, output };
  }
  return { version: null, source: null, output: null };
}

function receiverGate(id, ok, level, evidence, details = {}) {
  return {
    id,
    required: true,
    status: ok ? 'PASS' : 'FAIL',
    ok,
    level,
    evidence: Array.isArray(evidence) && evidence.length ? evidence : [ok ? 'check-passed' : 'check-failed'],
    ...details,
  };
}

async function reconcileTaskEvidence(projectRoot, manifest) {
  const failures = [];
  for (const task of manifest.tasks_and_dependencies.tasks || []) {
    if (!['DONE', 'PARTIALLY_DONE'].includes(task.status)) continue;
    const strongEvidence = (task.evidence || []).filter((item) => ['file', 'git', 'command', 'user'].includes(item.kind));
    if (task.status === 'DONE' && strongEvidence.length === 0) {
      failures.push({ task: task.id, reason: 'DONE is supported only by narrative evidence' });
    }
    for (const evidence of (task.evidence || []).filter((item) => item.kind === 'file')) {
      const reference = String(evidence.path || evidence.ref).replace(/#L\d+(?:-L?\d+)?$/, '').replace(/:\d+(?:-\d+)?$/, '');
      try {
        const relative = safeRelative(normalizeSlashes(reference));
        if (!(await exists(resolveInside(projectRoot, relative)))) failures.push({ task: task.id, ref: evidence.ref, reason: 'evidence file missing' });
      } catch (error) {
        failures.push({ task: task.id, ref: evidence.ref, reason: error.message });
      }
    }
  }
  return failures;
}

async function commandResumeCheck(options) {
  const projectInput = path.resolve(String(options.project || process.cwd()));
  const projectRoot = await findGitRoot(projectInput) || projectInput;
  const { handoffDir, manifest } = await loadHandoffForProject(projectRoot, options);
  const gates = [];
  let integrity = { ok: false, failures: [{ path: 'manifest.lock.json', reason: 'missing integrity lock' }] };
  if (await exists(path.join(handoffDir, 'manifest.lock.json'))) {
    integrity = await verifyPackage(handoffDir);
  }
  gates.push(receiverGate(
    'G1_MANIFEST_INTEGRITY',
    integrity.ok,
    'static',
    integrity.ok ? [`verified ${integrity.checked_files} locked files`] : integrity.failures.map((item) => `${item.path}: ${item.reason}`),
    { failures: integrity.failures },
  ));
  gates.push(receiverGate(
    'G2_PATH_SAFETY',
    true,
    'static',
    ['manifest paths and locked payload paths passed containment validation'],
  ));

  let parity;
  try {
    parity = await compareProjectState(projectRoot, manifest);
  } catch (error) {
    parity = { ok: false, head: { ok: false }, status: { ok: false }, file_failures: [{ reason: error.message }], extra_files: [] };
  }
  gates.push(receiverGate(
    'G3_PROJECT_RESTORE',
    Boolean(parity.head?.ok),
    'static',
    parity.head?.ok ? ['selected project identity and HEAD match'] : ['selected project or HEAD differs from the handoff'],
    { expected: parity.head?.expected ?? null, actual: parity.head?.actual ?? null },
  ));
  const parityOk = Boolean(parity.status?.ok) && (parity.file_failures || []).length === 0 && (parity.extra_files || []).length === 0;
  gates.push(receiverGate(
    'G4_WORKTREE_PARITY',
    parityOk,
    'static',
    parityOk ? ['worktree status, file bytes, links, deletions, and modes match'] : ['worktree parity differs'],
    { status: parity.status, file_failures: parity.file_failures || [], extra_files: parity.extra_files || [] },
  ));

  const receiverScanFindings = [];
  const actualComponents = await detectComponents(projectRoot, { findings: receiverScanFindings });
  const expectedComponents = manifest.project_and_components.components || [];
  const contextFailures = [];
  for (const item of manifest.instructions_and_memory.project_instructions || []) {
    const target = resolveInside(projectRoot, item.path);
    if (!(await exists(target))) contextFailures.push({ path: item.path, reason: 'missing' });
    else if (await sha256File(target) !== item.sha256) contextFailures.push({ path: item.path, reason: 'hash mismatch' });
  }
  if (manifest.instructions_and_memory.global_candidate) {
    const candidate = resolveInside(handoffDir, manifest.instructions_and_memory.global_candidate.packaged_path);
    if (!(await exists(candidate))) contextFailures.push({ path: manifest.instructions_and_memory.global_candidate.packaged_path, reason: 'global candidate missing' });
    else if (await sha256File(candidate) !== manifest.instructions_and_memory.global_candidate.sha256) contextFailures.push({ path: manifest.instructions_and_memory.global_candidate.packaged_path, reason: 'global candidate hash mismatch' });
  }
  if (manifest.instructions_and_memory.memory_candidate) {
    const candidate = resolveInside(handoffDir, manifest.instructions_and_memory.memory_candidate.packaged_path);
    if (!(await exists(candidate))) contextFailures.push({ path: manifest.instructions_and_memory.memory_candidate.packaged_path, reason: 'memory candidate missing' });
    else if (await sha256File(candidate) !== manifest.instructions_and_memory.memory_candidate.sha256) contextFailures.push({ path: manifest.instructions_and_memory.memory_candidate.packaged_path, reason: 'memory candidate hash mismatch' });
  }
  contextFailures.push(...(manifest.instructions_and_memory.context_conflicts || []));
  gates.push(receiverGate(
    'G5_CONTEXT_MAPPING',
    contextFailures.length === 0,
    'static',
    contextFailures.length ? contextFailures.map((item) => `${item.path || item.source}: ${item.reason}`) : ['project rules and curated memory mappings match'],
    { failures: contextFailures },
  ));

  const requiredSkills = (manifest.skills_and_compatibility || []).filter((skill) => skill.required);
  const skillGates = [];
  for (const skill of requiredSkills) {
    const located = await locateSkill(skill.name, projectRoot, true);
    let actualDigest = null;
    if (located) actualDigest = await directoryDigest(located, Boolean(skill.receiver_skill));
    skillGates.push({
      name: skill.name,
      ok: Boolean(located) && ['portable', 'adapted'].includes(skill.verdict) && actualDigest === skill.digest,
      path: located,
      expected_verdict: skill.verdict,
      expected_digest: skill.digest,
      actual_digest: actualDigest,
    });
  }
  gates.push(receiverGate(
    'G6_REQUIRED_SKILLS_COMPATIBLE',
    skillGates.every((gate) => gate.ok),
    'static',
    skillGates.length ? skillGates.map((gate) => `${gate.name}: ${gate.ok ? 'digest-match' : 'missing-or-conflicting'}`) : ['no required Skills'],
    { skills: skillGates },
  ));
  const sourceScanFindings = manifest.project_and_components.scan_findings || [];
  const componentsMatch = sourceScanFindings.length === 0 && receiverScanFindings.length === 0 &&
    canonicalJson(actualComponents) === canonicalJson(expectedComponents);
  gates.push(receiverGate(
    'G7_PROJECT_REDETECTION',
    componentsMatch,
    'static',
    [componentsMatch ? 'receiver component graph matches source detection' : 'receiver component graph drifted'],
    { expected: expectedComponents, actual: actualComponents, source_scan_findings: sourceScanFindings, scan_findings: receiverScanFindings },
  ));

  const requiredCommands = (manifest.environment_requirements.commands || []).map((item) => typeof item === 'string' ? item : item.name).filter(Boolean);
  const missingCommands = [];
  for (const name of requiredCommands) if (!(await commandExists(name))) missingCommands.push(name);
  const availableMcp = new Set(String(options['available-mcp'] || '').split(',').map((item) => item.trim()).filter(Boolean));
  const requiredMcp = (manifest.environment_requirements.mcp_namespaces || []).map((item) => typeof item === 'string' ? item : item.name).filter(Boolean);
  const missingMcp = requiredMcp.filter((name) => !availableMcp.has(name));
  const environmentRequirements = (manifest.environment_requirements.environment_variables || [])
    .map(normalizeEnvironmentVariableRequirement);
  const receiverEnvironmentRequirements = environmentRequirements.filter((item) => item.required_on_receiver);
  const envMissing = receiverEnvironmentRequirements.filter((item) => !process.env[item.name]).map((item) => item.name);
  const harnessRequirement = manifest.environment_requirements.deepseek_harness || {};
  const expectedHarnessVersion = harnessRequirement.verified_version || null;
  const suppliedHarnessVersion = String(options['dsh-version'] || process.env.DSH_VERSION || '').trim() || null;
  const harnessProbe = expectedHarnessVersion && !suppliedHarnessVersion
    ? await detectDeepSeekHarnessVersion()
    : { version: suppliedHarnessVersion, source: suppliedHarnessVersion ? (options['dsh-version'] ? 'option' : 'DSH_VERSION') : null, output: null };
  const actualHarnessVersion = suppliedHarnessVersion || harnessProbe.version;
  const harnessVersionOk = expectedHarnessVersion === null || actualHarnessVersion === expectedHarnessVersion;
  const verificationReceipts = options['run-verification']
    ? await runVerificationCommands(projectRoot, manifest.acceptance_and_verification.verification)
    : [];
  const requiredVerification = (manifest.acceptance_and_verification.verification || []).filter((item) => item.required_on_receiver !== false);
  const receiptById = new Map(verificationReceipts.map((item) => [item.id, item]));
  const pendingVerification = requiredVerification.filter((item) => receiptById.get(item.id)?.status !== 'passed').map((item) => item.id);
  const capabilitiesOk = missingCommands.length === 0 && missingMcp.length === 0 && envMissing.length === 0 &&
    pendingVerification.length === 0 && harnessVersionOk;
  gates.push(receiverGate(
    'G8_REQUIRED_COMMANDS',
    capabilitiesOk,
    requiredVerification.reduce((strongest, item) => item.layer || strongest, 'static'),
    capabilitiesOk ? ['required commands, environment names, MCP namespaces, target runtime, and verification receipts are available'] : ['receiver capabilities, target runtime, or verification are incomplete'],
    {
      missing_commands: missingCommands,
      missing_mcp_namespaces: missingMcp,
      missing_environment_variables: envMissing,
      deferred_environment_variables: environmentRequirements.filter((item) => !item.required_on_receiver),
      deepseek_harness: {
        package: harnessRequirement.package || '@deepseek-ai/dsh',
        expected_version: expectedHarnessVersion,
        actual_version: actualHarnessVersion,
        ok: harnessVersionOk,
        detected_by: harnessProbe.source,
        detection_output: harnessProbe.output,
        required_action: expectedHarnessVersion && !actualHarnessVersion
          ? `Pass --dsh-version ${expectedHarnessVersion} or make the installed dsh command discoverable without installing or upgrading it.`
          : null,
        compatibility_evidence: harnessRequirement.evidence || null,
      },
      receipts: verificationReceipts,
      pending_required_verification: pendingVerification,
      run_requested: Boolean(options['run-verification']),
    },
  ));

  const nextId = manifest.tasks_and_dependencies.next_task_id;
  const nextTask = (manifest.tasks_and_dependencies.tasks || []).find((task) => task.id === nextId) || null;
  const authorization = nextTask?.authorization_id
    ? (manifest.exact_authorizations || []).find((item) => item.id === nextTask.authorization_id)
    : null;
  const authorizationMatch = nextTask?.authorization_id
    ? exactAuthorizationMatch(nextTask.authorization_match, authorization)
    : { ok: true, failures: [] };
  const evidenceFailures = await reconcileTaskEvidence(projectRoot, manifest);
  const stateOk = manifest.tasks_and_dependencies.ready_to_resume === true && authorizationMatch.ok && evidenceFailures.length === 0;
  gates.push(receiverGate(
    'G9_STATE_RECONCILIATION',
    stateOk,
    'static',
    stateOk ? ['task evidence, deferrals, readiness, and exact authorization scope reconcile'] : ['task or authorization state does not reconcile'],
    {
      evidence_failures: evidenceFailures,
      authorization_id: nextTask?.authorization_id || null,
      authorization_failures: authorizationMatch.failures,
      exact_authorization: authorization,
      harness_permission_still_applies: true,
    },
  ));
  const byTaskId = new Map((manifest.tasks_and_dependencies.tasks || []).map((task) => [task.id, task]));
  const unmetDependencies = (nextTask?.dependencies || []).filter((id) => byTaskId.get(id)?.status !== 'DONE');
  const actionable = Boolean(nextTask && ['PARTIALLY_DONE', 'NOT_DONE'].includes(nextTask.status) && nextTask.next_step && unmetDependencies.length === 0);
  gates.push(receiverGate(
    'G10_NEXT_TASK_ACTIONABLE',
    actionable,
    'static',
    actionable ? [`next task ${nextTask.id} is dependency-ready and not deferred`] : ['no dependency-ready non-deferred next task'],
    { task: nextTask, unmet_dependencies: unmetDependencies },
  ));
  const blocking = gates.filter((gate) => !gate.ok);
  const report = {
    command: 'resume-check',
    ok: blocking.length === 0,
    handoff_id: manifest.handoff_id,
    project: projectRoot,
    checkpoint: {
      source: manifest.source_session_and_cutoff,
      git_head: manifest.git_or_snapshot_state.head || null,
      completed_tasks: manifest.tasks_and_dependencies.tasks.filter((task) => task.status === 'DONE').map((task) => task.id),
      deferred_tasks: manifest.tasks_and_dependencies.tasks.filter((task) => task.status === 'DEFERRED').map((task) => task.id),
      next_task: nextTask,
    },
    gates,
    blocking_gates: blocking.map((gate) => gate.id),
    continuation: blocking.length === 0 ? 'continue-next-task-in-this-turn' : 'stop-before-modification',
  };
  await writeJson(path.join(handoffDir, 'receipts', 'receiver-check.json'), report);
  return report;
}

async function commandVerify(options) {
  const target = path.resolve(String(options.bundle || options.handoff || options.project || process.cwd()));
  const report = await verifyPackage(target);
  return { command: 'verify', ...report, manifest: undefined };
}

function usage() {
  return `handoff-codex-to-dsh\n\n` +
    `Commands:\n` +
    `  inspect --project <path> [--session <id|jsonl>] [--codex-home <path>]\n` +
    `  export --project <path> [--session <id|jsonl>] [--state <json>] [--mode same-machine|portable] [--out <dir>] [--raw-home <dir>]\n` +
    `  verify --bundle <handoff-dir>\n` +
    `  restore --bundle <portable-dir> --dest <new-dir> [--apply] [--install-global-rules]\n` +
    `  resume-check --project <path> [--handoff <dir>] [--run-verification] [--available-mcp <name1,name2>] [--dsh-version <version>]\n`;
}

async function main() {
  const { command, options } = parseArgs(process.argv.slice(2));
  if (!command || command === 'help' || options.help) {
    process.stdout.write(usage());
    return;
  }
  let result;
  if (command === 'inspect') result = await commandInspect(options);
  else if (command === 'export') result = await commandExport(options);
  else if (command === 'verify') result = await commandVerify(options);
  else if (command === 'restore') result = await commandRestore(options);
  else if (command === 'resume-check') result = await commandResumeCheck(options);
  else fail(`Unknown command: ${command}`, 'ARGUMENT_INVALID');
  process.stdout.write(json(result));
  if (result.ok === false) process.exitCode = 2;
}

export {
  assertNoCaseCollisions,
  canonicalJson,
  detectComponents,
  safeRelative,
  sanitizeText,
  validateManifestShape,
  validateState,
  verifyPackage,
};

if (path.resolve(process.argv[1] || '') === path.resolve(SCRIPT_PATH)) {
  main().catch((error) => {
    process.stderr.write(json({
      ok: false,
      error: error.message,
      code: error.code || 'UNEXPECTED',
      details: error.details,
    }));
    process.exitCode = 1;
  });
}
