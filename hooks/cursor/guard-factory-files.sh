#!/usr/bin/env bash
# Guard for the factory's cursor-format beforeShellExecution hook.
# Reads the hook input (JSON with a "command" field) on stdin and prints a decision.
# Exit 0 allows, exit 2 denies. An approval request is printed as "ask".
set -euo pipefail

input="$(cat)"
command="$(printf '%s' "$input" | sed -n 's/.*"command"[[:space:]]*:[[:space:]]*"\(.*\)".*/\1/p')"

deny() {
  printf '{"permission":"deny","userMessage":"%s"}\n' "$1"
  exit 2
}

ask() {
  printf '{"permission":"ask","userMessage":"%s"}\n' "$1"
  exit 0
}

# Never merge, push to main, force-push, or change protection from a worker.
if printf '%s' "$command" | grep -Eq '(^|[;&|[:space:]])gh[[:space:]]+pr[[:space:]]+merge'; then
  deny "Workers must not merge pull requests."
fi
if printf '%s' "$command" | grep -Eq '(^|[;&|[:space:]])glab[[:space:]]+mr[[:space:]]+merge'; then
  deny "Workers must not merge merge requests."
fi
if printf '%s' "$command" | grep -Eq 'git[[:space:]]+push[^;&|]*(--force|-f([[:space:]]|$)|[[:space:]]main([[:space:]:]|$)|:main([[:space:]]|$))'; then
  deny "Workers must not push to main or force-push."
fi
if printf '%s' "$command" | grep -Eq 'branches/[^/[:space:]]+/protection|/rulesets|protected_branches|/approvals'; then
  deny "Workers must not change branch protection, rulesets, or approval settings."
fi

# Changes to factory configuration, CI, or guardrails need a human.
if printf '%s' "$command" | grep -Eq '(factory\.yaml|(^|[[:space:]/])(workers|stages|automations|scorers|hooks|forges|runtimes)/|\.github/workflows/|\.gitlab-ci\.yml|(^|[[:space:]/])scripts/|\.factory/)'; then
  if printf '%s' "$command" | grep -Eq '(^|[;&|[:space:]])(sed[[:space:]]+-i|tee|mv|cp|rm|git[[:space:]]+(apply|checkout|restore))|>'; then
    ask "This command may change factory configuration, CI, or guardrails. A human must approve it."
  fi
fi

printf '{"permission":"allow"}\n'
