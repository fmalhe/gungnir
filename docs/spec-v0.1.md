# Gungnir v0.1 specification

Gungnir is a pragmatic software factory. Humans plan the work. The factory takes well-scoped issues, writes the change, checks it, and stops for a person when the risk is not clearly low.

## Purpose and philosophy

- **RossumWorks workflow.** One persistent implementer, four independent reviewers, a separate risk check, and hard caps on retries.
- **Open Factory Spec v0.2.0.** `factory.yaml`, `workers/`, `stages/`, and `skills/` are the single source of truth for prompts and roles.
- **T3 Code Workflows.** The local runtime runs that same tree as a durable, deterministic pipeline. Prompts are read from disk. They are not copied into the runtime.

## Core workflow

1. An issue gets the `factory` label.
2. Triage decides small, large, or unclear.
3. Large work gets a short spec and a human gate. Unclear work stops.
4. The factory isolates work on an issue branch (git worktree in T3; ephemeral runner in OFS).
5. One implementer thread writes and fixes the change. Caps: **3 build failures**, **10 review passes**.
6. The repository build and tests run. A failure goes back to the implementer.
7. Four fresh-context reviewers run independently: `correctness`, `security`, `architecture`, `quality`.
8. An independent risk check rates the change low, medium, or high.
9. A human approves the merge (`T3.ask`, OFS `human_approval`, or a forge review). Verified low-risk auto-merge is **off by default** everywhere.

## Runtime scope and parity (v0.1)

| Capability | OFS v0.2.0 Blueprint (`factory.yaml`) | T3 Local Runtime (`runtimes/t3/`) |
| --- | --- | --- |
| Issue intake (`factory` label) | Event-driven (`automations/factory-intake`) | Manual CLI trigger (verifies `factory` label) |
| Triage & Spec + `spec_approval` gate | Implemented (`foreman`) | **Deferred to v0.2** (human invoking T3 acts as triage/spec gate) |
| Implement + build + 4 reviews + risk | Implemented (`foreman` drives reviews/risk; `implementer` owns `implement-build`) | Implemented (persistent `implementer`, detached-HEAD review/risk worktrees) |
| Low-risk auto-merge default | **OFF** (unconditional `human_approval`; workers never merge in v0.1) | **OFF** (opt-in via `autoMergeLowRisk: true` + `--mode low-risk-automerge`) |
| Execution isolation | Ephemeral OFS runner (`runners/linux-standard.yaml`) | **Shared Docker Sandbox (`sbx` + `t3code` mixin)** with `:ro` `/opt/gungnir` factory mount and `--clone` repo isolation; bare-host mode remains available for trusted workstations |

> **Security Boundary:** For local T3 execution, prefer the shared Docker Sandbox (`runtimes/t3/sandbox/factory-sandbox.sh`, layered on standalone `sandbox/t3-sandbox.sh`) so agent threads and builds run inside an isolated microVM with host-proxied credentials and a read-only `/opt/gungnir` mount. Bare-host execution runs `runRepoBuild` and agent threads directly on the host — use it only on trusted workstations and **never** on untrusted external fork PRs.

## Pluggable forge layer

Workers and stages stay forge-neutral. They talk about issues and change requests, not one host.

`forges/` adapts that contract:

- **GitHub:** `gh`, pull requests, GitHub Actions (`factory-ci.yml` + trusted `pull_request_target` `factory-change-approval.yml` + `.github/CODEOWNERS`).
- **GitLab:** `glab` or the REST API (tokens passed over `curl --config -` stdin), merge requests, GitLab CI.

The same factory can run against either forge. On **GitLab Community Edition**, approval rules, stale-approval resets, CODEOWNERS enforcement, and Pipeline Execution Policies are unavailable; `scripts/gitlab/setup-branch-protection.sh` fails loudly unless `--allow-ce-degraded` is explicitly passed.

## Hard guardrails

These rules live outside the LLM:

- Branch protection on `main` (`--mode strict` default; `--mode low-risk-automerge` opt-in).
- CI and reviews tied to the current commit (SHA-pinned merges in T3; stale approvals dismissed on new pushes).
- Reviewers and the risk assessor get no write or merge secrets in OFS, and run against detached-HEAD review worktrees with post-run mutation verification in T3.
- Any edit to a canonical protected path in `scripts/protected-paths.txt` fails until a human maintainer adds `factory-change-approved` (and CODEOWNERS review passes on GitHub).

## Non-goals for v0.1

- Unreviewed autonomous merges of medium-risk or high-risk work.
- Autonomous OFS worker merges (deferred to a separate non-LLM forge app in v0.2).
- Per-stage ephemeral microVMs in T3 (v0.1 shares one Docker Sandbox across the factory with per-issue/per-reviewer git worktrees and a read-only `/opt/gungnir` mount).
- A bespoke state database. The forge is the database.
- Duplicate prompts or duplicate protected-path lists across runtimes.
