# Gungnir

A pragmatic software factory: one persistent implementer, four independent fresh-context reviewers, a separate risk check, and auto-merge only for small, low-risk changes. Prompts live in one place (`workers/`, `stages/`, `skills/`). The same factory plugs into **GitHub** or **GitLab**.

Design summary: [docs/spec-v0.1.md](docs/spec-v0.1.md).

Gungnir is an [Open Factory Spec](https://github.com/warpdotdev/open-factory-spec) **v0.2.0** Factory that encodes Bruno Bossola's [RossumWorks](https://github.com/MeterianHQ/rossumworks) workflow. The recommended local runtime is [T3 Code](https://github.com/pingdotgg/t3code) workflows. Rules that must not depend on an LLM are enforced by forge branch protection and CI.

## Architecture

```mermaid
flowchart TD
    A["Issue labeled factory"] --> T["Triage"]
    T -->|small, well-scoped| I
    T -->|larger work| S["Spec"]
    T -->|ambiguous or blocked| B["Blocked: ask a human"]
    S --> G1{"Human gate: spec approved?"}
    G1 -->|revise| S
    G1 -->|approved| I
    G1 -->|reject| B
    subgraph L["Delivery loop (one persistent implementer, isolated worktree)"]
        I["Implement / fix"] --> C["Build and test"]
        C -->|failed, fewer than 3 tries| I
        C -->|passed| R["Four fresh reviewers: correctness, security, architecture, quality"]
        R -->|rejected, fewer than 10 review passes| I
        R -->|all four approved| K["Risk check"]
    end
    C -->|failed 3 times| B
    R -->|review limit reached| B
    K --> M{"Low risk and small, CI green,<br/>no protected paths?"}
    M -->|yes and auto-merge enabled| AM["Merge"]
    M -->|no| G2{"Human approval gate"}
    G2 -->|approved| AM
    G2 -->|reject| B
    AM --> F["Forge branch protection:<br/>required CI + fresh approval"]
```

The forge layer (`forges/`) talks to GitHub with `gh` and to GitLab with `glab` or the REST API. Workers and stages stay forge-neutral: they say "pull request or merge request", not one host.

## Layout

```text
docs/spec-v0.1.md                         Short v0.1 design summary
factory.yaml                              OFS v0.2.0 manifest and blueprint
stages/                                   Stage prompts referenced by the blueprint
workers/*/worker.md                       Foreman, implementer, four reviewers, risk assessor
skills/repo-build/SKILL.md                Build/test commands (this repo, Rust, Java)
automations/                              Intake on the factory label; weekday review digest
forges/                                   GitHub and GitLab adapters used by the T3 runtime
runtimes/t3/gungnir-factory.ts            Durable T3 workflow (reads prompts from disk)
.github/workflows/factory-ci.yml          GitHub CI + protected-path approval check
.gitlab-ci.yml                            GitLab CI + protected-path approval check
scripts/check-protected-paths.sh          Works in GitHub Actions and GitLab CI
scripts/github/setup-branch-protection.sh
scripts/gitlab/setup-branch-protection.sh
scripts/validate-factory.py               Validates against the OFS v0.2.0 schemas
schemas/open-factory-spec/                Vendored OFS v0.2.0 JSON Schemas
```

## Quickstart: T3 Code workflows

This is the recommended local runtime. Workflows are a Labs feature in T3 Code.

1. Copy this Factory into the repository the factory should work on, or keep it here and point `repoPath` at the target repo.
2. Edit `skills/repo-build/SKILL.md` with that repository's build and test commands.
3. Enable T3 workflows, then point the server at the runtime folder:

```sh
export T3CODE_WORKFLOWS=/path/to/gungnir/runtimes/t3
```

4. Authenticate the forge CLI (`gh auth login` or `glab auth login`).
5. Label an issue `factory` and start a run:

```sh
t3 workflow start gungnir-factory \
  --input '{"issue":12,"repoPath":"/path/to/repo","forge":"github"}' \
  --key 'issue/12/'
```

Use `"forge":"gitlab"` for GitLab. Optional fields: `factoryRoot`, `repo`, `baseBranch`, `autoMergeLowRisk`. Per-role models use environment variables such as `GUNGNIR_MODEL_IMPLEMENTER` and `GUNGNIR_PROVIDER_REVIEWER_SECURITY`.

The workflow creates an isolated git worktree per issue, reuses one implementer thread across fixes (hard cap: 3 implement passes, 10 review passes), runs a deterministic build, then four fresh reviewer threads and a risk assessor. Merge happens only after `T3.ask` approval, or automatically when `autoMergeLowRisk` is true **and** the change is verified low-risk **and** CI is green.

## Quickstart: Open Factory Spec

Load this Factory into a runtime that supports OFS v0.2.0, such as Warp Factories. The runtime runs the blueprint, the automations, and the scorers. Keep the forge guardrails below: blueprint transitions and gates are judged by the orchestrating worker.

1. Set `repositories` in `factory.yaml` to your repository. If you list both `github` and `gitlab` in `codeForges`, every repository (and hook repository) must declare `codeForge`.
2. Give the runtime the secret `FACTORY_PR_TOKEN`: a token that can push branches and open change requests, but cannot merge or change settings.
3. Create the `factory` label and the `factory-change-approved` label.
4. Enable branch protection for your forge (see below).
5. Add the `factory` label to an issue.

## GitHub

- CI: `.github/workflows/factory-ci.yml` runs checks and `factory-change-approval` on pull requests.
- Branch protection: `scripts/github/setup-branch-protection.sh fmalhe/gungnir`
- Intake: label a GitHub issue `factory`. The `factory-intake` automation listens for `issue_labeled`.
- Token: `gh` for the T3 runtime; a fine-scoped `FACTORY_PR_TOKEN` for OFS workers.

## GitLab

- CI: `.gitlab-ci.yml` runs the same checks on merge requests and on the default branch. `factory-change-approval` reads `CI_MERGE_REQUEST_LABELS`.
- Branch protection: `scripts/gitlab/setup-branch-protection.sh group/project`  
  Uses `glab api` to protect `main`, require a successful pipeline, reset approvals on new commits, and require approval. Approval rules need GitLab Premium; the script still protects the branch and the pipeline gate on Community Edition.
- Intake: label a GitLab issue `factory`. Point a GitLab issue webhook or your OFS runtime at the same label.
- Token: `glab` or `GITLAB_TOKEN` for the T3 runtime.

`scripts/check-protected-paths.sh` auto-detects `GITHUB_ACTIONS` vs `GITLAB_CI`, or takes `--forge github|gitlab`.

## Adopt Gungnir in an existing repository

1. Copy `factory.yaml`, `workers/`, `stages/`, `automations/`, `skills/`, `scorers/`, `runners/`, `hooks/`, `scripts/`, `forges/`, and `runtimes/` into the target repository (or keep Gungnir as the factory repo and set `repositories` to the targets).
2. Set `factory.yaml` `repositories` and `hooks[].repository` to the target. Update `codeForge` if the target is on GitLab.
3. Put the real build commands in `skills/repo-build/SKILL.md` **and** in the CI "Repository tests" step.
4. Enable the matching CI file and branch-protection script.

### Rust

`skills/repo-build/SKILL.md` already lists:

```sh
cargo fmt --check
cargo clippy --all-targets -- -D warnings
cargo test
```

GitHub: replace the `Repository tests` step with `run: cargo test`.  
GitLab: replace the placeholder `echo` in `.gitlab-ci.yml` with `cargo test` and use a Rust image, or install the toolchain in `before_script`.

### Java

```sh
./mvnw verify
```

GitHub: replace the `Repository tests` step with `run: ./mvnw verify` and add `actions/setup-java` before it.  
GitLab: use a Maven image and run `./mvnw verify`.

## Deterministic gates vs. LLM-judged gates

| Rule | In the Factory | Enforced outside the LLM |
| --- | --- | --- |
| CI must pass on the current commit | merge stage | GitHub required checks / GitLab "pipelines must succeed" |
| Reviews must match the current commit | reviewer prompts record the commit | GitHub `dismiss_stale_reviews` / GitLab `reset_approvals_on_push` |
| Factory config, CI, or guardrail changes need a human | risk assessor sets `human_required` | `factory-change-approval` fails until a human adds `factory-change-approved` |
| Workers cannot merge or push to main | worker prompts, hook guard | Factory token without merge rights |

Retry limits (3 implement passes, 10 review passes) are enforced in the T3 workflow and written as transition conditions in the OFS blueprint.

## Validate

```sh
python3 -m pip install pyyaml jsonschema referencing
python3 scripts/validate-factory.py . --schemas schemas/open-factory-spec
bash scripts/test-guardrails.sh
node scripts/check-typescript.mjs
```

## Credits and license

MIT. The workflow, the reviewer prompts, and the risk prompt are adapted from [RossumWorks](https://github.com/MeterianHQ/rossumworks) by Bruno Bossola (MIT, Copyright (c) 2026 Bruno Bossola). The Factory format follows the [Open Factory Spec](https://github.com/warpdotdev/open-factory-spec) v0.2.0 (MIT, Copyright (c) 2026 Warp). See [LICENSE](LICENSE).
