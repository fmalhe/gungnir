#!/usr/bin/env bash
# Enables merge gates on main (or --branch) so that merges are gated by GitLab,
# not by an LLM.
#
# Modes:
#   --mode strict (default):
#     Protects branch (Maintainer-only merge, no direct/force push), requires green
#     pipeline and resolved discussions, resets approvals on push, and requires 1
#     human approval rule (Premium/Ultimate).
#   --mode low-risk-automerge (opt-in):
#     Sets approvals_required=0 on the general rule while keeping pipeline and
#     discussion gates. Protected-path CODEOWNERS approval requires GitLab Premium/Ultimate.
#
# Community Edition (CE):
#   GitLab CE does not support MR approval rules, reset_approvals_on_push, CODEOWNERS
#   enforcement, or Pipeline Execution Policies. By default this script FAILS LOUDLY
#   on CE rather than silently skipping approval gates. Pass --allow-ce-degraded to
#   acknowledge CE limitations and rely on Maintainer-only merge (level 40 vs Developer
#   token level 30) with autoMergeLowRisk kept OFF.
#
# Usage:
#   scripts/gitlab/setup-branch-protection.sh [--mode strict|low-risk-automerge] [--branch main] [--allow-ce-degraded] <group>/<project>
# Needs: glab, logged in with Maintainer rights. GITLAB_TOKEN or `glab auth login`.
# Optional: GITLAB_HOST for self-managed instances.
set -euo pipefail

mode="strict"
branch="main"
allow_ce_degraded=0
project=""

usage() {
  echo "usage: setup-branch-protection.sh [--mode strict|low-risk-automerge] [--branch main] [--allow-ce-degraded] <group>/<project>" >&2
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
    --allow-ce-degraded)
      allow_ce_degraded=1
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
      if [ -z "$project" ]; then
        project="$1"
      else
        echo "unexpected argument: $1" >&2
        usage
      fi
      shift
      ;;
  esac
done

[ -n "$project" ] || usage

case "$mode" in
  strict)
    approvals_required=1
    ;;
  low-risk-automerge)
    approvals_required=0
    ;;
  *)
    echo "invalid --mode: $mode (expected strict or low-risk-automerge)" >&2
    exit 2
    ;;
esac

tmpdir="$(mktemp -d)"
cleanup() {
  rm -rf "$tmpdir"
}
trap cleanup EXIT

encoded="$(python3 -c 'import sys,urllib.parse; print(urllib.parse.quote(sys.argv[1], safe=""))' "$project")"
encoded_branch="$(python3 -c 'import sys,urllib.parse; print(urllib.parse.quote(sys.argv[1], safe=""))' "$branch")"

api() {
  glab api "$@"
}

echo "Protecting ${project}@${branch} (mode=${mode}) ..."

# Default branch is often already protected. Create, or update if it exists.
protect_err="${tmpdir}/protect.err"
if ! api --method POST "projects/${encoded}/protected_branches" \
  -f "name=${branch}" \
  -F push_access_level=0 \
  -F merge_access_level=40 \
  -F allow_force_push=false \
  >/dev/null 2>"$protect_err"; then
  if grep -Eqi '409|already|Conflict' "$protect_err"; then
    api --method PATCH "projects/${encoded}/protected_branches/${encoded_branch}" \
      -F push_access_level=0 \
      -F merge_access_level=40 \
      -F allow_force_push=false \
      >/dev/null
  else
    cat "$protect_err" >&2
    exit 1
  fi
fi

echo "Requiring a successful pipeline and resolved discussions before merge ..."
api --method PUT "projects/${encoded}" \
  -F only_allow_merge_if_pipeline_succeeds=true \
  -F allow_merge_on_skipped_pipeline=false \
  -F only_allow_merge_if_all_discussions_are_resolved=true \
  >/dev/null

echo "Configuring approval settings (reset_approvals_on_push=true, approvals_required=${approvals_required}) ..."
approval_failed=0

approvals_err="${tmpdir}/approvals.err"
if ! api --method POST "projects/${encoded}/approvals" \
  -F reset_approvals_on_push=true \
  -F "approvals_before_merge=${approvals_required}" \
  -F merge_requests_author_approval=false \
  >/dev/null 2>"$approvals_err"; then
  approval_failed=1
  echo "ERROR: could not update project approval settings:" >&2
  cat "$approvals_err" >&2
fi

rules_err="${tmpdir}/rules.err"
if ! api --method POST "projects/${encoded}/approval_rules" \
  -f name="factory-human-approval" \
  -F "approvals_required=${approvals_required}" \
  >/dev/null 2>"$rules_err"; then
  if grep -Eqi 'already|taken|409' "$rules_err"; then
    echo "Approval rule factory-human-approval already exists."
  else
    approval_failed=1
    echo "ERROR: could not create approval rule factory-human-approval:" >&2
    cat "$rules_err" >&2
  fi
fi

if [ "$approval_failed" -ne 0 ]; then
  if [ "$allow_ce_degraded" -eq 1 ]; then
    cat >&2 <<'WARN'
WARNING (--allow-ce-degraded): GitLab Community Edition / Free does not enforce MR approval
rules, reset_approvals_on_push, CODEOWNERS, or Pipeline Execution Policies.
Compensating controls required:
  1. Keep FACTORY_PR_TOKEN at Developer role (access level 30) while main requires Maintainer (40).
  2. Keep autoMergeLowRisk=false.
  3. Treat human Maintainer merge as the authoritative gate (including after label removal).
WARN
  else
    cat >&2 <<'ERR'
FATAL: Could not enforce GitLab MR approval settings/rules (GitLab CE/Free does not support
approval rules, reset_approvals_on_push, CODEOWNERS enforcement, or Pipeline Execution Policies).
Re-run with --allow-ce-degraded ONLY if you accept the CE compensating controls:
  - Keep FACTORY_PR_TOKEN at Developer role (30) and main at Maintainer-only merge (40)
  - Keep autoMergeLowRisk=false
  - Treat human Maintainer merge as the authoritative gate.
ERR
    exit 1
  fi
fi

echo "Branch protection enabled on ${project}@${branch} (mode=${mode})."
echo "Next: make sure the factory token cannot merge and is not a Maintainer."
echo "Keep .gitlab-ci.yml jobs 'checks' and 'factory-change-approval' required by the pipeline gate."
