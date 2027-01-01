#!/usr/bin/env bash
# Shared shell guardrails used by local checks. Workers must not merge, push to
# main, force-push, or change branch protection on either GitHub or GitLab.
#
# Usage: forges/guard.sh '<shell command>'
set -euo pipefail

command="${1:?usage: forges/guard.sh <command>}"

if printf '%s' "$command" | grep -Eq '(^|[;&|[:space:]])gh[[:space:]]+pr[[:space:]]+merge'; then
  echo "deny: workers must not merge pull requests" >&2
  exit 2
fi
if printf '%s' "$command" | grep -Eq '(^|[;&|[:space:]])glab[[:space:]]+mr[[:space:]]+merge'; then
  echo "deny: workers must not merge merge requests" >&2
  exit 2
fi
if printf '%s' "$command" | grep -Eq 'git[[:space:]]+push[^;&|]*(--force|-f([[:space:]]|$)|[[:space:]]main([[:space:]:]|$)|:main([[:space:]]|$))'; then
  echo "deny: workers must not push to main or force-push" >&2
  exit 2
fi
if printf '%s' "$command" | grep -Eq 'branches/[^/[:space:]]+/protection|/rulesets|protected_branches'; then
  echo "deny: workers must not change branch protection" >&2
  exit 2
fi

echo "allow"
