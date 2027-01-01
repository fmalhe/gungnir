#!/usr/bin/env bash
# Tests for protected-path checks (GitHub and GitLab modes), CODEOWNERS parity,
# adversarial bypass regressions, and hook guardrails.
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

# --- Parity between scripts/protected-paths.txt and .github/CODEOWNERS ---
python3 - <<'PY'
from pathlib import Path

manifest = [
    line.strip()
    for line in Path("scripts/protected-paths.txt").read_text(encoding="utf-8").splitlines()
    if line.strip() and not line.strip().startswith("#")
]
codeowners = []
for line in Path(".github/CODEOWNERS").read_text(encoding="utf-8").splitlines():
    s = line.strip()
    if not s or s.startswith("#"):
        continue
    pattern = s.split()[0]
    assert pattern.startswith("/"), f"CODEOWNERS pattern must be root-anchored: {pattern}"
    codeowners.append(pattern[1:])

assert manifest == codeowners, f"Parity mismatch:\nmanifest={manifest}\ncodeowners={codeowners}"
assert "schemas/" in manifest and "CLAUDE.md" in manifest and "AGENTS.md" in manifest
print(f"PASS: scripts/protected-paths.txt and .github/CODEOWNERS match ({len(manifest)} entries)")
PY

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

# Adversarial: space-collapse spoof label must fail
if (
  cd "$gh_repo"
  "$root/scripts/check-protected-paths.sh" --forge github "$base" '["factory -change-approved"]'
); then
  fail "github mode must reject space-spoofed label"
fi
pass "github mode rejects space-spoofed label"

# Adversarial: invalid JSON must fail closed
if (
  cd "$gh_repo"
  "$root/scripts/check-protected-paths.sh" --forge github "$base" 'not-json' 2>/dev/null
); then
  fail "github mode must fail closed on invalid JSON labels"
fi
pass "github mode fails closed on invalid JSON labels"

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

# Adversarial: non-ASCII filename (core.quotePath bypass regression)
utf8_repo="$tmpdir/utf8"
git_init_fixture "$utf8_repo"
utf8_base="$(git -C "$utf8_repo" rev-parse HEAD)"
mkdir -p "$utf8_repo/.github/workflows"
echo "name: test" > "$utf8_repo/.github/workflows/ci-é.yml"
git -C "$utf8_repo" add ".github/workflows/ci-é.yml"
git -C "$utf8_repo" commit -q -m "non-ascii protected workflow"

if (
  cd "$utf8_repo"
  "$root/scripts/check-protected-paths.sh" --forge github "$utf8_base" "[]"
); then
  fail "non-ASCII protected path must not bypass check-protected-paths.sh"
fi
pass "blocks non-ASCII protected path (core.quotePath=false)"

# Adversarial: git mv out of protected directory (rename bypass regression)
mv_repo="$tmpdir/rename"
git_init_fixture "$mv_repo"
mkdir -p "$mv_repo/hooks/cursor" "$mv_repo/docs"
echo '{"hooks":{}}' > "$mv_repo/hooks/cursor/hooks.json"
git -C "$mv_repo" add hooks/cursor/hooks.json
git -C "$mv_repo" commit -q -m "add hook"
mv_base="$(git -C "$mv_repo" rev-parse HEAD)"
git -C "$mv_repo" mv hooks/cursor/hooks.json docs/moved-hooks.json
git -C "$mv_repo" commit -q -m "move hook out of protected dir"

if (
  cd "$mv_repo"
  "$root/scripts/check-protected-paths.sh" --forge github "$mv_base" "[]"
); then
  fail "git mv out of protected directory must not bypass check-protected-paths.sh"
fi
pass "blocks git mv out of protected directory (--no-renames)"

# Adversarial: schemas/ and CLAUDE.md protection
meta_repo="$tmpdir/meta"
git_init_fixture "$meta_repo"
meta_base="$(git -C "$meta_repo" rev-parse HEAD)"
mkdir -p "$meta_repo/schemas/open-factory-spec"
echo '{}' > "$meta_repo/schemas/open-factory-spec/factory.schema.json"
git -C "$meta_repo" add schemas/open-factory-spec/factory.schema.json
git -C "$meta_repo" commit -q -m "touch schema"

if (
  cd "$meta_repo"
  "$root/scripts/check-protected-paths.sh" --forge github "$meta_base" "[]"
); then
  fail "schemas/ edits must require factory-change-approved"
fi
pass "protects schemas/"

claude_repo="$tmpdir/claude"
git_init_fixture "$claude_repo"
claude_base="$(git -C "$claude_repo" rev-parse HEAD)"
echo "instructions" > "$claude_repo/CLAUDE.md"
git -C "$claude_repo" add CLAUDE.md
git -C "$claude_repo" commit -q -m "touch CLAUDE.md"

if (
  cd "$claude_repo"
  "$root/scripts/check-protected-paths.sh" --forge github "$claude_base" "[]"
); then
  fail "CLAUDE.md edits must require factory-change-approved"
fi
pass "protects CLAUDE.md"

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

if (
  cd "$gl_repo"
  "$root/scripts/check-protected-paths.sh" --forge gitlab "$gl_base" "factory -change-approved,factory"
); then
  fail "gitlab mode must reject space-spoofed label"
fi
pass "gitlab mode rejects space-spoofed label"

(
  cd "$gl_repo"
  "$root/scripts/check-protected-paths.sh" --forge gitlab "$gl_base" "factory-change-approved,factory"
) || fail "gitlab mode should accept comma-separated factory-change-approved"
pass "gitlab mode accepts comma-separated approval label"

# Auto-detect GitLab CI, labels from env.
(
  cd "$gl_repo"
  env -u GITHUB_ACTIONS -u LABELS GITLAB_CI=true CI_MERGE_REQUEST_LABELS="factory-change-approved" \
    "$root/scripts/check-protected-paths.sh" "$gl_base"
) || fail "auto-detect GITLAB_CI failed"
pass "auto-detects GITLAB_CI and CI_MERGE_REQUEST_LABELS"

# --- hook guard ---
guard="$root/hooks/cursor/guard-factory-files.sh"
hook_out="$tmpdir/hook-out"

assert_hook_deny() {
  local payload="$1"
  local label="$2"
  set +e
  printf '%s' "$payload" | bash "$guard" >"$hook_out"
  local status=$?
  set -e
  [ "$status" -eq 2 ] || fail "hook should exit 2 for ${label} (got ${status})"
  grep -q '"permission": "deny"\|"permission":"deny"' "$hook_out" || fail "hook should print deny for ${label}"
  pass "hook denies ${label}"
}

assert_hook_deny '{"command":"gh pr merge 12"}' "gh pr merge"
assert_hook_deny '{"command":"glab mr merge 7"}' "glab mr merge"
assert_hook_deny '{"command":"gh api -X PUT repos/o/r/pulls/1/merge"}' "gh api merge"
assert_hook_deny '{"command":"git push origin main"}' "push to main"
assert_hook_deny '{"command":"git push --force-with-lease origin feat"}' "force-with-lease"
assert_hook_deny '{"command":"git -C . push origin +main"}' "git -C push +main"
assert_hook_deny '{broken json' "malformed JSON (fail-closed)"
assert_hook_deny '{}' "missing command field (fail-closed)"

out="$(printf '%s' '{"command":"ls workers/"}' | bash "$guard")"
printf '%s' "$out" | grep -q '"permission": "allow"\|"permission":"allow"' || fail "hook should allow read-only ls"
pass "hook allows read-only commands"

for cmd in \
  'sed -i s/a/b/ factory.yaml' \
  'python3 -c "open(\"schemas/open-factory-spec/factory.schema.json\",\"w\").write(\"{}\")"' \
  'tee skills/repo-build/SKILL.md' \
  'echo hi >> CLAUDE.md'; do
  payload="$(python3 -c 'import json,sys; print(json.dumps({"command": sys.argv[1]}))' "$cmd")"
  out="$(printf '%s' "$payload" | bash "$guard")"
  printf '%s' "$out" | grep -q '"permission": "ask"\|"permission":"ask"' || fail "hook should ask for: $cmd"
done
pass "hook asks before mutating protected paths (factory.yaml, schemas/, skills/, CLAUDE.md)"

bash "$root/forges/guard.sh" "gh pr view 1" | grep -q allow || fail "shared guard should allow gh pr view"
if bash "$root/forges/guard.sh" "glab mr merge 3"; then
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
assert "cargo test" in skill and "./mvnw verify" in skill and "check-typescript.mjs" in skill
print("PASS: worker prompts and repo-build skill are readable")
PY

echo "All guardrail tests passed."
