#!/usr/bin/env bash
# Enables branch protection on main so that merges are gated by GitHub, not by an LLM.
#
# - Requires the CI checks "checks" and "factory-change-approval" to pass.
# - Requires the branch to be up to date before merging (strict).
# - Requires 1 approving review and dismisses stale approvals when new commits are pushed,
#   so an approval only counts for the commit that was reviewed.
# - Requires review from code owners when a CODEOWNERS file exists.
# - Blocks force pushes and deletion of main.
# - Enforces the rules for administrators too, so nobody bypasses them.
#
# Usage: scripts/github/setup-branch-protection.sh <owner>/<repo>
# Needs: gh, logged in with admin rights on the repository.
set -euo pipefail

repo="${1:?usage: setup-branch-protection.sh <owner>/<repo>}"

gh api --method PUT "repos/${repo}/branches/main/protection" \
  --input - <<'JSON'
{
  "required_status_checks": {
    "strict": true,
    "contexts": ["checks", "factory-change-approval"]
  },
  "enforce_admins": true,
  "required_pull_request_reviews": {
    "dismiss_stale_reviews": true,
    "require_code_owner_reviews": true,
    "required_approving_review_count": 1
  },
  "restrictions": null,
  "allow_force_pushes": false,
  "allow_deletions": false,
  "required_conversation_resolution": true
}
JSON

echo "Branch protection enabled on ${repo}@main."
echo "Next: make sure the factory's GitHub token cannot merge and is not an admin or bypass actor."
