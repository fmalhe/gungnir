Prepare the merge-readiness handoff for a human maintainer.

In Open Factory Spec v0.1, human approval is required by default and workers never merge pull requests or merge requests directly.

Verify every condition against the facts independently (do not trust the risk rating alone):

- All four reviews approved the current head commit with zero findings.
- CI is green on the current head commit.
- Check changed files against `scripts/protected-paths.txt`: if any protected path changed, confirm the human-added `factory-change-approved` label is required.
- Check diff size (over 400 changed lines, over 15 files, or binary files) and verify whether the issue text changed after work started.

Post a short summary comment on the pull request or merge request with the four review verdicts, the risk result, and CI status, then open the `human_approval` gate so a human can approve and merge on the forge.

The factory runtime cannot make the forge enforce these rules. Branch protection, `CODEOWNERS`, and the factory CI workflows do that. See the README, section "Deterministic gates vs. LLM-judged gates". Never merge with admin rights or by bypassing branch protection.
