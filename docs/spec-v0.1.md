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
4. The factory creates an isolated git worktree for the issue.
5. One implementer thread writes and fixes the change. Caps: **3 implement passes**, **10 review passes**.
6. The repository build and tests run. A failure goes back to the implementer.
7. Four fresh-context reviewers run independently: `correctness`, `security`, `architecture`, `quality`.
8. An independent risk check rates the change low, medium, or high.
9. A human approves the merge (`T3.ask` or a forge review). Verified low-risk auto-merge exists, and it is **off by default**.

## Pluggable forge layer

Workers and stages stay forge-neutral. They talk about issues and change requests, not one host.

`forges/` adapts that contract:

- **GitHub:** `gh`, pull requests, GitHub Actions.
- **GitLab:** `glab` or the REST API, merge requests, GitLab CI.

The same factory can run against either forge.

## Hard guardrails

These rules live outside the LLM:

- Branch protection on `main`.
- CI and reviews tied to the current commit. New pushes drop stale approvals.
- Reviewers and the risk assessor get no write or merge secrets.
- Any edit to factory config, CI, hooks, or scripts fails until a human adds `factory-change-approved`.

## Non-goals for v0.1

- Unreviewed autonomous merges of medium-risk or high-risk work.
- A bespoke state database. The forge is the database.
- Duplicate prompts across runtimes.
