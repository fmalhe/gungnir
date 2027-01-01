Start a fresh risk check. Give the risk assessor the issue, the diff against the base branch, the list of changed files, and the four review verdicts.

Ask it to return the JSON result from its worker instructions: risk, small, human_required, and reasons.

Then check the result against the facts, without trusting the rating alone:

- List the changed files. If any is under the factory configuration, `.github/workflows/`, `.gitlab-ci.yml`, `scripts/`, `forges/`, `runtimes/`, or `.factory/`, a human must review.
- Count the changed lines. If the diff is larger than 400 changed lines or touches more than 15 files, a human must review.
- If the issue was edited after the factory started work on it, a human must review.

Report risk, small, human_required, and the reasons.
