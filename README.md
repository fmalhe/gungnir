# Gungnir

A pragmatic software factory: one persistent implementer, four independent fresh-context reviewers, a separate risk check, and human merge gating by default (with opt-in low-risk auto-merge). Prompts live in one place (`workers/`, `stages/`, `skills/`), and protected paths live in one canonical manifest (`scripts/protected-paths.txt`). The same factory plugs into **GitHub** or **GitLab**.

Design summary: [docs/spec-v0.1.md](docs/spec-v0.1.md).

Gungnir is an [Open Factory Spec](https://github.com/warpdotdev/open-factory-spec) **v0.2.0** Factory that encodes Bruno Bossola's [RossumWorks](https://github.com/MeterianHQ/rossumworks) workflow. The recommended local runtime is [T3 Code](https://github.com/pingdotgg/t3code) workflows. Rules that must not depend on an LLM are enforced by forge branch protection, `CODEOWNERS`, and CI.

## Architecture

```mermaid
flowchart TD
    A["Issue labeled factory"] --> T["Triage (OFS)"]
    T -->|small, well-scoped| I
    T -->|larger work| S["Spec (OFS)"]
    T -->|ambiguous or blocked| B["Blocked: ask a human"]
    S --> G1{"Human gate: spec approved?"}
    G1 -->|revise| S
    G1 -->|approved| I
    G1 -->|reject| B
    subgraph L["Implement & build (implementer)"]
        I["Implement / fix"] --> C["Build and test"]
        C -->|failed, < 3 build failures| I
    end
    C -->|3+ build failures| B
    C -->|passed| R["Four fresh reviewers (foreman / T3): correctness, security, architecture, quality"]
    R -->|rejected, < 10 review passes| I
    R -->|10+ review passes| B
    R -->|all four approved| K["Risk check"]
    K --> M{"Low risk, small, CI green,<br/>no protected paths/binaries/issue edits?"}
    M -->|yes and autoMergeLowRisk=true in T3| AM["SHA-pinned merge"]
    M -->|otherwise (default)| G2{"Human approval gate"}
    G2 -->|approved| AM
    G2 -->|reject| B
    AM --> F["Forge branch protection & CODEOWNERS:<br/>required CI + fresh approval"]
```

The forge layer (`forges/`) talks to GitHub with `gh` and to GitLab with `glab` or the REST API. Workers and stages stay forge-neutral: they say "pull request or merge request", not one host.

## Layout

```text
docs/spec-v0.1.md                         v0.1 design summary & runtime parity table
factory.yaml                              OFS v0.2.0 manifest and blueprint
stages/                                   Stage prompts referenced by the blueprint
workers/*/worker.md                       Foreman, implementer, four reviewers, risk assessor
skills/repo-build/SKILL.md                Build/test commands (this repo, Rust, Java)
skills/repo-polish/SKILL.md               Deferred lint, OpenRewrite, and repo best-practices skill
automations/                              Intake on the factory label; weekday review digest
scorers/                                  Post-run rubrics (risk accuracy, scope adherence)
runners/linux-standard.yaml               Linux sandbox image & toolchain setup
hooks/cursor/                             Pre-shell guardrail hook (reads protected-paths.txt)
forges/                                   GitHub and GitLab adapters used by the T3 runtime
sandbox/                                  Standalone Docker Sandbox + T3 Code setup (no factory required)
runtimes/t3/gungnir-factory.ts            Durable T3 workflow (delivery-through-merge, opt-in deferred polish)
runtimes/t3/gungnir-lite.ts               Lightweight T3 workflow (fast implement -> 2-3 pass deferred polish)
runtimes/t3/sandbox/factory-sandbox.sh    Shared Docker Sandbox wrapper for the whole factory
.github/CODEOWNERS                        Code Owners mirroring scripts/protected-paths.txt
.github/workflows/factory-ci.yml          GitHub CI checks (PR & main)
.github/workflows/factory-change-approval.yml  Tamper-resistant pull_request_target approval gate
.gitlab-ci.yml                            GitLab CI checks + protected-path gate
scripts/protected-paths.txt               Single canonical protected-path manifest
scripts/check-protected-paths.sh          Works in GitHub Actions and GitLab CI
scripts/github/setup-branch-protection.sh Strict & opt-in low-risk-automerge modes
scripts/gitlab/setup-branch-protection.sh Strict, low-risk-automerge & explicit CE degraded flag
scripts/validate-factory.py               Validates against the OFS v0.2.0 schemas
scripts/check-typescript.mjs              Node >= 22.18 TS syntax + module load check
scripts/test-guardrails.sh                Protected-path, CODEOWNERS & hook adversarial tests
scripts/test-sandbox.sh                   Standalone & factory Docker Sandbox CLI tests
scripts/test-runtime.mjs                  Node unit tests for forges & T3 runtime helpers
schemas/open-factory-spec/                Vendored OFS v0.2.0 JSON Schemas
```

## Quickstart: Standalone Docker Sandbox + T3 Code (no factory required)

Want an isolated [Docker Sandbox](https://docs.docker.com/sandboxes-cli/) microVM wired to [T3 Code](https://github.com/pingdotgg/t3code) **without** using Gungnir's factory workflow? Use the self-contained [`sandbox/`](sandbox/README.md) module on any repository:

```sh
sandbox/t3-sandbox.sh up --name my-repo --workspace /path/to/my-repo
```

This configures `sbx setup ssh`, uses `--clone` mode by default so your host working tree stays untouched, installs `docker.io/sbx/t3code:latest`, configures host-proxied GitHub auth if `gh` is logged in, and starts the sandbox detached. Then in T3 Code: **Settings → Environments → Add environment → SSH → `my-repo.sbx`**. See [sandbox/README.md](sandbox/README.md) for `--agent codex`, `--direct`, `--mountless`, extra read-only mounts, and declarative `sandbox/sbxenv.yaml`.

## Quickstart: Gungnir Factory on a shared Docker Sandbox + T3 Code

The recommended way to run Gungnir locally is inside **one single shared Docker Sandbox** connected to T3 Code over SSH. Every stage of the factory — the durable T3 workflow engine, the persistent implementer, deterministic builds, all four fresh-context reviewers, the risk assessor, and concurrent issue worktrees — shares that one isolated microVM. The microVM isolates your host OS, host Docker daemon, and host working tree (`--clone` mode), and mounts the host Gungnir tree **read-only** at `/opt/gungnir` (in `--clone`/`--direct` modes) so nothing inside the sandbox can mutate your host checkout. Because T3 and the implementer share one UID inside the single sandbox, forge branch protection, `pull_request_target`, `CODEOWNERS`, and human merge gates remain the authoritative enforcement boundary.

1. Prerequisite: install and sign in to [Docker Sandboxes (`sbx` >= 0.37.0)](https://docs.docker.com/sandboxes-cli/install/) and authenticate your forge CLI (`gh auth login` or `glab auth login`) plus your model provider (`sbx secret set anthropic`, `sbx secret set openai`, or OAuth login inside the sandbox).
2. Provision the shared factory sandbox (builds on top of `sandbox/t3-sandbox.sh`):

```sh
runtimes/t3/sandbox/factory-sandbox.sh up \
  --name gungnir-factory \
  --repo /path/to/repo
```

3. Start the T3 server inside the shared sandbox by connecting T3 Code Desktop/Web/Phone:
   - **Settings → Environments → Add environment → SSH** → host **`gungnir-factory.sbx`**
   - Open the project at `/path/to/repo` on `gungnir-factory.sbx` to watch live threads, follow Workflows, and answer merge approval prompts.
   - *(Headless alternative without T3 Desktop: run `runtimes/t3/sandbox/factory-sandbox.sh serve --name gungnir-factory` in a terminal.)*
4. Label a triaged issue `factory` and start a run from T3 Code's Workflows UI or from your host CLI:

```sh
runtimes/t3/sandbox/factory-sandbox.sh run-issue 12 \
  --name gungnir-factory \
  --repo /path/to/repo
```

<details>
<summary>Alternative: run T3 workflows directly on the host (no Docker Sandbox)</summary>

> **Host Security Boundary:** Running T3 directly on the host executes builds and agent threads without microVM sandboxing — run bare-host mode only on trusted developer workstations or dedicated runners, never on untrusted external fork PRs.

1. Copy this Factory into the target repository, or keep it here and point `repoPath` at the target repo.
2. Edit `skills/repo-build/SKILL.md` with that repository's build and test commands (or set `GUNGNIR_BUILD_CMD`).
3. Enable T3 workflows (`Settings -> Labs -> Workflows`, or `"workflowsEnabled": true` in `~/.t3/userdata/settings.json`), register the target repository as a T3 project, and point the server at the runtime folder:

```sh
export T3CODE_WORKFLOWS=/path/to/gungnir/runtimes/t3
t3 project add /path/to/repo
```

4. Authenticate the forge CLI (`gh auth login` or `glab auth login`), label a triaged issue `factory`, and start a run:

```sh
t3 workflow start gungnir-factory \
  --input '{"issue":12,"repoPath":"/path/to/repo","forge":"github"}' \
  --key 'issue/12/'
```

</details>

Use `"forge":"gitlab"` for GitLab. Optional fields: `factoryRoot`, `repo`, `baseBranch`, `autoMergeLowRisk` (default `false`), `deferredPolish` (default `false`, runs fast unit tests during implementation and a bounded 2-3 pass OpenRewrite/lint/best-practices loop before reviewers), `maxPolishPasses` (1-5, default `3`), `models`, `sandbox` (shared sandbox name for host-orchestrated `sbx exec` builds — requires a `--direct` bind-mounted sandbox), `environment` (optional T3 linked environment ID), and `implementerRuntimeMode` (defaults to `"full-access"` only when running inside a sandbox or targeting a linked `environment`, and `"auto-accept-edits"` on bare host). Per-role models also accept environment variables such as `GUNGNIR_MODEL_IMPLEMENTER`, `GUNGNIR_MODEL_POLISHER`, and `GUNGNIR_PROVIDER_REVIEWER_SECURITY` (using T3 provider instance IDs such as `claudeAgent` or `codex`; `GUNGNIR_PROVIDER` defaults to `claudeAgent`). For a simpler workflow without the 4-reviewer ceremony (prompt, issue, or polish-only modes), see [`gungnir-lite`](runtimes/t3/README.md#quickstart-gungnir-lite-fast-implement---deferred-polish-loop).

The workflow creates an isolated git worktree per issue (attached to the registered T3 project via `existing_worktree` and tracked in `T3.store` for restart-safe cleanup), reuses one implementer thread across fixes (hard caps: **3 build failures**, **10 review passes**), runs a secret-stripped deterministic build from the trusted `SKILL.md`, runs four fresh reviewers and a risk assessor against detached-HEAD worktrees with mutation checks, posts a verification summary to the PR/MR, and re-verifies head SHA, issue edits, CI status, and approval labels right before a SHA-pinned merge. If strict branch protection still requires a forge-side human approval, T3 returns `{ outcome: "awaiting-forge-approval" }` cleanly.

## Quickstart: Open Factory Spec (v0.2.0)

Load this Factory into a runtime that supports OFS v0.2.0, such as Warp Factories. The runtime runs the blueprint (`triage`, `spec`, `implement-build`, four independent `review-*` stages, `assess-risk`, `merge`, `report`, `blocked`), the automations, and the scorers. In OFS v0.1, `gates.human_approval` is unconditional by default and workers never merge PRs/MRs directly.

1. Set `repositories` in `factory.yaml` to your repository. If you list both `github` and `gitlab` in `codeForges`, every repository (and hook repository) must declare `codeForge`.
2. Give the runtime the secret `FACTORY_PR_TOKEN`: a token that can push branches, open/update change requests, and post comments, but cannot merge or change settings.
3. Create the `factory` label and the `factory-change-approved` label.
4. Enable branch protection for your forge (see below).
5. Add the `factory` label to an issue.

## GitHub

- CI checks: `.github/workflows/factory-ci.yml` runs `checks` on pull requests and `main` (Node 22+).
- Tamper-resistant approval gate: `.github/workflows/factory-change-approval.yml` runs on `pull_request_target` **from `main`** without checking out PR code, verifies changed/renamed files via the GitHub API against `scripts/protected-paths.txt`, and verifies that `factory-change-approved` was applied by a human `User` with `admin`/`maintain` permission (excluding optional `vars.FACTORY_BOT_LOGINS`). On **public** repositories, GitHub blocks `pull_request_target` by default unless allowed by a repository Actions event policy (`Settings -> Actions -> Policies`); `scripts/github/setup-branch-protection.sh` configures paired event policies allowing `pull_request_target` only for `.github/workflows/factory-change-approval.yml` while keeping it blocked on all other workflows.
- Code Owners: `.github/CODEOWNERS` mirrors `scripts/protected-paths.txt`. Update `@fmalhe` to your own maintainers before adopting.
- Branch protection & Actions event policies:
  - Strict default (every PR needs 1 human forge approval + CODEOWNERS):  
    `scripts/github/setup-branch-protection.sh --mode strict fmalhe/gungnir`
  - Opt-in low-risk auto-merge (non-protected PRs can merge on green CI; protected paths still require CODEOWNERS approval + `factory-change-approval`):  
    `scripts/github/setup-branch-protection.sh --mode low-risk-automerge fmalhe/gungnir`
- Token: `gh` for the T3 runtime; a separate non-merging bot/App `FACTORY_PR_TOKEN` for OFS workers (GitHub forbids self-approval).

## GitLab

- CI: `.gitlab-ci.yml` runs `checks` and `factory-change-approval` (`CI_MERGE_REQUEST_LABELS`).
- Branch protection:
  - Strict default (Premium/Ultimate): `scripts/gitlab/setup-branch-protection.sh --mode strict group/project`
  - Opt-in low-risk auto-merge: `scripts/gitlab/setup-branch-protection.sh --mode low-risk-automerge group/project`
  - **Community Edition (CE) honesty:** GitLab CE lacks MR approval rules, `reset_approvals_on_push`, `CODEOWNERS` enforcement, and Pipeline Execution Policies, and MR pipelines do not re-trigger on label add/remove. The script **fails loudly** on CE unless you pass `--allow-ce-degraded`, which requires keeping `FACTORY_PR_TOKEN` at Developer role (`30`), `main` at Maintainer-only merge (`40`), and `autoMergeLowRisk=false` so human Maintainer merge remains the authoritative gate.
- On GitLab Premium/Ultimate, pair `.gitlab-ci.yml` with Pipeline Execution Policies / Compliance Pipelines and `CODEOWNERS` so an MR cannot weaken its own pipeline definition.
- Token: `glab` or `GITLAB_TOKEN` / `CI_JOB_TOKEN` (sent via `curl --config -` stdin, never CLI argv) for the T3 runtime.

`scripts/check-protected-paths.sh` auto-detects `GITHUB_ACTIONS` vs `GITLAB_CI`, or takes `--forge github|gitlab`.

## Adopt Gungnir in an existing repository

1. Copy `factory.yaml`, `workers/`, `stages/`, `automations/`, `skills/`, `scorers/`, `runners/`, `hooks/`, `scripts/`, `forges/`, `runtimes/`, and `.github/CODEOWNERS` into the target repository (or keep Gungnir as the factory repo and set `repositories` to the targets).
2. Set `factory.yaml` `repositories` and `hooks[].repository` to the target, and update `.github/CODEOWNERS` owners. Update `codeForge` if the target is on GitLab.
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
| CI must pass on the current commit | merge stage & T3 pre-merge check | GitHub required checks / GitLab "pipelines must succeed" |
| Reviews must match the current commit | reviewer prompts & T3 SHA-pinned merge | GitHub `dismiss_stale_reviews` / GitLab `reset_approvals_on_push` |
| Protected path changes need a human | risk assessor & `scripts/protected-paths.txt` | Trusted `pull_request_target` `factory-change-approval` (maintainer actor check) + `.github/CODEOWNERS` |
| Workers cannot merge or push to main | worker prompts, fail-closed hook guard | Factory token without merge rights + protected `main` |

Retry limits (**3 build failures**, **10 review passes**) are enforced deterministically in the T3 workflow and written as explicit transition conditions in the OFS blueprint.

## Validate

```sh
python3 -m pip install pyyaml jsonschema referencing
python3 scripts/validate-factory.py . --schemas schemas/open-factory-spec
bash scripts/test-guardrails.sh
bash scripts/test-sandbox.sh
node scripts/check-typescript.mjs
node --test scripts/test-runtime.mjs
```

## Credits and license

MIT. The workflow, the reviewer prompts, and the risk prompt are adapted from [RossumWorks](https://github.com/MeterianHQ/rossumworks) by Bruno Bossola (MIT, Copyright (c) 2026 Bruno Bossola). The Factory format follows the [Open Factory Spec](https://github.com/warpdotdev/open-factory-spec) v0.2.0 (MIT, Copyright (c) 2026 Warp). See [LICENSE](LICENSE).
