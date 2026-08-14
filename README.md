# Handoff Codex to DeepSeek Harness

[中文说明](README.zh-CN.md)

`handoff-codex-to-dsh` is a Codex Skill for continuing an unfinished project in a fresh session of the official [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness).

It packages the project state, verified task evidence, decisions, deferred work, portable rules, compatible Agent Skills, environment requirements, and a sanitized conversation summary. DeepSeek Harness then validates the handoff before starting the first dependency-ready task.

The protocol is Agent-neutral at the file level, while the first adapter is specifically **Codex → DeepSeek Harness**.

## What it solves

- Continue web, Android, Flutter, Python, Rust, Go, C/C++, .NET, MATLAB/Simulink, embedded, monorepo, and non-Git projects.
- Use the original working tree on the same machine, or restore a portable package into a new empty directory on another machine.
- Preserve dirty Git state, including staged/unstaged changes, renames, deletions, untracked files, and byte-level overlays where conversion would otherwise change files.
- Stream JSONL cutoff discovery, hashing, archival, and transcript extraction without converting a large session into one V8 string; inspect reports archive-size estimates first.
- Carry project `AGENTS.md`, curated memory candidates, and compatible Skills into a DSH-discoverable location.
- Keep `DONE`, `PARTIALLY_DONE`, `NOT_DONE`, `DEFERRED`, and `BLOCKED` tasks evidence-based.
- Require integrity, path, project, context, capability, state, authorization, and next-task gates before editing.
- Respect Git exclusions during component discovery and turn non-excluded unreadable subtrees into blocking structured findings instead of process crashes.
- Normalize root verification working directories and phase environment requirements so deploy-only configuration does not block local continuation.
- Freeze deferred and out-of-scope work instead of silently reactivating it.

## Important boundary

This Skill creates a **new DSH session with a verified handoff**. It does not import or write DeepSeek Harness private session databases, does not transfer model hidden state, and does not transfer credentials, cookies, tokens, login sessions, or old approvals.

The complete Codex JSONL is retained as a source-machine-private archive. A portable package contains only a sanitized transcript and non-secret coverage metadata unless the user explicitly performs a separate forensic export.

The DSH Web UI still requires one submitted message. After choosing the project, send `继续这个项目` to invoke the receiver Skill; this is the reliable one-sentence continuation flow.

## Install into Codex

The repository contains the installable Skill at `skills/handoff-codex-to-dsh`.

Using the standard Codex installer (run from any directory):

```powershell
py -3 "$env:USERPROFILE\\.codex\\skills\\.system\\skill-installer\\scripts\\install-skill-from-github.py" `
  --repo yufeiyufei888/handoff-codex-to-dsh `
  --path skills/handoff-codex-to-dsh
```

Or copy `skills/handoff-codex-to-dsh` into your Codex user Skills directory. The Skill requires Node.js and uses only Node's standard library.

## Use from Codex

Invoke it explicitly:

```text
$handoff-codex-to-dsh
把当前未完成项目移交给 DeepSeek Harness，生成并验证交接。
```

For a cross-machine package:

```text
$handoff-codex-to-dsh
把当前项目导出成 portable 交接包，供 DeepSeek Harness 在另一台机器恢复。
```

Natural-language cues also include “把这个 Codex 项目移交给 DeepSeek Harness”, “生成 DSH 项目续作交接”, “恢复这个项目”, and “让 DeepSeek Harness 接着完成这个未完成项目”.

## Deterministic CLI

All deterministic work is implemented in `scripts/handoff.mjs`:

```text
node <skill-root>/scripts/handoff.mjs inspect       --project <path>
node <skill-root>/scripts/handoff.mjs export        --project <path> [options]
node <skill-root>/scripts/handoff.mjs verify        --bundle <handoff-dir>
node <skill-root>/scripts/handoff.mjs restore       --bundle <portable-dir> --dest <new-dir> [--apply]
node <skill-root>/scripts/handoff.mjs resume-check  --project <path> [options]
```

`export` has `same-machine` and `portable` modes. Same-machine export writes `.agent-handoff/` and installs a digest-checked receiver Skill under `.agents/skills/`. Portable export contains a manifest, lock file, project snapshot or Git bundle/overlay, receiver Skill, and curated context. `restore` is dry-run by default and only writes to a new empty directory after `--apply`.

Project-root verification commands should omit `cwd`; legacy `"cwd": "."` is normalized before the manifest is signed. Environment requirements can be phased, for example `{"name":"SITE_URL","required_for":["deploy"]}`. Deploy/cloud-write-only variables remain recorded but do not block an ordinary receiver Gate unless explicitly marked receiver-required. UTF-8 state JSON is accepted with or without a BOM.

## Receiver flow in DeepSeek Harness

1. Choose the original project directory, or restore the portable bundle into a new empty directory.
2. Make sure the receiver Skill is discoverable under the project or user `.agents/skills` location.
3. Send `继续这个项目`.
4. The receiver runs `resume-check`, reports the checkpoint and gate results, and stops on drift, missing capabilities, conflicts, missing choices, or unsafe external actions.
5. When all required gates pass, it starts the first `PARTIALLY_DONE` or `NOT_DONE` task whose dependencies are complete, then runs the smallest relevant verification.

When the manifest pins an accepted DSH version, `resume-check` probes an already installed `dsh` executable without invoking `npx` or installing anything. Pass `--dsh-version` only when the active installation is not discoverable.

Deferred tasks remain frozen. GitHub pushes, deployments, device actions, dependency installation, MCP credentials, and other external writes still require current DSH permissions and fresh identity/target checks.

## Handoff package

The v1 manifest is strict and records:

- selected Codex session and byte cutoff;
- project/component graph and Git or snapshot state;
- evidence-backed tasks, dependencies, decisions, and deferrals;
- acceptance criteria and verification receipts;
- project rules, curated memory, Skill compatibility, and MCP namespace requirements;
- exact authorization evidence with scope and expiry;
- sanitized transcript metadata and source-private raw archive metadata;
- SHA-256 manifest/file integrity and explicit limitations.

Supported task statuses are exactly `DONE`, `PARTIALLY_DONE`, `NOT_DONE`, `DEFERRED`, and `BLOCKED`. A claim without file, Git, command-result, or conversation-location evidence is not accepted as completion proof.

## Security and privacy

- No npm dependencies; external commands are executed with argument arrays and no shell string concatenation.
- `.env`, tokens, API keys, certificates, cookies, login state, and credentials are excluded from portable payloads.
- Portable paths are checked for traversal, absolute paths, NULs, Windows reserved names, case-fold collisions, and escaping links.
- Raw conversation archives stay outside the project handoff and are never auto-loaded into DSH context.
- Windows ACL hardening verifies files created before hardening as well as a file created afterwards; weak permissions require an explicit option.
- The receiver never writes a DSH private session database.
- Existing project policy remains authoritative; handoff metadata does not override current user instructions or DSH permissions.

## Validation

Run the Node test suite from the repository root:

```powershell
node --test skills/handoff-codex-to-dsh/scripts/tests/*.test.mjs
```

The tests cover non-Git and Git round trips, staged/unstaged/untracked/binary/rename/delete state, CRLF byte preservation, a 40 MiB single-line streaming session, cutoff and child-session discovery, secret redaction, Windows ACL readback, unreadable and Git-ignored directories, UTF-8 BOM/Chinese paths, manifest tampering, path safety, reserved names, case collisions, submodule/LFS blockers, component detection, environment phases, deferred-task freezing, exact authorizations, DSH version auto-detection/drift, and Windows command execution.

The Skill itself can be checked with Codex's `quick_validate.py`. A successful local build also runs `node --check` on the CLI and validates both v1 JSON schemas.

## Repository layout

```text
skills/handoff-codex-to-dsh/
├── SKILL.md
├── agents/openai.yaml
├── references/
│   ├── handoff-v1.schema.json
│   ├── state-input-v1.schema.json
│   ├── project-detection.md
│   ├── protocol.md
│   └── receiver-contract.md
└── scripts/
    ├── handoff.mjs
    └── tests/
```

## Status

Protocol and CLI v1 are implemented and tested locally. DeepSeek Harness remains a Developer Preview, so re-run the receiver compatibility gate when its version or MCP configuration changes. Native DSH Web acceptance is intentionally separate from the local package tests.

Repeated v1 exports still create independent source-private raw snapshots. Content-addressed reuse, automatic garbage collection, and atomic replacement of an active handoff are not implemented yet. Inspect the reported byte estimate first and never delete an older archive without explicit authorization and hash-based coverage evidence.

## License

No license is granted yet. Until a license file is added, treat the repository as all-rights-reserved source from `yufeiyufei888`.
