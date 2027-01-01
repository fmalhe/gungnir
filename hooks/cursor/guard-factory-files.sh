#!/usr/bin/env bash
# Guard for the factory's cursor-format beforeShellExecution hook.
# Reads the hook input (JSON with a "command" field) on stdin and prints a decision.
# Exit 0 allows or asks; exit 2 denies (fails closed on malformed/missing input).
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
PROTECTED_FILE="${PROTECTED_PATHS_FILE:-${SCRIPT_DIR}/../../scripts/protected-paths.txt}"

input="$(cat)"
export GUNGNIR_HOOK_INPUT="$input"
export GUNGNIR_PROTECTED_FILE="$PROTECTED_FILE"

python3 - <<'PY'
import json
import os
import re
import sys
from pathlib import Path


def deny(message: str) -> None:
    print(json.dumps({"permission": "deny", "userMessage": message}))
    sys.exit(2)


def ask(message: str) -> None:
    print(json.dumps({"permission": "ask", "userMessage": message}))
    sys.exit(0)


raw = os.environ.get("GUNGNIR_HOOK_INPUT", "")
try:
    payload = json.loads(raw)
except Exception:
    deny("Hook input was not valid JSON; failing closed.")

if not isinstance(payload, dict) or not isinstance(payload.get("command"), str) or not payload["command"].strip():
    deny("Hook input is missing a valid string 'command' field; failing closed.")

command = payload["command"]

# Never merge, push to main, force-push, or change protection from a worker.
if re.search(r"(^|[;&|\s])gh\s+pr\s+merge\b", command):
    deny("Workers must not merge pull requests.")
if re.search(r"(^|[;&|\s])glab\s+mr\s+merge\b", command):
    deny("Workers must not merge merge requests.")
if re.search(r"(^|[;&|\s])(gh|glab)\s+api\b[^\n;|&]*(/merge\b)", command):
    deny("Workers must not invoke forge merge APIs.")
if re.search(
    r"\bgit(?:\s+-C\s+\S+)?\s+push[^;&|]*(--force-with-lease|--force|-f(\s|$)|[\s:+](?:refs/heads/)?main([\s:]|$))",
    command,
):
    deny("Workers must not push to main or force-push.")
if re.search(r"branches/[^/\s]+/protection|/rulesets|protected_branches|/approvals", command):
    deny("Workers must not change branch protection, rulesets, or approval settings.")

# Load canonical protected paths from scripts/protected-paths.txt.
protected_file = Path(os.environ["GUNGNIR_PROTECTED_FILE"])
if not protected_file.is_file():
    deny(f"Protected paths manifest missing ({protected_file}); failing closed.")

entries = [
    line.strip()
    for line in protected_file.read_text(encoding="utf-8").splitlines()
    if line.strip() and not line.strip().startswith("#")
]

protected_hit = False
for entry in entries:
    escaped = re.escape(entry)
    if re.search(rf"(^|[\s/'\"=]){escaped}", command):
        protected_hit = True
        break

if protected_hit:
    if re.search(
        r"(^|[;&|\s])(sed\s+-i|tee|mv|cp|rm|patch|dd|install|ln|rsync|python3?\s+-c|node\s+-e|perl\s+-i|git\s+(apply|checkout|restore|mv))|>",
        command,
    ):
        ask("This command may change protected factory configuration, CI, schemas, or guardrails. A human must approve it.")

print(json.dumps({"permission": "allow"}))
PY
