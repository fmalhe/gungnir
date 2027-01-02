# T3 Code runtime

This directory provides two durable T3 Code workflows that share the same prompts (`workers/*/worker.md`, `stages/*.md`, `skills/*/SKILL.md`) and helpers (`lib/`):

- `gungnir-factory.ts` (`gungnir-factory`): full delivery-through-merge pipeline (persistent implementer, four independent fresh-context reviewers, risk assessor, and merge gates). Supports opt-in deferred polish via `deferredPolish: true`.
- `gungnir-lite.ts` (`gungnir-lite`): lightweight workflow that keeps linting, OpenRewrite, Checkstyle, and architecture rules out of the fast inner implementation loop, then applies them in a dedicated bounded polish loop (default: **3 passes**) using only whatever tools and instruction files (`rewrite.yml`, `checkstyle.xml`, `AGENTS.md`, etc.) already exist in the target repository.

T3 ignores subfolders when it scans the workflows directory, so helper modules live in `lib/` and the shared Docker Sandbox wrapper lives in `sandbox/`.

## Quickstart: `gungnir-lite` (fast implement -> deferred polish loop)

`gungnir-lite` supports three modes in one workflow (specify `prompt`, `issue`, or `mode: "polish"`):

1. **Prompt-driven** (fast implement + unit tests -> 2-3 polish passes on a `task/<slug>` branch):
   ```sh
   t3 workflow start gungnir-lite \
     --input '{"prompt":"Add /api/status endpoint","repoPath":"/path/to/repo"}'
   ```
2. **Issue-driven** (reads GitHub/GitLab issue -> fast implement + tests -> polish passes -> pushes & opens/updates PR or MR, without the `factory` label check or 4-reviewer ceremony):
   ```sh
   t3 workflow start gungnir-lite \
     --input '{"issue":12,"repoPath":"/path/to/repo"}'
   ```
3. **Polish-only** (runs only the 2-3 pass auto-fix / linter / repo best-practices loop on an existing non-protected feature branch):
   ```sh
   t3 workflow start gungnir-lite \
     --input '{"mode":"polish","branch":"feat/my-branch","repoPath":"/path/to/repo","maxPolishPasses":3}'
   ```

What happens automatically on a Maven + OpenRewrite repo (detected from the trusted `baseRef`):
- **Phase 1 (fast loop):** runs `./mvnw test -Dcheckstyle.skip=true -Drewrite.skip=true -Dspotless.check.skip=true -Dpmd.skip=true -Dspotbugs.skip=true` so early iterations stay fast and lint-free.
- **Phase 2 (deferred polish, up to `maxPolishPasses`, default 3):** each pass runs deterministic auto-fix (`./mvnw test-compile rewrite:run` with lint-skip flags when `rewrite-maven-plugin` is declared in `pom.xml`, committing tracked auto-fixes safely), runs full verification (`./mvnw verify` — tests, Modulith, ArchUnit, Checkstyle, `rewrite:dryRun`), and invokes a focused polish agent only if verification failed or for a single conventions audit against base-ref instruction files (`AGENTS.md`, `CLAUDE.md`, `CONTRIBUTING.md`). It blocks rule/config tampering and stops early as soon as everything is green.

Gradle (`./gradlew test` -> `rewriteRun`/`spotlessApply` -> `./gradlew check`), Rust (`cargo test` -> `cargo fmt` -> `clippy`), and operator env overrides (`GUNGNIR_FAST_BUILD_CMD`, `GUNGNIR_POLISH_FIX_CMD`, `GUNGNIR_POLISH_VERIFY_CMD`, or `GUNGNIR_POLISH_FIX_CMD=none`) are supported the same way. `gungnir-lite` refuses to commit or push directly on `baseBranch`/`main`/`master`, and refuses to push or open a PR if `scripts/protected-paths.txt` files were modified.

## Recommended: One shared Docker Sandbox + T3 Code

Run the entire factory — workflow engine, implementer, deterministic builds, four fresh-context reviewers, risk assessor, and concurrent issue worktrees — inside **one single shared Docker Sandbox** microVM:

```sh
# 1. Create and bootstrap the shared factory sandbox (builds on top of standalone sandbox/t3-sandbox.sh)
runtimes/t3/sandbox/factory-sandbox.sh up \
  --name gungnir-factory \
  --repo /path/to/repo

# 2. Start the T3 server inside the sandbox by connecting T3 Code Desktop/Web/Phone to SSH host:
#      gungnir-factory.sbx   (project: /path/to/repo)
#    Or run a headless server from a terminal:
#      runtimes/t3/sandbox/factory-sandbox.sh serve --name gungnir-factory

# 3. Start a factory run from T3 Code's Workflows UI or from your host CLI:
runtimes/t3/sandbox/factory-sandbox.sh run-issue 12 \
  --name gungnir-factory \
  --repo /path/to/repo
```

What `factory-sandbox.sh` configures:
- Delegates sandbox creation, `sbx setup ssh`, `docker.io/sbx/t3code:latest`, sandbox-scoped host-proxied GitHub auth (`sbx secret set github --sandbox <name>`), and `--clone` isolation to the standalone [`sandbox/t3-sandbox.sh`](../../sandbox/t3-sandbox.sh) module (which also works completely without Gungnir).
- Mounts the host Gungnir repository **read-only** at `/opt/gungnir` in `--clone` / `--direct` modes (or stages a root-owned read-only copy at `/opt/gungnir` in `--mountless` mode) so nothing inside the microVM can mutate the host checkout.
- Sets `T3CODE_WORKFLOWS=/opt/gungnir/runtimes/t3` (preferred direct read-only load path), enables `"workflowsEnabled": true` in `~/.t3/userdata/settings.json`, and writes read-only `~/.t3/workflows/gungnir-factory.ts` and `~/.t3/workflows/gungnir-lite.ts` fallback loaders for SSH-launched T3 servers that do not inherit `T3CODE_WORKFLOWS`.
- Runs the implementer in `full-access` runtime mode inside the isolated microVM (overridable via `implementerRuntimeMode` / `GUNGNIR_IMPLEMENTER_RUNTIME_MODE`), while reviewers and the risk assessor remain read-only on detached-HEAD worktrees with post-run mutation verification.
- **Single-sandbox trust boundary:** The Docker Sandbox microVM isolates your host OS, host Docker daemon, and host working tree (`--clone`), and `/opt/gungnir:ro` protects your host Gungnir checkout. Because T3 and the implementer share one UID inside the single sandbox, forge branch protection, `pull_request_target`, `CODEOWNERS`, and human merge gates remain the authoritative enforcement boundary.

Other factory sandbox commands:

```sh
runtimes/t3/sandbox/factory-sandbox.sh serve --name gungnir-factory
runtimes/t3/sandbox/factory-sandbox.sh list --name gungnir-factory
runtimes/t3/sandbox/factory-sandbox.sh questions --name gungnir-factory
runtimes/t3/sandbox/factory-sandbox.sh status --name gungnir-factory
runtimes/t3/sandbox/factory-sandbox.sh sync-git --name gungnir-factory --repo /path/to/repo
runtimes/t3/sandbox/factory-sandbox.sh stop --name gungnir-factory
runtimes/t3/sandbox/factory-sandbox.sh rm --name gungnir-factory
```

## Direct host mode (without Docker Sandbox)

Point the host T3 server at this folder, register the project, and start a run:

```sh
export T3CODE_WORKFLOWS=/path/to/gungnir/runtimes/t3
t3 project add /path/to/repo

t3 workflow start gungnir-factory \
  --input '{"issue":12,"repoPath":"/path/to/repo","forge":"github"}' \
  --key 'issue/12/'
```

You can also run the workflow on a host T3 server while delegating agent threads to a linked T3 environment (`"environment": "<env-id>"` or `GUNGNIR_T3_ENVIRONMENT`) and/or delegating builds into a shared Docker Sandbox (`"sandbox": "gungnir-factory"` or `GUNGNIR_SANDBOX_NAME`). Note: host-side `sandbox` (`sbx-exec`) delegation requires a `--direct` bind-mounted sandbox so host-created git worktrees exist at the same path inside the sandbox; for `--clone` isolation, run the workflow inside the sandbox as shown above.

## Payload and environment options

Shared optional payload fields (`gungnir-factory` and `gungnir-lite`):
- `factoryRoot` (auto-resolved from `GUNGNIR_FACTORY_ROOT`, repo `factory.yaml`, or the loaded Gungnir tree such as `/opt/gungnir`)
- `repo`, `forge` (`github` | `gitlab`), `baseBranch`
- `maxPolishPasses` (1-5, default `3`; env `GUNGNIR_MAX_POLISH_PASSES`)
- `auditConventions` (default `true`; runs one conventions audit pass against base-ref `AGENTS.md`/`CLAUDE.md` when present; env `GUNGNIR_AUDIT_CONVENTIONS=false`)
- `models` (and env vars like `GUNGNIR_MODEL_IMPLEMENTER`, `GUNGNIR_MODEL_POLISHER`, `GUNGNIR_PROVIDER_REVIEWER_SECURITY`; `GUNGNIR_PROVIDER` defaults to `claudeAgent`)
- `sandbox` (shared sandbox name for host-side `sbx exec` build delegation on a `--direct` bind-mounted sandbox; env `GUNGNIR_SANDBOX_NAME`)
- `environment` (optional T3 linked environment ID; env `GUNGNIR_T3_ENVIRONMENT`)
- `implementerRuntimeMode` (`full-access` | `auto` | `auto-accept-edits` | `approval-required`; defaults to `full-access` only when running inside a sandbox or targeting a linked `environment`, and `auto-accept-edits` on bare host; bare-host payload escalation to `full-access` requires `GUNGNIR_ALLOW_HOST_FULL_ACCESS=true`; env `GUNGNIR_IMPLEMENTER_RUNTIME_MODE`)

Workflow-specific payload fields:
- `gungnir-factory`: `issue`, `autoMergeLowRisk` (default `false`), `deferredPolish` (default `false`; env `GUNGNIR_DEFERRED_POLISH=true`)
- `gungnir-lite`: `mode` (`prompt` | `issue` | `polish`), `prompt`, `issue`, `branch`, `maxBuildFailures` (1-10, default `3`), `push` (default `true` when `openPr` is true), `openPr` (default `true` in `issue` mode, `false` otherwise)

Operator-only command override environment variables (never accepted from JSON payloads):
- `GUNGNIR_BUILD_CMD`, `GUNGNIR_FAST_BUILD_CMD`, `GUNGNIR_POLISH_FIX_CMD` (set `none` to disable auto-fix), `GUNGNIR_POLISH_VERIFY_CMD`
