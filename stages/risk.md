Assess the risk of this change independently using the issue text, whether the issue text changed after work started, the diff against the base branch, the list of changed files, the diff stats, and the four review verdicts.

Check these rules explicitly:

- If any changed file matches `scripts/protected-paths.txt`, set `human_required: true` and do not rate `low`.
- If the diff is larger than 400 changed lines, touches more than 15 files, or includes binary files, set `human_required: true` and do not rate `low`.
- If the issue text was edited after the factory started work on it, set `human_required: true` and do not rate `low`.
- If any sensitive domain (authentication, authorization, secrets, payments, migrations, or dependencies) is touched, set `human_required: true` and do not rate `low`.

Do not modify files, commit, push, or merge. Return your result in the exact JSON shape specified in your worker instructions: `risk`, `small`, `human_required`, and `reasons`.
