#!/usr/bin/env bash
# Tests for protected-path checks (GitHub and GitLab modes) and hook guardrails.
set -euo pipefail

root="$(cd "$(dirname "$0")/.." && pwd)"
cd "$root"

fail() {
  echo "FAIL: $*" >&2
  exit 1
}

pass() {
  echo "PASS: $*"
}

tmpdir="$(mktemp -d)"
cleanup() {
  rm -rf "$tmpdir"
}
trap cleanup EXIT

git_init_fixture() {
  local dir="$1"
  mkdir -p "$dir"
  git -C "$dir" init -q
  git -C "$dir" config user.email "factory@example.test"
  git -C "$dir" config user.name "Factory Test"
  echo "base" > "$dir/README.md"
  git -C "$dir" add README.md
  git -C "$dir" commit -q -m "base"
}

# --- check-protected-paths.sh: GitHub mode ---
gh_repo="$tmpdir/github"
git_init_fixture "$gh_repo"
base="$(git -C "$gh_repo" rev-parse HEAD)"
echo "change" > "$gh_repo/README.md"
git -C "$gh_repo" add README.md
git -C "$gh_repo" commit -q -m "safe change"

(
  cd "$gh_repo"
  GITHUB_ACTIONS=true "$root/scripts/check-protected-paths.sh" --forge github "$base" "[]"
) || fail "github mode should allow a non-protected change"
pass "github mode allows unprotected paths"

mkdir -p "$gh_repo/workers/implementer"
echo "prompt" > "$gh_repo/workers/implementer/worker.md"
git -C "$gh_repo" add workers/implementer/worker.md
git -C "$gh_repo" commit -q -m "touch factory"

if (
  cd "$gh_repo"
  "$root/scripts/check-protected-paths.sh" --forge github "$base" "[]"
); then
  fail "github mode should fail when workers/ changes without approval"
fi
pass "github mode rejects protected paths without label"

(
  cd "$gh_repo"
  "$root/scripts/check-protected-paths.sh" --forge github "$base" '["factory-change-approved"]'
) || fail "github mode should pass when factory-change-approved is present"
pass "github mode accepts factory-change-approved"

# Auto-detect GitHub Actions
(
  cd "$gh_repo"
  env -u GITLAB_CI GITHUB_ACTIONS=true "$root/scripts/check-protected-paths.sh" "$base" '["factory-change-approved"]'
) || fail "auto-detect GITHUB_ACTIONS failed"
pass "auto-detects GITHUB_ACTIONS"

# --- check-protected-paths.sh: GitLab mode ---
gl_repo="$tmpdir/gitlab"
git_init_fixture "$gl_repo"
gl_base="$(git -C "$gl_repo" rev-parse HEAD)"
echo "pipeline: true" > "$gl_repo/.gitlab-ci.yml"
git -C "$gl_repo" add .gitlab-ci.yml
git -C "$gl_repo" commit -q -m "touch gitlab ci"

if (
  cd "$gl_repo"
  GITLAB_CI=true "$root/scripts/check-protected-paths.sh" --forge gitlab "$gl_base" ""
); then
  fail "gitlab mode should fail when .gitlab-ci.yml changes without approval"
fi
pass "gitlab mode rejects protected paths without label"

(
  cd "$gl_repo"
  "$root/scripts/check-protected-paths.sh" --forge gitlab "$gl_base" "factory-change-approved,factory"
) || fail "gitlab mode should accept comma-separated factory-change-approved"
pass "gitlab mode accepts comma-separated approval label"

# Auto-detect GitLab CI, labels from env.
# Clear GitHub Actions vars so this still exercises GitLab detection when the
# suite itself runs on a GitHub Actions runner.
(
  cd "$gl_repo"
  env -u GITHUB_ACTIONS -u LABELS GITLAB_CI=true CI_MERGE_REQUEST_LABELS="factory-change-approved" \
    "$root/scripts/check-protected-paths.sh" "$gl_base"
) || fail "auto-detect GITLAB_CI failed"
pass "auto-detects GITLAB_CI and CI_MERGE_REQUEST_LABELS"

# --- hook guard ---
guard="$root/hooks/cursor/guard-factory-files.sh"
chmod +x "$guard" "$root/forges/guard.sh" "$root/scripts/check-protected-paths.sh"

out="$(printf '%s' '{"command":"gh pr merge 12"}' | "$guard" || true)"
printf '%s' "$out" | grep -q '"permission":"deny"' || fail "hook should deny gh pr merge"
pass "hook denies gh pr merge"

set +e
printf '%s' '{"command":"glab mr merge 7"}' | "$guard" >/tmp/gungnir-hook-out
status=$?
set -e
[ "$status" -eq 2 ] || fail "hook should exit 2 for glab mr merge"
grep -q '"permission":"deny"' /tmp/gungnir-hook-out || fail "hook should deny glab mr merge"
pass "hook denies glab mr merge"

set +e
printf '%s' '{"command":"git push origin main"}' | "$guard" >/tmp/gungnir-hook-out
status=$?
set -e
[ "$status" -eq 2 ] || fail "hook should deny push to main"
pass "hook denies push to main"

out="$(printf '%s' '{"command":"ls workers/"}' | "$guard")"
printf '%s' "$out" | grep -q '"permission":"allow"' || fail "hook should allow read-only ls"
pass "hook allows read-only commands"

out="$(printf '%s' '{"command":"sed -i s/a/b/ factory.yaml"}' | "$guard")"
printf '%s' "$out" | grep -q '"permission":"ask"' || fail "hook should ask before editing factory.yaml"
pass "hook asks before factory.yaml edits"

"$root/forges/guard.sh" "gh pr view 1" | grep -q allow || fail "shared guard should allow gh pr view"
if "$root/forges/guard.sh" "glab mr merge 3"; then
  fail "shared guard should deny glab mr merge"
fi
pass "shared forge guard denies GitLab merge"

# --- prompt loader smoke ---
python3 - <<'PY'
from pathlib import Path
root = Path(".")
for worker in sorted((root / "workers").glob("*/worker.md")):
    text = worker.read_text(encoding="utf-8")
    assert text.startswith("---\n"), worker
    assert "\n---" in text[3:], worker
skill = (root / "skills/repo-build/SKILL.md").read_text(encoding="utf-8")
assert "cargo test" in skill and "./mvnw verify" in skill
print("PASS: worker prompts and repo-build skill are readable")
PY

echo "All guardrail tests passed."
