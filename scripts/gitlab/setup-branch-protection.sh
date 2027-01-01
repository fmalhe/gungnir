#!/usr/bin/env bash
# Enables merge gates on main so that merges are gated by GitLab, not by an LLM.
#
# - Protects main: no direct pushes, no force pushes.
# - Requires a successful pipeline before merge.
# - Resets approvals when new commits are pushed.
# - Requires at least one approval (Premium/Ultimate approval rules; falls back
#   to the deprecated approvals_before_merge field on older instances).
#
# Usage: scripts/gitlab/setup-branch-protection.sh <group>/<project>
#        scripts/gitlab/setup-branch-protection.sh <numeric-project-id>
# Needs: glab, logged in with Maintainer rights. GITLAB_TOKEN or `glab auth login`.
# Optional: GITLAB_HOST for self-managed instances.
set -euo pipefail

project="${1:?usage: setup-branch-protection.sh <group>/<project>}"
encoded="$(python3 -c 'import sys,urllib.parse; print(urllib.parse.quote(sys.argv[1], safe=""))' "$project")"

api() {
  glab api "$@"
}

echo "Protecting ${project}@main ..."

# Default branch is often already protected. Create, or update if it exists.
if ! api --method POST "projects/${encoded}/protected_branches" \
  -f name=main \
  -F push_access_level=0 \
  -F merge_access_level=40 \
  -F allow_force_push=false \
  >/dev/null 2>/tmp/gungnir-glab-protect.err; then
  if grep -Eqi '409|already|Conflict' /tmp/gungnir-glab-protect.err; then
    api --method PATCH "projects/${encoded}/protected_branches/main" \
      -F push_access_level=0 \
      -F merge_access_level=40 \
      -F allow_force_push=false \
      >/dev/null
  else
    cat /tmp/gungnir-glab-protect.err >&2
    exit 1
  fi
fi

echo "Requiring a successful pipeline before merge ..."
api --method PUT "projects/${encoded}" \
  -F only_allow_merge_if_pipeline_succeeds=true \
  -F allow_merge_on_skipped_pipeline=false \
  -F only_allow_merge_if_all_discussions_are_resolved=true \
  >/dev/null

echo "Resetting approvals on new commits and requiring approval ..."
# Project approval settings. reset_approvals_on_push is available on GitLab Premium
# and on many self-managed instances; Community Edition may ignore approval counts.
if ! api --method POST "projects/${encoded}/approvals" \
  -F reset_approvals_on_push=true \
  -F approvals_before_merge=1 \
  -F merge_requests_author_approval=false \
  >/dev/null 2>/tmp/gungnir-glab-approvals.err; then
  echo "Note: could not update project approval settings (often Premium-only):" >&2
  cat /tmp/gungnir-glab-approvals.err >&2
fi

# Prefer an explicit approval rule when the instance supports it.
if ! api --method POST "projects/${encoded}/approval_rules" \
  -f name="factory-human-approval" \
  -F approvals_required=1 \
  >/dev/null 2>/tmp/gungnir-glab-rules.err; then
  if grep -Eqi 'already|taken|409' /tmp/gungnir-glab-rules.err; then
    echo "Approval rule factory-human-approval already exists."
  else
    echo "Note: could not create approval rule (often Premium-only):" >&2
    cat /tmp/gungnir-glab-rules.err >&2
  fi
fi

echo "Branch protection enabled on ${project}@main."
echo "Next: make sure the factory token cannot merge and is not a Maintainer."
echo "Keep .gitlab-ci.yml jobs 'checks' and 'factory-change-approval' required by the pipeline gate."
