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

upsert_actions_policy() {
  local name="$1"
  local payload="$2"
  local existing_id
  existing_id="$(
    gh api -H "X-GitHub-Api-Version: 2026-03-10" "repos/${repo}/actions/policies" \
      --jq ".policies[] | select(.name == \"${name}\") | .id" | head -n 1 || true
  )"
  if [ -n "$existing_id" ]; then
    printf '%s\n' "$payload" | gh api --method PUT \
      -H "X-GitHub-Api-Version: 2026-03-10" \
      "repos/${repo}/actions/policies/${existing_id}" \
      --input - >/dev/null
  else
    printf '%s\n' "$payload" | gh api --method POST \
      -H "X-GitHub-Api-Version: 2026-03-10" \
      "repos/${repo}/actions/policies" \
      --input - >/dev/null
  fi
}

# GitHub blocks pull_request_target by default on public repositories unless an
# Actions event policy explicitly allows it. Configure two paired policies so
# only factory-change-approval.yml can use pull_request_target while all other
# workflows stay restricted to standard events.
upsert_actions_policy "Allow pull_request_target for factory-change-approval" '{
  "name": "Allow pull_request_target for factory-change-approval",
  "enforcement": "active",
  "conditions": {
    "workflow_path": {
      "include": [".github/workflows/factory-change-approval.yml"],
      "exclude": []
    }
  },
  "rules": [
    {
      "type": "restrict_action_events",
      "parameters": {
        "allowed_events": ["pull_request_target"]
      }
    }
  ]
}'

upsert_actions_policy "Block pull_request_target on other workflows" '{
  "name": "Block pull_request_target on other workflows",
  "enforcement": "active",
  "conditions": {
    "workflow_path": {
      "include": ["~ALL"],
      "exclude": [".github/workflows/factory-change-approval.yml"]
    }
  },
  "rules": [
    {
      "type": "restrict_action_events",
      "parameters": {
        "allowed_events": [
          "pull_request",
          "push",
          "release",
          "repository_dispatch",
          "schedule",
          "workflow_dispatch",
          "workflow_run",
          "issues",
          "merge_group"
        ]
      }
    }
  ]
}'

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

echo "Actions event policies and branch protection enabled on ${repo}@${branch} (mode=${mode}, required_approving_review_count=${approving_reviews})."
echo "Next: ensure .github/CODEOWNERS lists your human maintainers and FACTORY_PR_TOKEN cannot merge or bypass rules."
