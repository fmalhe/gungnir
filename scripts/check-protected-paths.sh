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
#   labels     JSON array of label names (GitHub), or comma-separated list (GitLab)
#
# When base-ref is omitted, GitHub uses GITHUB_BASE_SHA / BASE_SHA and GitLab
# uses CI_MERGE_REQUEST_DIFF_BASE_SHA. When labels are omitted, GitHub uses
# LABELS and GitLab uses CI_MERGE_REQUEST_LABELS.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
PROTECTED_FILE="${PROTECTED_PATHS_FILE:-${SCRIPT_DIR}/protected-paths.txt}"

forge=""
base=""
labels=""
labels_provided=0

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
      elif [ "$labels_provided" -eq 0 ]; then
        labels="$1"
        labels_provided=1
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

if [ "$labels_provided" -eq 0 ]; then
  if [ "$forge" = "github" ]; then
    labels="${LABELS:-[]}"
  else
    labels="${CI_MERGE_REQUEST_LABELS:-}"
  fi
fi

if [ ! -f "$PROTECTED_FILE" ]; then
  echo "Protected paths manifest not found: $PROTECTED_FILE" >&2
  exit 2
fi

# Use -c core.quotePath=false (prevents C-quoting non-ASCII paths) and --no-renames
# (ensures moving a file out of a protected directory still reports the old path).
changed="$(git -c core.quotePath=false diff --no-renames --name-only "$base"...HEAD)"

export GUNGNIR_FORGE_MODE="$forge"
export GUNGNIR_LABELS_RAW="$labels"
export GUNGNIR_CHANGED_FILES="$changed"
export GUNGNIR_PROTECTED_FILE="$PROTECTED_FILE"

python3 - <<'PY'
import json
import os
import sys
from pathlib import Path

forge = os.environ["GUNGNIR_FORGE_MODE"]
raw_labels = os.environ["GUNGNIR_LABELS_RAW"]
changed_raw = os.environ["GUNGNIR_CHANGED_FILES"]
protected_file = Path(os.environ["GUNGNIR_PROTECTED_FILE"])

entries = []
for line in protected_file.read_text(encoding="utf-8").splitlines():
    entry = line.strip()
    if not entry or entry.startswith("#"):
        continue
    entries.append(entry)

if not entries:
    print("ERROR: protected-paths manifest is empty", file=sys.stderr)
    sys.exit(2)


def is_protected(path: str) -> bool:
    for entry in entries:
        if entry.endswith("/"):
            if path.startswith(entry):
                return True
        else:
            if path == entry:
                return True
    return False


changed_files = [line for line in changed_raw.splitlines() if line]
hits = [path for path in changed_files if is_protected(path)]

noun = "merge request" if forge == "gitlab" else "pull request"

if not hits:
    print("No protected factory paths changed.")
    sys.exit(0)

print(f"This {noun} changes protected factory paths:")
for path in hits:
    print(f"  {path}")

approved = False
if forge == "github":
    try:
        parsed = json.loads(raw_labels)
    except Exception as exc:
        print(f"ERROR: invalid GitHub labels JSON: {exc}", file=sys.stderr)
        sys.exit(2)
    if not isinstance(parsed, list) or not all(isinstance(item, str) for item in parsed):
        print("ERROR: GitHub labels must be a JSON array of strings", file=sys.stderr)
        sys.exit(2)
    approved = "factory-change-approved" in parsed
else:
    # GitLab CI_MERGE_REQUEST_LABELS is comma-separated; strip only outer spaces.
    items = [item.strip() for item in raw_labels.split(",") if item.strip()]
    approved = "factory-change-approved" in items

if approved:
    print("Label factory-change-approved is present. A human approved this factory change.")
    sys.exit(0)

msg = f"Factory configuration or guardrails changed. A human must review this {noun} and add the label factory-change-approved."
if forge == "github":
    print(f"::error::{msg}")
else:
    print(f"ERROR: {msg}")
sys.exit(1)
PY
