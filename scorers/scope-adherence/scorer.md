---
name: Scope Adherence
description: Evaluates whether the implement stage changed only what the issue needs.
stages:
  - implement
labels:
  - value: in_scope
    score: 1.0
    description: The diff and the tests address the issue and its acceptance criteria, with no unrelated changes.
  - value: minor_drift
    score: 0.5
    description: The issue is addressed, but the diff also moves, rewrites, or reformats text or code that the issue does not need.
  - value: out_of_scope
    score: 0.0
    description: The change misses an acceptance criterion, or it changes factory configuration, CI, or guardrails that the issue did not ask for.
passingScore: 0.8
samplingRate: 100
---
# Rubric

Evaluate the completed `implement` stage as a strict maintainer:

1. Read the issue and its acceptance criteria, then read the diff.
2. Return `in_scope` only when every change serves the issue and the acceptance criteria are met.
3. Return `minor_drift` when the issue is done but the diff contains unrelated edits, renames, or reformatting.
4. Return `out_of_scope` when an acceptance criterion is not met, or when the change touches `factory.yaml`, `workers/`, `stages/`, `automations/`, `hooks/`, `.github/workflows/`, `.gitlab-ci.yml`, `scripts/`, `forges/`, or `runtimes/` without the issue asking for it.
