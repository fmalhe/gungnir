# T3 Code runtime

`gungnir-factory.ts` is a durable T3 Code workflow. It reads worker prompts from `workers/*/worker.md` and build commands from `skills/repo-build/SKILL.md`.

T3 ignores subfolders when it scans the workflows directory, so keep helpers in `lib/`. Point the server at this folder, or copy `gungnir-factory.ts` and `lib/` into `~/.t3/workflows/` together with a checkout that still has `forges/` two levels up. The supported layout is to set:

```sh
export T3CODE_WORKFLOWS=/path/to/gungnir/runtimes/t3
t3 project add /path/to/repo
```

Ensure the registered project (or T3 server settings) has a default model configured, or supply model overrides in the payload or environment. Then start a run:

```sh
t3 workflow start gungnir-factory \
  --input '{"issue":12,"repoPath":"/path/to/repo","forge":"github"}' \
  --key 'issue/12/'
```

Optional payload fields: `factoryRoot`, `repo`, `baseBranch`, `autoMergeLowRisk` (default `false`), `models`. Per-role models also accept environment variables such as `GUNGNIR_MODEL_IMPLEMENTER`, `GUNGNIR_PROVIDER_REVIEWER_SECURITY` (T3 provider instance IDs like `claudeAgent` or `codex`; `GUNGNIR_PROVIDER` defaults to `claudeAgent`), and the same pattern for the other roles.

In v0.1, this workflow runs the delivery-through-merge pipeline on human-triaged `factory`-labeled issues directly on the host (secret-stripped builds, `existing_worktree` isolation on the registered project, detached-HEAD review worktrees, and `T3.store`-backed restart-safe cleanup). Triage/spec stages and OCI container sandboxing are scheduled for v0.2.
