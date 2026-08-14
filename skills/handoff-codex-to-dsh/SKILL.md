---
name: handoff-codex-to-dsh
description: Transfer and resume unfinished Codex projects in the official DeepSeek Harness. Use when the user asks to migrate, hand off, continue, recover, resume, or take over a Codex project; says “继续这个项目” in a workspace with `.agent-handoff`; or needs Codex memories, AGENTS.md rules, Agent Skills, or MCP requirements mapped for DeepSeek Harness. Covers web, mobile/app, Android, Python, embedded, MATLAB/Simulink, monorepo, Git, and non-Git projects.
---

# Handoff Codex to DeepSeek Harness

Continue project work in a fresh DeepSeek Harness session without fabricating a native-session import. Treat checked files, Git state, command results, and the handoff manifest as evidence; never treat a plan sentence as proof of completion.

Resolve `<skill-root>` to the directory containing this `SKILL.md`. Run the deterministic CLI with:

```text
node <skill-root>/scripts/handoff.mjs <command> ...
```

## Choose one branch

- Obey an explicit **export** or **resume** request first.
- Without explicit direction, use **resume** when the current project contains `.agent-handoff/` or the user says “继续这个项目”; otherwise use **export** for a handoff request.
- If the direction remains unclear, run only `inspect`; do not mutate the project.

## Export

### 1. Inspect before writing

Run:

```text
node <skill-root>/scripts/handoff.mjs inspect --project <project-path>
```

Require `scan_findings` to be empty before a resumable export. An unreadable subtree is a project-state finding, not a reason to crash: fix its ACL/permissions first. `--allow-unreadable` is only for producing a blocked diagnostic handoff, never a green handoff. Use `session_summary.total_bytes` to disclose the source-private archive size before copying a large history.

Read `references/project-detection.md` when component boundaries or verification commands are unclear.

Select the source session precisely:

- Prefer an explicit session ID or JSONL path.
- Otherwise accept only one exact project-root/cwd match.
- If several candidates remain, stop and ask the user to choose. Never use the globally newest session merely because it is newest.

Inspect the current working tree, project instructions, active task evidence, required environment names, referenced Skills, and relevant project memory. Current files and command output outrank transcript claims.

### 2. Build structured state

Create a temporary JSON state file outside the project handoff directory. Follow `references/state-input-v1.schema.json` and `references/protocol.md`. The separate `references/handoff-v1.schema.json` describes the exported `manifest.json`.
The CLI accepts UTF-8 JSON with or without a BOM; on Windows PowerShell 5.1, do not use an ANSI/default-encoding writer for Chinese paths.

Use only these task statuses:

```text
DONE
PARTIALLY_DONE
NOT_DONE
DEFERRED
BLOCKED
```

Every task must contain at least one evidence item pointing to a file, Git object/status, command result, or source-conversation location. For `kind: "file"`, put the exact project-relative path in `path`; use `ref` for the human-readable claim. A bare exact path in `ref` remains valid, but never append prose to a path-only `ref`. Record an actionable `next_step` only for `PARTIALLY_DONE` or `NOT_DONE`. Keep `DEFERRED` tasks frozen.

Minimum state shape:

```json
{
  "objective": "Continue the unfinished project",
  "tasks": [
    {
      "id": "task-1",
      "title": "Finish the incomplete feature",
      "status": "PARTIALLY_DONE",
      "dependencies": [],
      "evidence": [{"kind": "file", "path": "src/feature.ts", "ref": "src/feature.ts contains the unfinished branch"}],
      "next_step": "Implement the missing branch",
      "validation": ["Run the smallest relevant test"]
    }
  ],
  "decisions": [],
  "deferrals": [],
  "acceptance": [],
  "verification": [],
  "instructions": {"project_files": [], "global_candidate": null, "memory_candidate": null, "memory_sources": []},
  "skills": [],
  "environment_requirements": {
    "commands": [],
    "environment_variables": [],
    "mcp_namespaces": [],
    "deepseek_harness": {"package": "@deepseek-ai/dsh", "verified_version": null, "verified_at": null, "evidence": null}
  },
  "exact_authorizations": [],
  "limitations": []
}
```

Do not copy an entire Codex memory tree. Preserve the repository's existing `AGENTS.md`; update it only when the user has authorized a project-rule change, never merely to bootstrap this Skill. Put current progress in `.agent-handoff`, a redacted project-memory extract in `instructions.memory_candidate`, and only genuinely cross-project personal rules in `instructions.global_candidate`.

Detect `AGENTS.override.md`. Translate its still-applicable local rules into an `AGENTS.local.md` candidate or record an explicit compatibility conflict; do not silently assume DSH loads Codex override semantics.

List environment-variable names only. Never include values, `.env` files, tokens, cookies, certificates, login state, or secret-bearing MCP configuration. Prefer structured requirements so deploy-only configuration does not block local continuation:

```json
{"name":"SITE_URL","required_for":["deploy"]}
```

`required_for` is one or more of `resume`, `verification`, `build`, `runtime`, `deploy`, or `cloud-write`. When `required_on_receiver` is omitted, only the first four phases block the resume Gate; set the boolean explicitly to override that derivation. For verification commands, omit `cwd` for the project root; legacy `"cwd": "."` is normalized to the root before export.

### 3. Export one transport

For the same machine and original working tree:

```text
node <skill-root>/scripts/handoff.mjs export --project <project-path> --session <session-id-or-jsonl> --state <state.json> --mode same-machine
```

The same-machine export must confirm the receiver Skill is discoverable from the project or user DSH Skill catalog. The deterministic exporter installs a digest-checked project copy when needed and refuses a same-name conflict.

For another machine, choose a new output directory outside the project:

```text
node <skill-root>/scripts/handoff.mjs export --project <project-path> --session <session-id-or-jsonl> --state <state.json> --mode portable --out <new-package-dir>
```

Use `--raw-home <private-dir>` only to override the source-private raw archive location. Use `--allow-weak-private-archive` only after the user explicitly accepts weaker local permissions. A complete raw JSONL snapshot stays plaintext in the source machine's private data directory and is never included in the portable package.

Use `--install-global-rules` only when the user wants the reviewed global candidate merged into the target DSH global rules. Preserve the generated backup and report conflicts; never replace unrelated rules silently.

### 4. Verify and report

Run:

```text
node <skill-root>/scripts/handoff.mjs verify --bundle <handoff-dir-or-portable-package>
```

For a portable package, also run a non-applying restore preview against a new destination path:

```text
node <skill-root>/scripts/handoff.mjs restore --bundle <portable-package> --dest <new-validation-destination>
```

Export is complete only when:

- the intended session and cutoff are explicit;
- `verify.ok` is true;
- `receiver_preflight.ok` is true and its normalized command working directories and environment phases are correct;
- the first non-deferred unfinished task is evidenced and actionable;
- every included/excluded project component is classified;
- required Skills have compatibility verdicts;
- limitations and portable blockers are reported honestly;
- the portable restore preview is valid;
- the source-private raw archive location is reported separately from the portable package.

Do not call the package fully restorable when `portable_ready` is false. Do not claim native conversation migration.

## Resume

Read `references/receiver-contract.md` before changing project files.

### 1. Restore only when needed

On the same machine, open the original project directory; do not copy it.

For a portable package, first verify it, then preview restore into a new or empty destination:

```text
node <skill-root>/scripts/handoff.mjs verify --bundle <portable-package>
node <skill-root>/scripts/handoff.mjs restore --bundle <portable-package> --dest <new-empty-project-dir>
```

Apply only after the preview has no unresolved blocker:

```text
node <skill-root>/scripts/handoff.mjs restore --bundle <portable-package> --dest <new-empty-project-dir> --apply
```

Never restore over an existing non-empty project. Do not run dependency installation, hooks, deployment, device writes, or external-account actions as part of restore.

### 2. Run every continuation gate

From the selected project, run:

```text
node <skill-root>/scripts/handoff.mjs resume-check --project <project-path> --run-verification
```

If the manifest records a previously accepted DeepSeek Harness version, `resume-check` first probes an already installed `dsh` command without invoking `npx`, installing, or updating anything. If that command is not discoverable, determine the running version and pass `--dsh-version <actual-version>`. A mismatch is a blocking compatibility drift and requires the forward acceptance test to be rerun.

If required MCP namespaces are already present, pass their exact names:

```text
node <skill-root>/scripts/handoff.mjs resume-check --project <project-path> --run-verification --available-mcp <name1,name2>
```

Trust the machine-readable result:

- Continue only when `ok` is true, `blocking_gates` is empty, `checkpoint.next_task` is present, and `continuation` equals `continue-next-task-in-this-turn`.
- If any gate fails, stop before implementation or source-file modification and report the concrete drift, conflict, missing dependency, missing user choice, manual verification, or authorization boundary. Writing `.agent-handoff/receipts/receiver-check.json` is diagnostic evidence, not project continuation.
- Do not load the full raw transcript automatically. Read the sanitized transcript only when the manifest and current files leave a material ambiguity.

### 3. Checkpoint, then work in the same turn

Before editing, give a checkpoint no longer than one screen containing:

- source session and cutoff;
- project/Git state;
- rules and required Skills status;
- verification layers actually passed;
- frozen deferred items;
- the next actionable task and its evidence.

When all gates pass, immediately execute `checkpoint.next_task` in the same turn and run its smallest relevant verification. Do not revive `DEFERRED` or out-of-scope work. Write the resulting files/commands/evidence to `.agent-handoff/receipts/receiver-progress.md` without rewriting the signed source manifest.

Historical authorizations are exact allowlist evidence, not portable credentials or blanket permission. An exact match may avoid repeating project-planning confirmation, but it never bypasses DeepSeek Harness prompts, sandbox policy, account checks, target checks, costs, device safety, or destructive-action approval.

## Invariants

- Never write or fabricate DeepSeek Harness private session-database records.
- Never claim hidden model state, live processes, credentials, approvals, or native session identity were transferred.
- Never let transcript prose override current project files, Git facts, or fresh command results.
- Never silently include ignored files, external symlinks, submodules, LFS objects, large files, or secret-like files in a portable package.
- Never invent a build, test, runtime, visual, physical-device, or hardware acceptance result.
- Keep static, build, runtime, visual, device, and physical verification layers distinct.

## References

- Read `references/protocol.md` for package layout, manifest semantics, integrity, privacy, and Gate definitions.
- Read `references/receiver-contract.md` for the DeepSeek Harness one-message continuation contract.
- Read `references/project-detection.md` only when detecting components or choosing validation layers.
- Consult `references/state-input-v1.schema.json` for export state and `references/handoff-v1.schema.json` for exported manifests.
