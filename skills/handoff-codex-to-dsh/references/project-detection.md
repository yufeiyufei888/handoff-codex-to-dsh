# Project and Component Detection

Use this procedure to identify the bounded project, its independently runnable
components, and the commands that the receiving agent may propose or run. Detection is
read-only. Do not install dependencies, start services, or modify configuration during
this pass.

## Contents

- Detection output and bounded-root selection
- Workspace and component detection
- Package-manager and command selection
- Multi-component scope and detection gates

## Detection output

Produce one record per component:

```text
id, repository-relative path
kind and runtime
package manager and command matrix
evidence, confidence, and component dependencies
```

Keep unknown fields explicit. Never invent a conventional command merely to complete
the matrix.

## Phase 1: Bound the search

Choose the starting path in this priority order:

1. Explicit user-provided project path.
2. Validated `.agent-handoff/manifest.json` project path.
3. Source Codex session `cwd` that matches the current workspace.
4. The DSH-selected workspace directory.

Resolve the project root as the nearest ancestor containing a `.git` directory or file.
If there is no Git root, use the validated manifest root; otherwise use the selected
workspace and report that repository identity is unavailable.

Do not search a user profile, drive root, sibling repository, or unrelated workspace.
Do not cross a detected repository boundary unless the user or manifest explicitly
names a multi-repository workspace.

Exclude generated and dependency trees, including:

```text
.git, node_modules, vendor, .venv, venv, __pycache__, .next, .nuxt, .svelte-kit,
dist, build, out, target, coverage, .cache, .turbo, .nx, bin, obj
```

Exclusion is not permission-error suppression. When a directory that is inside the
bounded scan cannot be listed, record `path`, `operation`, and the OS error code in
`scan_findings`. Continue only to produce diagnostics. A normal export or receiver
Gate requires an empty findings list; fix the ACL/permissions or explicitly produce a
blocked diagnostic handoff. Never silently reinterpret an unreadable subtree as absent.

## Phase 2: Detect workspace topology

Inspect root-level coordination evidence before individual packages:

- `package.json` `workspaces` and `packageManager`;
- `pnpm-workspace.yaml`, `yarn.lock`, `package-lock.json`, `bun.lock`, `bun.lockb`;
- `turbo.json`, `nx.json`, `lerna.json`, or Rush configuration;
- Python, Cargo, or Go workspace/module definitions;
- `.sln`, Maven, or Gradle coordination files;
- Docker Compose files only as service-topology evidence, not as automatic authority
  to start containers.

Expand only workspace member patterns declared by a validated coordinator. Otherwise,
perform a bounded manifest search inside the project root with the exclusions above.

Record whether commands are intended to run from the workspace root or a component
directory. In monorepos, prefer root task-graph commands when the repository defines
them.

## Phase 3: Identify components

A manifest is stronger evidence than a directory name. Read the manifest before
classifying the component.

### Web and Node components

Use `package.json` plus framework or source evidence:

- Next.js: `next` dependency and `next.config.*` or Next scripts;
- Vite: `vite` dependency or `vite.config.*`;
- other web frameworks: dependency plus matching config or scripts;
- static site or Node backend: entry points plus matching assets or server scripts;
- fullstack: one manifest intentionally owns browser and server runtime.

Do not classify a package as frontend from `src/` or a framework-looking directory name
alone.

### Other runtimes

Use the closest authoritative manifest:

- Python: `pyproject.toml`, requirements, `Pipfile`, or a documented entry point;
- Rust/Go: `Cargo.toml`, `go.mod`, or a declared workspace member;
- Java/Kotlin/.NET: Maven, Gradle, `.sln`, `.csproj`, or `.fsproj` definitions;
- documentation and E2E: dedicated manifests/configs and scripts, not folder names alone.

### Cross-component relationships

Infer a relationship only from evidence such as:

- workspace dependencies, imports, or package references;
- proxy, rewrite, or Compose dependency configuration;
- documented startup order or E2E web-server/base-URL configuration.

Record the evidence and avoid guessing service ownership from ports alone.

## Phase 4: Select package manager

Choose a package manager per workspace or component in this priority order:

1. Exact current command recorded in the handoff and still supported by current files.
2. Manifest `packageManager` field or repository-pinned tool configuration.
3. A single lockfile in the applicable root.
4. Root `AGENTS.md` or maintained project documentation that agrees with the files.
5. Existing executable scripts or CI configuration.
6. Unknown; do not choose npm merely because `package.json` exists.

When multiple lockfiles exist, prefer the one in the governing workspace root and
report the conflict. Do not delete or regenerate lockfiles during detection.

On Windows, use the executable form required by the active shell, such as `npm.cmd` or
`npx.cmd`, while preserving the repository's selected package manager and script.
Pass executables and arguments as arrays. Command shims and working directories may
contain spaces; test that exact path instead of reconstructing a shell string.

## Command candidate priority

Resolve each command category independently. Higher entries outrank lower entries, but
current repository evidence always overrides a stale handoff claim.

1. **Current user instruction:** an exact command or restriction in the active request.
2. **Applicable AGENTS rule:** root-to-component instructions, with the most specific
   non-conflicting rule winning.
3. **Verified handoff command:** exact command, working directory, timestamp, and result;
   retain only if the referenced script/config still exists.
4. **Workspace orchestrator script:** root `package.json`, Makefile/task runner, Nx,
   Turbo, workspace tool, or maintained wrapper that owns the task graph.
5. **Component manifest script:** an exact script in the closest component manifest.
6. **Maintained CI or project documentation:** use when it agrees with installed
   manifests and lockfiles.
7. **Framework convention:** propose only as an unverified candidate and never run it
   without confirming package availability and scope.

For Node script names, prefer exact matches in this order:

| Category | Candidate script names |
| --- | --- |
| Development | `dev`, then documented `start`, `serve`, or component-specific wrapper |
| Build | `build`, then orchestrator-specific build target |
| Unit/integration test | documented test target, `test`, `test:unit`, `test:integration` |
| Lint | `lint`, then repository check target that explicitly includes lint |
| Type check | `typecheck`, `type-check`, `check:types`, then a documented `check` |
| E2E | `test:e2e`, `e2e`, or Playwright/Cypress wrapper declared by the project |
| Visual | `test:visual`, `visual`, screenshot workflow, or documented browser QA |

Do not assume `check` includes lint, types, and tests; inspect its definition.

## Command matrix rules

For every selected command record:

```text
category, component id, working directory
exact command and source line/field
last recorded outcome/timestamp and confidence
side effects and prerequisites
```

Represent the project root by omitting `cwd`; legacy `cwd: "."` is accepted only as an
input alias and is normalized away before signing. Every non-root working directory is
a safe project-relative path. Export must execute the receiver semantic preflight so a
hash-valid manifest cannot carry an unusable working directory.

Apply these constraints:

- Prefer commands that do not install, upgrade, deploy, publish, seed, reset, migrate,
  or delete data.
- Treat `pre*` and `post*` lifecycle hooks as part of a package-manager script's side
  effects and inspect them before execution.
- Do not run an implicit dependency installation.
- Separate build success from browser runtime, visual, accessibility, mobile, or
  production acceptance.
- Prefer component-scoped verification after a component-only change, then run the
  repository-required aggregate gate.
- If two valid commands disagree, keep both as candidates and report the decision
  required instead of silently choosing.

## Multi-component resume selection

Inventory all bounded components, then select the active component set using:

1. Files and component ids explicitly named in `CURRENT.md`.
2. Dirty files and touched-file evidence from the handoff.
3. The recorded stopping command and working directory.
4. Imports or dependencies required by the active change.
5. User wording in the current resume request.

Do not resume an unrelated component merely because its test is failing. Record it as
pre-existing or unknown unless the handoff shows it belongs to the active scope.

If frontend and backend must run together, record both commands, working directories,
startup order, expected health checks, and shutdown procedure. Starting either service
still belongs to the receiver execution gate, not detection.

## Detection gates

- **D0 Root:** pass when the boundary is explicit or supported by repository identity;
  stop broad search when multiple plausible roots remain.
- **D1 Topology:** reconcile coordinators and members; report unmatched patterns,
  nested repositories, and conflicting lockfiles.
- **D2 Components:** require manifest-backed classification and relative paths for
  active components; exclude low-confidence candidates from automatic resume.
- **D3 Command:** require an exact command or edit target, working directory, evidence,
  and understood side effects for the first resumed action.
- **D4 Scope:** require the chosen component set to match the handoff and current
  authority; an unrelated failure does not broaden scope.

Return the component inventory, command matrix, ambiguities, and gate results to the
receiver contract. Do not mark the project ready to resume until D0-D4 pass for the
first intended action.
