# T3 Code runtime

`gungnir-factory.ts` is a durable T3 Code workflow. It reads worker prompts from `workers/*/worker.md`, stage prompts from `stages/*.md`, and build commands from `skills/repo-build/SKILL.md`.

T3 ignores subfolders when it scans the workflows directory, so helper modules live in `lib/` and the shared Docker Sandbox wrapper lives in `sandbox/`.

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
- Sets `T3CODE_WORKFLOWS=/opt/gungnir/runtimes/t3` (preferred direct read-only load path), enables `"workflowsEnabled": true` in `~/.t3/userdata/settings.json`, and writes a read-only `~/.t3/workflows/gungnir-factory.ts` fallback loader for SSH-launched T3 servers that do not inherit `T3CODE_WORKFLOWS`.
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

Optional payload fields:
- `factoryRoot` (auto-resolved from `GUNGNIR_FACTORY_ROOT`, repo `factory.yaml`, or the loaded Gungnir tree such as `/opt/gungnir`)
- `repo`, `forge` (`github` | `gitlab`), `baseBranch`
- `autoMergeLowRisk` (default `false`)
- `models` (and env vars like `GUNGNIR_MODEL_IMPLEMENTER`, `GUNGNIR_PROVIDER_REVIEWER_SECURITY`; `GUNGNIR_PROVIDER` defaults to `claudeAgent`)
- `sandbox` (shared sandbox name for host-side `sbx exec` build delegation on a `--direct` bind-mounted sandbox; env `GUNGNIR_SANDBOX_NAME`)
- `environment` (optional T3 linked environment ID; env `GUNGNIR_T3_ENVIRONMENT`)
- `implementerRuntimeMode` (`full-access` | `auto` | `auto-accept-edits` | `approval-required`; defaults to `full-access` only when running inside a sandbox or targeting a linked `environment`, and `auto-accept-edits` on bare host; env `GUNGNIR_IMPLEMENTER_RUNTIME_MODE`)
