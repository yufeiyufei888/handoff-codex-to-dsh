# DeepSeek Harness Receiver Contract

Use this contract for a Codex-to-DeepSeek Harness (DSH) handoff. It defines what may
be carried over, what must be revalidated, and when implementation may resume.

## Contents

- One-sentence resume and Skill invocation
- Mapping for memory, Skills, MCP, raw data, and authorization
- Current `resume-check` output contract
- Receiver Gates 0-6 and minimum checkpoint

## One-sentence resume

The intended first message in a DSH session is:

> 继续这个项目

This short form depends on **model invocation of the handoff Skill**, not on a
repository `AGENTS.md` bootstrap rule. Make it discoverable before the session:

- global: `~/.agents/skills/handoff-codex-to-dsh/SKILL.md` or `~/.dsh/skills/handoff-codex-to-dsh/SKILL.md`;
- project: `<repo>/.agents/skills/handoff-codex-to-dsh/SKILL.md` or the active DSH project-Skill directory.

The Skill description must explicitly include “继续这个项目”, resume, Codex
handoff, and `.agent-handoff` as invocation cues. On the first model step, DSH
presents the Skill catalog and the model invokes the matching Skill. Do not modify
the repository `AGENTS.md` merely to implement this routing.

Implicit model routing is not a byte-level command alias. If it does not invoke the
Skill, use the deterministic fallback:

> 使用 handoff-codex-to-dsh skill，读取 `.agent-handoff/manifest.json`，执行
> `resume-check`；通过后从首个未完成且未延期的步骤继续，有漂移先报告。

The standard DSH Web UI still requires a submitted message. A Cordis plugin, ACP
client, or headless wrapper may inject it, but that automation must not broaden
authority.

## Codex-to-DSH mapping

| Codex source | DSH destination | Rule |
| --- | --- | --- |
| Repository files and dirty worktree | Same selected workspace | Prefer the same tree on one machine; never let both agents edit concurrently. |
| Existing repository `AGENTS.md` | Same file | Preserve project policy; no handoff bootstrap edit is required. |
| `AGENTS.override.md` | Curated `AGENTS.local.md` where needed | DSH does not inherit Codex override semantics automatically. |
| Stable personal rules in `~/.codex/AGENTS.md` | Curated `~/.dsh/AGENTS.md` | Transfer durable user rules only, never platform prompts. |
| Machine-only paths or commands | `AGENTS.local.md` | Keep local and preferably Git-ignored. |
| Repository Skills | `<repo>/.agents/skills/<name>/SKILL.md` | Use the shared Agent Skills location. |
| Personal Codex Skills | Curated `~/.agents/skills` or `~/.dsh/skills` | Validate tools, paths, scripts, and licenses before use. |
| Codex memory and rollout records | Curated rules plus `.agent-handoff/` facts | Never expose the whole memory store to the receiver. |
| Current task state | `.agent-handoff/manifest.json`, `tasks.json`, `HANDOFF.md` | Trust current files and Git over remembered claims. |
| Decisions and deferrals | `.agent-handoff/decisions.json`, `deferrals.json` | Preserve deferred and rejected work. |
| Verification evidence | `.agent-handoff/verification.json`, `acceptance.json` | Keep acceptance layers distinct. |
| Environment-variable names | `manifest.environment_requirements.environment_variables` | Require resume/build/runtime variables now; keep deploy/cloud-write-only variables deferred unless explicitly marked receiver-required. |
| Sanitized conversation | `.agent-handoff/transcript.sanitized.md` | Optional evidence; it is not the full raw transcript. |
| Codex MCP configuration | DSH `cordis.yml` MCP client entries | Convert syntax and never copy secret values. |

DSH may load distinct `AGENTS.md` and `CLAUDE.md` files from one directory. Avoid
conflicting duplicates. Its local overlays are `AGENTS.local.md` and
`CLAUDE.local.md`.

## Memory transfer rules

Classify every candidate memory before including it:

- **Global durable rule:** place a concise user-authored version in
  `~/.dsh/AGENTS.md`.
- **Project policy:** preserve it in existing project instructions or maintained
  project documentation; do not rewrite instructions only for routing.
- **Project fact:** place it in `.agent-handoff/` or maintained project docs.
- **Procedure:** package it as an Agent Skill.
- **Ephemeral or unrelated history:** omit it.
- **Secret or personal data:** omit or redact it.

Do not claim lossless memory transfer. DSH does not natively consume Codex's memory
registry, hidden state, permissions, approvals, rollout identity, or subagent state.

## Raw transcript boundary

The complete raw plaintext transcript is source-machine-private evidence:

1. Store it outside the project and `.agent-handoff/` in a private local archive with restricted ACLs.
2. Never bundle, transfer, commit, upload, or expose it to either model automatically.
3. The manifest may carry non-secret metadata: hashes, cutoff, counts, `available_on_source`, and `included_in_portable_bundle: false`.
4. Auto-read only the curated handoff and `transcript.sanitized.md` after redaction checks.
5. If full raw plaintext appears inside `.agent-handoff/` or a cross-machine bundle,
   fail the integrity/privacy gate and stop before loading it.
6. Forensic use requires a separate explicit user request and a bounded, redacted
   extract prepared on the source machine; never auto-load the complete archive.

## Skill compatibility rules

A transferable Skill needs a standards-compatible `SKILL.md`, a kebab-case name,
and a description that names concrete invocation cues. Preserve `scripts/`,
`references/`, and `assets/` only when required.

Before declaring it ready:

1. Adapt Codex-only tool names and absolute paths.
2. Treat `agents/openai.yaml` as OpenAI-specific metadata, not a portable runtime
   dependency.
3. Verify required executables on the receiver OS.
4. Resolve referenced files relative to the Skill root.
5. Test DSH discovery from the chosen global or project Skill location.
6. Record unavailable or substituted capabilities in the manifest.

## MCP conversion rules

MCP is protocol-portable, but client configuration is not. For each required server:

1. Record its logical name, transport, executable or URL, arguments, working directory, environment-variable names, and required tools.
2. Create the corresponding DSH MCP client entry.
3. Preserve the logical server name where possible so Skill tool references remain recognizable.
4. Keep secret values in the receiver environment or credential store.
5. Probe required tools before resuming.
6. Treat Resources and Prompts as unavailable unless the active bridge proves them; do not infer them from Tools support.

## Authorization boundary

Current user instructions outrank every handoff artifact. A handoff carries evidence
of prior authorization, not unrestricted or platform-level permission.

“继续这个项目” authorizes normal continuation only when work is inside the selected
project, unfinished, in scope, non-deferred, and allowed by current DSH policy.

An integrity-checked `exact_authorizations` entry may suppress repeated project
planning confirmation only on an exact action, scope, target, constraints, and intent match. Do not ask again merely “是否按这个已批准计划继续”. It remains subject to:

- current DSH tool, sandbox, network, and approval permissions;
- exact destination, resource, repository, environment, and account verification;
- authenticated-identity checks before pushes, deploys, publications, messages,
  purchases, or other external writes;
- preservation of unrelated changes, deferrals, and exclusions; and
- fresh approval after any action, scope, target, account, constraint, or intent
  drift.

Never interpret `exact_authorizations` as a wildcard, credential grant, tool-policy
bypass, or permission inherited by a different target or account. Without an exact
match, request the missing approval.

## Current `resume-check` output contract

Run from the loaded Skill:

```text
node <skill-root>/scripts/handoff.mjs resume-check --project <project-root> --run-verification
```

When `environment_requirements.deepseek_harness.verified_version` is non-null,
`resume-check` probes an already installed `dsh` executable first. It does not invoke
`npx`, install, or upgrade DSH. If the running Harness is not discoverable on `PATH`,
determine its version from the active installation and add `--dsh-version
<actual-version>`. Version drift blocks continuation until compatibility is accepted
again and recorded with fresh evidence.

The current CLI writes `.agent-handoff/receipts/receiver-check.json` and prints a report with
these decision fields:

```json
{
  "command": "resume-check",
  "ok": true,
  "checkpoint": { "next_task": {} },
  "gates": [],
  "blocking_gates": [],
  "continuation": "continue-next-task-in-this-turn"
}
```

The alternative `continuation` is `stop-before-modification`. Consume the real
`ok`, `blocking_gates`, `checkpoint.next_task`, and `continuation` values; do not
invent or depend on a `ready` field. Current gate IDs are the protocol's exact
`G1_MANIFEST_INTEGRITY` through `G10_NEXT_TASK_ACTIONABLE` set, covering path safety,
project/worktree parity, context, Skills, redetection, receiver capabilities and
verification, state/authorization reconciliation, and next-task actionability.
Treat the CLI report as gate evidence, not as a replacement for user/tool authority.

## Receiver gates

Pass these in order. Stop before implementation edits on any failure.

### Gate 0: Request and workspace identity

Confirm the user message or authorized wrapper supplied the resume request. Resolve
the bounded root and match the handoff by repository/source metadata, never recency.

### Gate 1: Handoff integrity and privacy

Read `.agent-handoff/manifest.json` first and run `resume-check`. Verify schema,
required files, hashes, sanitization, raw boundary, normalized command working
directories, and environment phases. Stop on CLI failure. Any source or receiver
`scan_findings` entry is a blocking incomplete-inventory result, even when every listed
file hash matches.

### Gate 2: Current-state reconciliation

Inspect branch, HEAD, dirty/untracked files, and components. Prefer current repository
evidence; report drift and preserve unrelated changes.

### Gate 3: Instructions and memory

Identify loaded global, project, and local instructions; resolve conflicts and load
only relevant curated memory plus the invoked Skill.

### Gate 4: Capability readiness

Confirm required Skills, MCP tools, executables, and candidates from
`project-detection.md`; distinguish missing capability from missing authority. Do not
fail local continuation merely because a deploy/cloud-write-only variable is absent;
surface it as deferred until that phase is explicitly entered.

### Gate 5: Task and authority

Reconstruct all task classes with evidence. Match the next action against current
intent and `exact_authorizations`; complete DSH permission and target/account checks.

### Gate 6: Resume

Report drift, capability gaps, task classes, deferrals, and next action. Continue in
the same turn only when Gates 0-5 and CLI `continuation` pass; otherwise do not edit.

## Minimum receiver checkpoint

Report workspace root, branch, HEAD, dirty state, loaded instructions and Skill,
handoff integrity/privacy, repository mismatches, required capabilities, task status,
preserved deferrals, unreadable-path findings, deferred environment phases, exact
authorization match if used, next action, and whether the receiver continued or stopped.

Never claim seamless migration merely because files were copied. Claim continuity
only after the receiver gates pass and the first resumed action is verified at the
appropriate acceptance layer.
