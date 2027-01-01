Decide how the change request merges.

A pull request or merge request can merge without a human only when all of these are true:

- The risk is low and the change is small, and human_required is false.
- All four reviews approved the current head commit.
- CI is green on the current head commit.
- The change request does not touch factory configuration, CI workflows, hooks, or guardrail scripts.
- The issue text did not change after the work started.

In every other case, the human approval gate opens.

The factory runtime cannot make the forge enforce these rules. Branch protection and the factory CI workflow do that. See the README, section "Deterministic gates". Never merge with admin rights or by bypassing branch protection.
