# Codex to DeepSeek Harness Handoff Protocol v1

## 1. Contract

This protocol transfers one selected Codex task, the project state it operated on,
curated instructions and memories, and compatible Agent Skills to DeepSeek Harness
(DSH). It transfers explicit artifacts, not model state, live processes, credentials,
approvals, or native session identity.

`MUST`, `MUST NOT`, `SHOULD`, and `MAY` are normative. The receiver MUST prefer the
current workspace and current user instructions over a handoff claim.

Task status is exactly one of:

- `DONE`: completed and supported by current file, Git, command, or user evidence.
- `PARTIALLY_DONE`: useful work exists, but implementation or verification remains.
- `NOT_DONE`: no implementation has started.
- `DEFERRED`: deliberately parked; it is outside automatic continuation.
- `BLOCKED`: missing authority, input, credential, capability, or environment prevents progress.

Every task MUST contain at least one evidence record. Discussion or an old plan alone
does not prove `DONE`. A `DEFERRED` task MUST record its reopen condition; a `BLOCKED`
task MUST identify the blocker.

A file evidence record uses `path` for the exact project-relative path and `ref` for its
human-readable claim. A path-only `ref` is retained for backwards compatibility. A
receiver MUST NOT guess a path from prose.

## 2. Storage and transport modes

The transfer mode is exactly `same-machine` or `portable`.

### Same machine

The active project remains in place. Handoff metadata is written to:

```text
<project>/.agent-handoff/
  manifest.json
  manifest.lock.json
  HANDOFF.md
  transcript.sanitized.md
  receiver/
```

The directory SHOULD be excluded locally from Git without modifying shared ignore
files. DSH reconciles the manifest against the current working tree; it does not copy
or overwrite the project merely to resume it. Export also installs or digest-reuses
the receiver Skill under `<project>/.agents/skills/handoff-codex-to-dsh/`; a same-name
digest conflict blocks delivery.

### Portable

The portable directory has these required root entries:

```text
<bundle-root>/
  manifest.json
  manifest.lock.json
  project/
  receiver-skill/handoff-codex-to-dsh/
  skills/
```

Sanitized handoff documents, indexes, and receipts MAY also be present at the root and
MUST be listed by `manifest.lock.json`. There is no extra `.agent-handoff` wrapper in
the portable directory. After verified restoration, receiver metadata is installed as
`<restored-project>/.agent-handoff/` and the receiver Skill is installed under
`<restored-project>/.agents/skills/handoff-codex-to-dsh/`.

### Source-only full record

The complete locally available Codex JSONL records are copied byte-for-byte through a
fixed cutoff into a private plaintext archive on the source machine. That archive:

- is outside `.agent-handoff` and outside the portable directory;
- uses owner-only permissions or a Windows ACL where supported;
- has a local index containing byte counts and SHA-256 digests;
- is copied and hashed in bounded chunks rather than loading the full JSONL into a V8 string;
- is verified by reading the copied bytes and recomputing their digests;
- applies the owner ACL to files that already existed before hardening and proves both
  pre-hardening and post-hardening files remain readable; and
- is never placed in model context.

The manifest carries only non-secret coverage metadata and digests for this archive;
it does not disclose the source-private absolute location. `included_in_portable_bundle`
MUST be `false`. Moving the full record off the source machine is a separate, explicit
user operation outside v1.

`inspect.session_summary` reports candidate counts and byte totals before export. A v1
re-export creates a distinct raw snapshot; it does not promise content-addressed reuse or
automatic garbage collection. Disclose the expected disk cost and never delete an older
private archive without an explicit, verified target selection.

## 3. Source workflow

1. Resolve the project root and complete a bounded readability traversal. Record each
   unreadable directory as a relative `scan_finding`. A normal export MUST stop before
   writing the package, raw archive, or receiver Skill if any finding remains. An explicit
   diagnostic override MAY create a blocked handoff but MUST NOT mark it ready.
2. Select the Codex session by explicit path or ID. If
   omitted, accept only one exact-cwd match; never silently choose the newest session.
3. Freeze each selected JSONL at its final complete line before export work begins.
   Record byte cutoff, SHA-256, relationship, and whether the file stayed stable while read.
4. Include confirmed descendants by recursively following parent IDs from the primary session.
   Record unavailable related records as limitations rather than claiming completeness.
5. Write the source-only full record and verify its local index and effective access.
6. Produce `transcript.sanitized.md` from visible user and assistant messages. Remove
   credentials and user-home paths; do not copy system prompts or full tool payloads.
   Omit an individual oversized or malformed JSONL line with an explicit finding, then
   continue processing later complete lines.
7. Inspect current files without normalizing or discarding dirty, staged, untracked,
   renamed, deleted, symlink, submodule, or LFS state.
8. Detect project components, verification commands, instructions, memory candidates,
   Skills, decisions, deferrals, tasks, dependencies, and acceptance criteria.
9. Validate that every task has evidence and choose only the first dependency-ready
   `PARTIALLY_DONE` or `NOT_DONE` task as the continuation candidate.
10. Normalize receiver semantics before signing: project-root verification commands omit
    `cwd` (legacy `.` becomes root), every other `cwd` is a safe relative path, and every
    environment-variable requirement has an explicit receiver phase decision. Write
    `manifest.json`, then `manifest.lock.json`, and verify hashes plus this semantic preflight.
11. For `portable`, run the restore dry-run and keep actual restore parity covered by the
    integration suite; the receiver still performs an actual restore into a new directory.
    For `same-machine`, compare the recorded index with the current project.

## 4. Project detection and capture

Detection produces a component graph. Each component records an ID, relative root,
one or more kinds, evidence paths, and confidence. Detectors SHOULD cover Node/web,
Python, Rust, Go, JVM/Android, .NET, C/C++, PHP, Ruby, Dart/Flutter, Swift/Xcode,
MATLAB/Simulink, static web, and monorepos. If no detector matches, create a `generic`
root component; generic projects still receive file and static checks.

Traversal failures are data. The detector MUST catch directory-read failures such as
`EACCES` or `EPERM`, report the relative path, operation, and error code, and continue far
enough to produce diagnostics. It MUST NOT silently omit the subtree or claim a complete
component graph. Source and receiver scans both require zero findings for a ready handoff.

Command discovery precedence is: current user instruction, a command successfully run
in the source task, project instruction or CI file, component manifest script, then an
ecosystem convention. README-only text MUST NOT become an automatic command.

For a Git project, portable capture contains a repository bundle for `HEAD`, staged and
working patches, and a content-addressed overlay for changed, untracked, and byte-different
tracked paths. The last category preserves clean working-tree bytes that differ from the
Git index because of CRLF conversion or clean/smudge behavior. Restore checks out with
conversion disabled, reinstates the recorded Git configuration, applies the exact overlay,
and then requires both byte hashes and Git status to match. For a
non-Git project, it contains a content-addressed snapshot. Secret-like paths and values,
submodule content, unavailable LFS objects, devices, services, and credentials are
excluded or recorded as external requirements; they MUST NOT be guessed. Before emitting
a plaintext Git bundle, scan all paths and text matches reachable from `HEAD` for the
supported secret signatures and block the bundle on a finding.

Every path is slash-normalized and relative to its declared root before transfer. Reject
absolute portable payload paths, `..`, NULs, Windows reserved names, path collisions,
case-folding collisions, and links that escape the root.

## 5. Manifest v1

`manifest.json` has `schema_version: 1`, rejects unknown top-level fields, and contains
exactly these 15 top-level fields:

1. `schema_version` — integer protocol version.
2. `handoff_id` — unique transfer identifier.
3. `source_session_and_cutoff` — selected session, related records, cutoffs, and coverage.
4. `project_and_components` — source root, transport, platform facts, and component graph.
5. `git_or_snapshot_state` — exact Git state or file snapshot index and portability blockers.
6. `tasks_and_dependencies` — evidenced tasks, dependency edges, next task, and readiness.
7. `decisions_and_deferrals` — durable decisions and explicitly parked work.
8. `acceptance_and_verification` — acceptance items, command plan, Gates, and completion records.
9. `instructions_and_memory` — curated project/global candidates and source mappings.
10. `skills_and_compatibility` — required Skills, digests, compatibility, and adaptations.
11. `environment_requirements` — commands, variable names, MCP namespaces, services, and devices.
12. `exact_authorizations` — narrowly scoped external-action allowlist entries.
13. `transcript_and_raw_archive` — sanitized transcript metadata and source-only archive metadata.
14. `integrity` — SHA-256 algorithm and `manifest.lock.json` location.
15. `limitations` — explicit transfer gaps and blockers.

IDs are unique within their scopes. Every dependency and `next_task_id` resolves to a
declared task. A ready next task has status `PARTIALLY_DONE` or `NOT_DONE`, a non-empty
`next_step`, and only `DONE` dependencies. Required Skills must have a receiver-usable
copy; a same-name Skill is reusable only when its digest matches.

An environment-variable requirement is either a legacy name string (receiver-required)
or a normalized object with `name`, `required_for`, `required_on_receiver`, `secret`, and
optional `description`. `required_for` uses only `resume`, `verification`, `build`,
`runtime`, `deploy`, and `cloud-write`. If an input object omits `required_on_receiver`,
the producer derives `true` for the first four phases and `false` for deploy/cloud-write-only
requirements. Values never enter the manifest.

## 6. Integrity

All digests are lowercase SHA-256 hex. Manifest canonicalization recursively sorts
object keys, preserves array order, encodes UTF-8, and adds no insignificant whitespace.
The manifest hash is calculated over those canonical bytes without a trailing newline.

`manifest.lock.json` contains:

- `schema_version: 1`;
- `manifest_sha256` for canonical `manifest.json`;
- `files`, sorted by relative path, with byte count and actual-file SHA-256; and
- `root_digest`, the SHA-256 of the canonical `files` array.

The lock excludes itself; `manifest.json` is represented by `manifest_sha256` rather
than duplicated in `files`. The source-only full record is not a portable payload and
is not part of the portable root digest. Verification MUST recompute `root_digest`,
compare the actual payload set with the lock set, and reject missing or unlisted payload
files. Verify schema and safe paths before opening or writing any payload path.
Package verification MUST also execute the receiver semantic preflight over verification
working directories and environment phases. A package that hashes correctly but cannot be
interpreted by the receiver is not deliverable.

## 7. Receiver Gates

The receiver evaluates these Gates before editing:

- `G1_MANIFEST_INTEGRITY`: schema, manifest hash, lock, and file hashes match.
- `G2_PATH_SAFETY`: all payload and destination paths remain within their roots.
- `G3_PROJECT_RESTORE`: correct project is selected or a portable copy restores cleanly.
- `G4_WORKTREE_PARITY`: HEAD, status, files, modes, links, and deletions match the record.
- `G5_CONTEXT_MAPPING`: project instructions and curated memory mappings are unambiguous.
- `G6_REQUIRED_SKILLS_COMPATIBLE`: every required Skill is discoverable and usable.
- `G7_PROJECT_REDETECTION`: receiver detection agrees, and both source and receiver have zero unreadable-path findings.
- `G8_REQUIRED_COMMANDS`: receiver-phase variables, required runtimes, accepted DSH version, MCP tools, and safe checks are available; deploy-only variables remain deferred.
- `G9_STATE_RECONCILIATION`: task claims, deferrals, limitations, and authority match current state.
- `G10_NEXT_TASK_ACTIONABLE`: the selected task exists, is in scope, and has satisfied dependencies.

Gate status is `PENDING`, `PASS`, `FAIL`, `BLOCKED`, or `NOT_APPLICABLE`. Every required
Gate MUST be `PASS`; `NOT_APPLICABLE` is valid only for a non-required Gate. Evidence is
required for every non-pending result. Verification level is `static`, `build`,
`unit-test`, `integration`, `runtime`, `visual`, or `device-physical`; never claim a
stronger level than the receipt demonstrates.

## 8. Authority and automatic continuation

`exact_authorizations` is an exact allowlist, not a capability grant. Each entry names
one action, literal target, constraints, source evidence, and expiry when applicable.
Wildcards and inferred neighboring targets are invalid.

An allowlist match is necessary but never sufficient for an external write, network
operation, dependency installation, push, publish, deployment, message, account change,
purchase, or credential use. DSH's current sandbox, approval policy, tool availability,
and the user's latest instruction still apply and cannot be bypassed by the manifest.

After every required Gate passes, DSH emits a compact checkpoint and continues the
first actionable task in the same turn. It may perform ordinary reversible workspace
edits and safe local checks. It stops before editing on drift, failed Gates, conflicting
instructions, deferred scope, destructive recovery, missing choices or secrets, or any
external action lacking both an exact allowlist match and current DSH permission.

## 9. Completion criteria

Source completion requires evidence for all ten entries:

- `S1_SOURCE_SELECTED`
- `S2_CUTOFF_CAPTURED`
- `S3_RAW_LOCAL_ARCHIVE_VERIFIED`
- `S4_ACTIVE_CONTEXT_SANITIZED`
- `S5_PROJECT_STATE_CAPTURED`
- `S6_TASK_EVIDENCE_COMPLETE`
- `S7_RULES_MEMORY_SKILLS_MAPPED`
- `S8_PACKAGE_INTEGRITY_VERIFIED`
- `S9_TRANSPORT_DRY_RUN`
- `S10_RECEIVER_PLAN_PRESENT`

Receiver completion requires evidence for all ten entries:

- `R1_MANIFEST_INTEGRITY`
- `R2_PATH_SAFETY`
- `R3_PROJECT_PARITY`
- `R4_CONTEXT_SKILLS_READY`
- `R5_PROJECT_REDETECTED`
- `R6_REQUIRED_COMMANDS`
- `R7_STATE_RECONCILED`
- `R8_NEXT_TASK_ACTIONABLE`
- `R9_CONTINUATION_EXECUTED`
- `R10_CONTINUATION_VERIFIED`

Source entries MUST be `PASS` before delivery. Receiver entries begin `PENDING`; every
required receiver entry becomes `PASS` only with a receipt. `R9` and `R10` distinguish a
verified transfer from one that actually resumed development. Handoff completion never
implies completion of the whole project.
