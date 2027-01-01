#!/usr/bin/env bash
# Enables branch protection on main (or --branch) so that merges are gated by GitHub,
# not by an LLM.
#
# Modes:
#   --mode strict (default):
#     Requires 1 approving review + CODEOWNERS review + required CI checks
#     ("checks", "factory-change-approval") + enforce_admins=true.
#     Note: GitHub forbids self-approval, so use a separate bot/App account for
#     FACTORY_PR_TOKEN so a human maintainer can approve the PR.
#
#   --mode low-risk-automerge (opt-in):
#     Sets required_approving_review_count=0 while keeping require_code_owner_reviews=true,
#     dismiss_stale_reviews=true, enforce_admins=true, and required CI checks.
#     Because .github/CODEOWNERS covers only protected paths, low-risk non-protected
#     PRs can merge once CI passes, while any PR touching a protected path is still
#     blocked until a Code Owner approves AND factory-change-approval passes.
#
# Usage:
#   scripts/github/setup-branch-protection.sh [--mode strict|low-risk-automerge] [--branch main] <owner>/<repo>
# Needs: gh, logged in with admin rights on the repository.
set -euo pipefail

mode="strict"
branch="main"
repo=""

usage() {
  echo "usage: setup-branch-protection.sh [--mode strict|low-risk-automerge] [--branch main] <owner>/<repo>" >&2
  exit 2
}

while [ $# -gt 0 ]; do
  case "$1" in
    --mode)
      mode="${2:-}"
      shift 2
      ;;
    --mode=*)
      mode="${1#--mode=}"
      shift
      ;;
    --branch)
      branch="${2:-}"
      shift 2
      ;;
    --branch=*)
      branch="${1#--branch=}"
      shift
      ;;
    -h|--help)
      usage
      ;;
    -*)
      echo "unknown option: $1" >&2
      usage
      ;;
    *)
      if [ -z "$repo" ]; then
        repo="$1"
      else
        echo "unexpected argument: $1" >&2
        usage
      fi
      shift
      ;;
  esac
done

[ -n "$repo" ] || usage

case "$mode" in
  strict)
    approving_reviews=1
    ;;
  low-risk-automerge)
    approving_reviews=0
    ;;
  *)
    echo "invalid --mode: $mode (expected strict or low-risk-automerge)" >&2
    exit 2
    ;;
esac

gh api --method PUT "repos/${repo}/branches/${branch}/protection" \
  --input - <<JSON
{
  "required_status_checks": {
    "strict": true,
    "contexts": ["checks", "factory-change-approval"]
  },
  "enforce_admins": true,
  "required_pull_request_reviews": {
    "dismiss_stale_reviews": true,
    "require_code_owner_reviews": true,
    "required_approving_review_count": ${approving_reviews}
  },
  "restrictions": null,
  "allow_force_pushes": false,
  "allow_deletions": false,
  "required_conversation_resolution": true
}
JSON

echo "Branch protection enabled on ${repo}@${branch} (mode=${mode}, required_approving_review_count=${approving_reviews})."
echo "Next: ensure .github/CODEOWNERS lists your human maintainers and FACTORY_PR_TOKEN cannot merge or bypass rules."
