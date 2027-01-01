# T3 Code runtime

`gungnir-factory.ts` is a durable T3 Code workflow. It reads worker prompts from `workers/*/worker.md` and build commands from `skills/repo-build/SKILL.md`.

T3 ignores subfolders when it scans the workflows directory, so keep helpers in `lib/`. Point the server at this folder, or copy `gungnir-factory.ts` and `lib/` into `~/.t3/workflows/` together with a checkout that still has `forges/` two levels up. The supported layout is to set:

```sh
export T3CODE_WORKFLOWS=/path/to/gungnir/runtimes/t3
```

Then start a run:

```sh
t3 workflow start gungnir-factory \
  --input '{"issue":12,"repoPath":"/path/to/repo","forge":"github"}' \
  --key 'issue/12/'
```

Optional payload fields: `factoryRoot`, `repo`, `baseBranch`, `autoMergeLowRisk`. Per-role models: `GUNGNIR_MODEL_IMPLEMENTER`, `GUNGNIR_PROVIDER_REVIEWER_SECURITY`, and the same pattern for the other roles.
