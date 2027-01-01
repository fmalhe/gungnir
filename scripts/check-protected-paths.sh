#!/usr/bin/env bash
# Fails when a change request touches factory configuration, CI workflows, hooks, or
# guardrail scripts, unless it carries the label "factory-change-approved",
# which a human adds after reviewing the change.
#
# Works in GitHub Actions and GitLab CI. Auto-detects GITHUB_ACTIONS vs GITLAB_CI,
# or pass --forge github|gitlab.
#
# Usage:
#   scripts/check-protected-paths.sh [--forge github|gitlab] <base-ref> [labels]
#
#   base-ref   commit or ref to compare against (for example origin/main)
#   labels     JSON array of label names, or a comma-separated list (GitLab CI)
#
# When base-ref is omitted, GitHub uses GITHUB_BASE_SHA / github.event and GitLab
# uses CI_MERGE_REQUEST_DIFF_BASE_SHA. When labels are omitted, GitHub uses
# LABELS and GitLab uses CI_MERGE_REQUEST_LABELS.
set -euo pipefail

forge=""
base=""
labels=""

usage() {
  echo "usage: check-protected-paths.sh [--forge github|gitlab] <base-ref> [labels]" >&2
  exit 2
}

while [ $# -gt 0 ]; do
  case "$1" in
    --forge)
      forge="${2:-}"
      shift 2
      ;;
    --forge=*)
      forge="${1#--forge=}"
      shift
      ;;
    -h|--help)
      usage
      ;;
    --)
      shift
      break
      ;;
    -*)
      echo "unknown option: $1" >&2
      usage
      ;;
    *)
      if [ -z "$base" ]; then
        base="$1"
      elif [ -z "$labels" ]; then
        labels="$1"
      else
        echo "unexpected argument: $1" >&2
        usage
      fi
      shift
      ;;
  esac
done

if [ -z "$forge" ]; then
  if [ "${GITHUB_ACTIONS:-}" = "true" ]; then
    forge="github"
  elif [ "${GITLAB_CI:-}" = "true" ]; then
    forge="gitlab"
  else
    forge="github"
  fi
fi

case "$forge" in
  github|gitlab) ;;
  *)
    echo "forge must be github or gitlab, got: $forge" >&2
    exit 2
    ;;
esac

if [ -z "$base" ]; then
  if [ "$forge" = "github" ]; then
    base="${GITHUB_BASE_SHA:-${BASE_SHA:-}}"
  else
    base="${CI_MERGE_REQUEST_DIFF_BASE_SHA:-${CI_MERGE_REQUEST_TARGET_BRANCH_SHA:-}}"
  fi
fi

if [ -z "$base" ]; then
  echo "base ref is required (pass it, or set GITHUB_BASE_SHA / CI_MERGE_REQUEST_DIFF_BASE_SHA)" >&2
  exit 2
fi

if [ -z "$labels" ]; then
  if [ "$forge" = "github" ]; then
    labels="${LABELS:-[]}"
  else
    labels="${CI_MERGE_REQUEST_LABELS:-}"
  fi
fi

# Normalize labels to a JSON-like search space that always includes quoted names.
normalize_labels() {
  local raw="$1"
  raw="$(printf '%s' "$raw" | tr -d '\n')"
  if printf '%s' "$raw" | grep -q '^\['; then
    printf '%s' "$raw"
    return
  fi
  # Comma-separated GitLab labels -> JSON array of quoted names.
  local IFS=','
  local first=1
  printf '['
  # shellcheck disable=SC2086
  for item in $raw; do
    item="$(printf '%s' "$item" | sed 's/^[[:space:]]*//;s/[[:space:]]*$//')"
    [ -z "$item" ] && continue
    if [ "$first" -eq 1 ]; then
      first=0
    else
      printf ','
    fi
    printf '"%s"' "$item"
  done
  printf ']'
}

labels_json="$(normalize_labels "$labels")"

protected_regex='^(factory\.yaml|imports/|workers/|stages/|automations/|skills/|scorers/|runners/|webhooks/|benchmarks/|hooks/|forges/|runtimes/|\.factory/|\.github/|\.gitlab-ci\.yml|scripts/)'

changed="$(git diff --name-only "$base"...HEAD)"
hits="$(printf '%s\n' "$changed" | grep -E "$protected_regex" || true)"

noun="pull request"
if [ "$forge" = "gitlab" ]; then
  noun="merge request"
fi

if [ -z "$hits" ]; then
  echo "No protected factory paths changed."
  exit 0
fi

echo "This ${noun} changes protected factory paths:"
printf '  %s\n' $hits

if printf '%s' "$labels_json" | tr -d ' \n' | grep -q '"factory-change-approved"'; then
  echo "Label factory-change-approved is present. A human approved this factory change."
  exit 0
fi

msg="Factory configuration or guardrails changed. A human must review this ${noun} and add the label factory-change-approved."
if [ "$forge" = "github" ]; then
  echo "::error::${msg}"
else
  echo "ERROR: ${msg}"
fi
exit 1
