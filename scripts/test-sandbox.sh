#!/usr/bin/env bash
# End-to-end CLI tests for standalone sandbox/t3-sandbox.sh and Gungnir's
# runtimes/t3/sandbox/factory-sandbox.sh using mock sbx, gh, and ssh binaries
# that enforce real sbx v0.54.0 primary-workspace rules, plus real sbx env plan
# validation when sbx is installed.
set -euo pipefail

root="$(cd "$(dirname "$0")/.." && pwd -P)"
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
  chmod -R u+w "$tmpdir" 2>/dev/null || true
  rm -rf "$tmpdir"
}
trap cleanup EXIT

mock_bin="$tmpdir/bin"
mock_state="$tmpdir/state"
mock_home="$tmpdir/sandbox-home"
mock_opt="$tmpdir/sandbox-opt"
mock_log="$tmpdir/calls.log"
mkdir -p "$mock_bin" "$mock_state" "$mock_home" "$mock_opt"

# Mock sbx binary: records all calls, enforces real sbx v0.54.0 create primary-workspace
# constraints, and executes `sbx exec` commands inside $mock_home.
cat > "$mock_bin/sbx" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
printf 'sbx %s\n' "$*" >> "$MOCK_LOG"
cmd="${1:-}"
shift || true

case "$cmd" in
  setup|secret|stop)
    exit 0
    ;;
  inspect)
    name="${1:-}"
    [ -f "$MOCK_STATE/exists-$name" ] || exit 1
    echo "{\"name\":\"$name\",\"status\":\"running\"}"
    exit 0
    ;;
  create)
    name=""
    declare -a positional=()
    while [ "$#" -gt 0 ]; do
      case "$1" in
        --name)
          name="$2"
          shift 2
          ;;
        --cpus|--memory|--template|--kit|--env|--publish)
          shift 2
          ;;
        --clone|--no-progress)
          shift
          ;;
        -*)
          shift
          ;;
        *)
          positional+=("$1")
          shift
          ;;
      esac
    done
    # positional[0] is agent; positional[1] (if present) is primary workspace.
    # Enforce real sbx v0.54.0 primary-workspace rules: no :TARGET and no :ro!
    if [ "${#positional[@]}" -ge 2 ]; then
      primary="${positional[1]}"
      if [[ "$primary" == *:* ]]; then
        echo "primary workspace must be read/write and mounted at its host path: $primary" >&2
        exit 1
      fi
    fi
    [ -n "$name" ] && touch "$MOCK_STATE/exists-$name"
    exit 0
    ;;
  run)
    name=""
    while [ "$#" -gt 0 ]; do
      if [ "$1" = "--name" ]; then
        name="$2"
        shift 2
      else
        shift
      fi
    done
    [ -n "$name" ] && touch "$MOCK_STATE/running-$name"
    echo "sbx-id-$name"
    exit 0
    ;;
  rm)
    name=""
    for arg in "$@"; do
      case "$arg" in
        -*) ;;
        *) name="$arg" ;;
      esac
    done
    rm -f "$MOCK_STATE/exists-$name" "$MOCK_STATE/running-$name"
    exit 0
    ;;
  exec)
    sbx_name="default"
    while [ "$#" -gt 0 ]; do
      case "$1" in
        --no-progress)
          echo "Error: unknown flag: --no-progress" >&2
          exit 1
          ;;
        -e|--env|--env-file|-u|--user|-w|--workdir)
          shift 2
          ;;
        -i|--interactive|-t|--tty)
          shift
          ;;
        --)
          shift
          break
          ;;
        -*)
          shift
          ;;
        *)
          sbx_name="$1"
          shift
          ;;
      esac
    done
    sbx_home="$MOCK_HOME/$sbx_name"
    mkdir -p "$sbx_home"
    exec_cmd="${1:-}"
    if [ "$exec_cmd" = "t3" ]; then
      shift
      printf 'sandbox-t3 %s\n' "$*" >> "$MOCK_LOG"
      if [ "${1:-}" = "--version" ]; then
        echo "0.99.0-mock"
        exit 0
      fi
      if [ "${1:-}" = "workflow" ] && [ "${MOCK_T3_SERVER_DOWN:-0}" = "1" ]; then
        echo "ThreadServerNotRunningError: No running T3 Code server uses /home/agent/.t3. Start T3 Code, then retry." >&2
        exit 1
      fi
      exit 0
    fi
    # In mountless tar staging tests, redirect /opt/gungnir into $MOCK_OPT/gungnir
    if [ "$exec_cmd" = "bash" ] && [ "${2:-}" = "-c" ] && [[ "${3:-}" == *'tar --no-same-owner -C "$target" -xf -'* ]]; then
      shift 3
      shift # --
      HOME="$sbx_home" PATH="$MOCK_BIN:$PATH" bash -c '
        set -euo pipefail
        target="$MOCK_OPT/gungnir"
        chmod -R u+w "$target" 2>/dev/null || true
        rm -rf "$target"
        mkdir -p "$target"
        tar --no-same-owner -C "$target" -xf -
        chmod -R a+rX,a-w "$target"
      '
      exit $?
    fi
    # In status check for /opt/gungnir/runtimes/t3/gungnir-factory.ts, satisfy from real repo or staged dir
    if [ "$exec_cmd" = "test" ] && [ "${2:-}" = "-f" ] && [ "${3:-}" = "/opt/gungnir/runtimes/t3/gungnir-factory.ts" ]; then
      [ -f "$MOCK_OPT/gungnir/runtimes/t3/gungnir-factory.ts" ] || [ -f "$MOCK_FACTORY_ROOT/runtimes/t3/gungnir-factory.ts" ]
      exit $?
    fi
    HOME="$sbx_home" PATH="$MOCK_BIN:$PATH" "$@"
    exit $?
    ;;
  *)
    exit 0
    ;;
esac
EOF

cat > "$mock_bin/t3" <<'EOF'
#!/usr/bin/env bash
printf 'sandbox-t3 %s\n' "$*" >> "$MOCK_LOG"
if [ "${1:-}" = "--version" ]; then
  echo "0.99.0-mock"
fi
exit 0
EOF

cat > "$mock_bin/gh" <<'EOF'
#!/usr/bin/env bash
printf 'gh %s\n' "$*" >> "$MOCK_LOG"
if [ "${1:-}" = "auth" ] && [ "${2:-}" = "status" ]; then
  if [ "${MOCK_GH_UNAUTH:-0}" = "1" ]; then
    exit 1
  fi
  echo "Logged in to github.com"
  exit 0
fi
exit 0
EOF

cat > "$mock_bin/ssh" <<'EOF'
#!/usr/bin/env bash
printf 'ssh %s\n' "$*" >> "$MOCK_LOG"
exit 0
EOF

chmod +x "$mock_bin/sbx" "$mock_bin/t3" "$mock_bin/gh" "$mock_bin/ssh"

export MOCK_LOG="$mock_log"
export MOCK_STATE="$mock_state"
export MOCK_HOME="$mock_home"
export MOCK_OPT="$mock_opt"
export MOCK_BIN="$mock_bin"
export MOCK_FACTORY_ROOT="$root"
export SBX_BIN="$mock_bin/sbx"
export GH_BIN="$mock_bin/gh"
export SSH_BIN="$mock_bin/ssh"

# Create a completely non-Gungnir target Git repo + a non-Git dir
target_repo="$tmpdir/my-app"
mkdir -p "$target_repo"
git -C "$target_repo" init -q -b main
git -C "$target_repo" config user.name "Test User"
git -C "$target_repo" config user.email "test@example.test"
echo "hello" > "$target_repo/README.md"
git -C "$target_repo" add README.md
git -C "$target_repo" commit -q -m "init"

non_git_dir="$tmpdir/not-a-repo"
mkdir -p "$non_git_dir"

# --- 1. Standalone modularity test: copy ONLY sandbox/ into an isolated folder ---
standalone_dir="$tmpdir/standalone-only"
mkdir -p "$standalone_dir"
cp -R "$root/sandbox" "$standalone_dir/sandbox"
chmod +x "$standalone_dir/sandbox/t3-sandbox.sh"

: > "$mock_log"
"$standalone_dir/sandbox/t3-sandbox.sh" up \
  --name my-app-box \
  --workspace "$target_repo" \
  --agent codex \
  --cpus 4 \
  --memory 8g \
  --enable-workflows >/dev/null

grep -q '^sbx setup ssh$' "$mock_log" || fail "standalone up should run sbx setup ssh"
grep -q "^sbx secret set github --sandbox my-app-box --force --command $mock_bin/gh auth token$" "$mock_log" \
  || fail "standalone up should scope github secret to --sandbox my-app-box:\n$(cat "$mock_log")"
grep -q "^sbx create --name my-app-box --clone --cpus 4 --memory 8g --kit docker.io/sbx/t3code:latest codex $target_repo$" "$mock_log" \
  || fail "standalone create args mismatch: $(cat "$mock_log")"
grep -q '^sbx run -d --no-progress --name my-app-box$' "$mock_log" || fail "standalone up should start sandbox detached"
grep -q "^sandbox-t3 project add $target_repo$" "$mock_log" || fail "standalone up should register project with t3"

# Verify ~/.t3/userdata/settings.json has workflowsEnabled=true
python3 - "$mock_home/my-app-box/.t3/userdata/settings.json" <<'PY'
import json, pathlib, sys
data = json.loads(pathlib.Path(sys.argv[1]).read_text(encoding="utf-8"))
assert data.get("workflowsEnabled") is True, data
PY
pass "standalone sandbox/t3-sandbox.sh works without any Gungnir factory files"

# Re-running `up` on an existing sandbox must reuse it (no second `sbx create`)
: > "$mock_log"
"$standalone_dir/sandbox/t3-sandbox.sh" up --name my-app-box --workspace "$target_repo" --auth none >/dev/null
if grep -q '^sbx create ' "$mock_log"; then
  fail "standalone up should reuse existing sandbox instead of recreating"
fi
grep -q '^sbx run -d --no-progress --name my-app-box$' "$mock_log" || fail "reuse should still ensure detached start"
pass "standalone up is idempotent and reuses existing sandbox"

# Mountless mode, direct mode, ssh, exec, sync-git, dry-run
: > "$mock_log"
"$standalone_dir/sandbox/t3-sandbox.sh" up --name scratch --mountless --auth none --no-ssh-setup >/dev/null
grep -q '^sbx create --name scratch --kit docker.io/sbx/t3code:latest claude$' "$mock_log" \
  || fail "mountless create args mismatch: $(cat "$mock_log")"

: > "$mock_log"
"$standalone_dir/sandbox/t3-sandbox.sh" up --name direct-box --direct --workspace "$non_git_dir" --auth none --no-ssh-setup >/dev/null
grep -q "^sbx create --name direct-box --kit docker.io/sbx/t3code:latest claude $non_git_dir$" "$mock_log" \
  || fail "direct create args mismatch: $(cat "$mock_log")"

: > "$mock_log"
"$standalone_dir/sandbox/t3-sandbox.sh" ssh --name my-app-box -- uname -a >/dev/null
"$standalone_dir/sandbox/t3-sandbox.sh" exec --name my-app-box -- true >/dev/null
"$standalone_dir/sandbox/t3-sandbox.sh" up --name dry-box --workspace "$target_repo" --dry-run >/dev/null
grep -q '^ssh my-app-box.sbx uname -a$' "$mock_log" || fail "ssh command mismatch"
grep -q '^sbx exec my-app-box -- true$' "$mock_log" || fail "exec command mismatch"
if grep -q 'dry-box' "$mock_log"; then
  fail "--dry-run must not execute sbx"
fi
pass "standalone supports --mountless, --direct, ssh, exec, and --dry-run"

# Negative validations: mountless + extra mount, clone on non-git, unauth github, invalid mount targets/names
if "$standalone_dir/sandbox/t3-sandbox.sh" up --name bad --mountless --ro-mount "$target_repo:/opt/x" --auth none --no-ssh-setup 2>/dev/null; then
  fail "must reject --mountless combined with --ro-mount"
fi
if "$standalone_dir/sandbox/t3-sandbox.sh" up --name bad --clone --workspace "$non_git_dir" --auth none --no-ssh-setup 2>/dev/null; then
  fail "must reject --clone on a non-git directory"
fi
if MOCK_GH_UNAUTH=1 "$standalone_dir/sandbox/t3-sandbox.sh" up --name bad --workspace "$target_repo" --auth github --no-ssh-setup 2>/dev/null; then
  fail "must reject --auth github when gh is unauthenticated"
fi
for bad_target in "relative/path" "/" "//" "/opt/.." "/opt/a:b"; do
  if "$standalone_dir/sandbox/t3-sandbox.sh" up --name bad --workspace "$target_repo" --ro-mount "$target_repo:$bad_target" 2>/dev/null; then
    fail "must reject invalid --ro-mount target: $bad_target"
  fi
done
for bad_name in "../evil" "bad_underscore" "default" "a" "-leading"; do
  if "$standalone_dir/sandbox/t3-sandbox.sh" up --name "$bad_name" --workspace "$target_repo" --auth none --no-ssh-setup 2>/dev/null; then
    fail "must reject invalid sandbox name: $bad_name"
  fi
done
pass "standalone rejects invalid mounts, non-git clone, unauth github, and invalid sandbox names"

# --- 2. Gungnir factory shared-sandbox wrapper tests ---
: > "$mock_log"

GUNGNIR_MODEL_IMPLEMENTER="claude-sonnet-4-6" \
  GUNGNIR_DEFERRED_POLISH="true" \
  GUNGNIR_MAX_POLISH_PASSES="2" \
  GUNGNIR_POLISH_FIX_CMD="none" \
  "$root/runtimes/t3/sandbox/factory-sandbox.sh" up \
  --name gungnir-shared \
  --repo "$target_repo" \
  --env "GUNGNIR_MODEL_IMPLEMENTER=claude-opus-4-6" \
  --no-install-deps >/dev/null

# Verify single shared sandbox created with read-only /opt/gungnir mount, T3CODE_WORKFLOWS, forwarded polish vars, and CLI --env after host env
grep -q "^sbx create --name gungnir-shared --clone --kit docker.io/sbx/t3code:latest .*--env T3CODE_WORKFLOWS=/opt/gungnir/runtimes/t3 .*--env GUNGNIR_FACTORY_ROOT=/opt/gungnir .*--env GUNGNIR_SANDBOX=1 .*--env GUNGNIR_SANDBOX_NAME=gungnir-shared .*--env GUNGNIR_MODEL_IMPLEMENTER=claude-sonnet-4-6 .*--env GUNGNIR_MODEL_IMPLEMENTER=claude-opus-4-6 claude $target_repo $root:/opt/gungnir:ro$" "$mock_log" \
  || fail "factory-sandbox create command mismatch:\n$(cat "$mock_log")"
grep -q -- "--env GUNGNIR_DEFERRED_POLISH=true" "$mock_log" || fail "missing forwarded GUNGNIR_DEFERRED_POLISH"
grep -q -- "--env GUNGNIR_MAX_POLISH_PASSES=2" "$mock_log" || fail "missing forwarded GUNGNIR_MAX_POLISH_PASSES"
grep -q -- "--env GUNGNIR_POLISH_FIX_CMD=none" "$mock_log" || fail "missing forwarded GUNGNIR_POLISH_FIX_CMD"

# Verify workflow loaders (0444) & service.env installed in sandbox home
for wf in gungnir-factory.ts gungnir-lite.ts; do
  loader="$mock_home/gungnir-shared/.t3/workflows/$wf"
  [ -f "$loader" ] || fail "missing workflow loader $wf in sandbox"
  [ ! -w "$loader" ] || fail "workflow loader $wf should be read-only (0444)"
  grep -q "import \"/opt/gungnir/runtimes/t3/$wf\";" "$loader" \
    || fail "workflow loader $wf missing /opt/gungnir import"
done
grep -q '^T3CODE_WORKFLOWS=/opt/gungnir/runtimes/t3$' "$mock_home/gungnir-shared/.t3/service.env" || fail "service.env missing T3CODE_WORKFLOWS"
grep -q '^GUNGNIR_FACTORY_ROOT=/opt/gungnir$' "$mock_home/gungnir-shared/.t3/service.env" || fail "service.env missing GUNGNIR_FACTORY_ROOT"
grep -q '^GUNGNIR_SANDBOX=1$' "$mock_home/gungnir-shared/.t3/service.env" || fail "service.env missing GUNGNIR_SANDBOX"
grep -q "^GUNGNIR_REPO_PATH=$target_repo$" "$mock_home/gungnir-shared/.t3/service.env" || fail "service.env missing GUNGNIR_REPO_PATH"
pass "factory-sandbox.sh provisions one shared sandbox with read-only /opt/gungnir, T3CODE_WORKFLOWS, and CLI --env precedence"

# Test mountless factory sandbox (stages /opt/gungnir without violating sbx primary-workspace rule)
: > "$mock_log"
"$root/runtimes/t3/sandbox/factory-sandbox.sh" up \
  --name gungnir-mountless \
  --mountless \
  --auth none \
  --no-ssh-setup \
  --no-install-deps >/dev/null
[ -f "$mock_opt/gungnir/runtimes/t3/gungnir-factory.ts" ] || fail "mountless factory-sandbox should stage /opt/gungnir"
if [ -w "$mock_opt/gungnir/runtimes/t3/gungnir-factory.ts" ]; then
  fail "staged /opt/gungnir should be read-only"
fi
pass "factory-sandbox.sh --mountless creates valid mountless sandbox and stages read-only /opt/gungnir"

# Test self-hosting (--repo == factory root)
: > "$mock_log"
"$root/runtimes/t3/sandbox/factory-sandbox.sh" up \
  --name gungnir-self \
  --repo "$root" \
  --auth none \
  --no-ssh-setup \
  --no-install-deps >/dev/null
grep -q "claude $root $root:/opt/gungnir:ro$" "$mock_log" || fail "self-hosting create args mismatch:\n$(cat "$mock_log")"
pass "factory-sandbox.sh supports self-hosting (--repo == factory root)"

# Test run-issue with positional issue AFTER flags AND omitted --repo (reads saved GUNGNIR_REPO_PATH!)
: > "$mock_log"
"$root/runtimes/t3/sandbox/factory-sandbox.sh" run-issue \
  --name gungnir-shared \
  --forge github \
  --base-branch main \
  --runtime-mode full-access \
  42 >/dev/null

grep -q 'sandbox-t3 workflow start gungnir-factory --input .*--key issue/42/' "$mock_log" \
  || fail "run-issue did not invoke t3 workflow start:\n$(cat "$mock_log")"
grep -q '"issue":42' "$mock_log" || fail "run-issue payload missing issue number"
grep -q "\"repoPath\":\"$target_repo\"" "$mock_log" || fail "run-issue should resolve saved repoPath from service.env:\n$(cat "$mock_log")"
grep -q '"factoryRoot":"/opt/gungnir"' "$mock_log" || fail "run-issue payload missing /opt/gungnir factoryRoot"
grep -q '"implementerRuntimeMode":"full-access"' "$mock_log" || fail "run-issue payload missing implementerRuntimeMode"
pass "factory-sandbox.sh run-issue supports flexible arg order and saved sandbox repoPath"

# Test actionable error hint when T3 server isn't running inside sandbox yet
err_out="$(MOCK_T3_SERVER_DOWN=1 "$root/runtimes/t3/sandbox/factory-sandbox.sh" run-issue 42 --name gungnir-shared 2>&1 || true)"
printf '%s' "$err_out" | grep -q 'factory-sandbox.sh serve --name gungnir-shared' \
  || fail "expected actionable hint when T3 server is not running, got:\n$err_out"
pass "factory-sandbox.sh prints actionable hint when T3 server is not running"

# Test serve subcommand passes T3CODE_WORKFLOWS, GUNGNIR_SANDBOX=1, and saved GUNGNIR_REPO_PATH
: > "$mock_log"
"$root/runtimes/t3/sandbox/factory-sandbox.sh" serve --name gungnir-shared --port 3888 >/dev/null
grep -q "sbx exec -e T3CODE_WORKFLOWS=/opt/gungnir/runtimes/t3 -e GUNGNIR_FACTORY_ROOT=/opt/gungnir -e GUNGNIR_SANDBOX=1 -e GUNGNIR_SANDBOX_NAME=gungnir-shared -e GUNGNIR_REPO_PATH=$target_repo gungnir-shared -- t3 serve --no-browser --host 127.0.0.1 --port 3888" "$mock_log" \
  || fail "serve command mismatch:\n$(cat "$mock_log")"
pass "factory-sandbox.sh serve launches headless t3 serve with T3CODE_WORKFLOWS and GUNGNIR_REPO_PATH"

# Negative validations on run-issue
if "$root/runtimes/t3/sandbox/factory-sandbox.sh" run-issue 0 --name gungnir-shared 2>/dev/null; then
  fail "run-issue must reject issue 0"
fi
if "$root/runtimes/t3/sandbox/factory-sandbox.sh" run-issue not-a-number --name gungnir-shared 2>/dev/null; then
  fail "run-issue must reject non-integer issue"
fi
if "$root/runtimes/t3/sandbox/factory-sandbox.sh" run-issue 42 --name --cloud 2>/dev/null; then
  fail "run-issue must reject flag-like sandbox name"
fi
pass "factory-sandbox.sh run-issue validates issue numbers and sandbox names"

# Test list, show (positional after flags), questions, status (verifies factory & T3 server), stop, rm
: > "$mock_log"
"$root/runtimes/t3/sandbox/factory-sandbox.sh" list --name gungnir-shared >/dev/null
"$root/runtimes/t3/sandbox/factory-sandbox.sh" show --name gungnir-shared run-123 >/dev/null
"$root/runtimes/t3/sandbox/factory-sandbox.sh" questions --name gungnir-shared >/dev/null
status_out="$("$root/runtimes/t3/sandbox/factory-sandbox.sh" status --name gungnir-shared)"
"$root/runtimes/t3/sandbox/factory-sandbox.sh" stop --name gungnir-shared >/dev/null
"$root/runtimes/t3/sandbox/factory-sandbox.sh" rm --name gungnir-shared --force >/dev/null

grep -q '^sandbox-t3 workflow list' "$mock_log" || fail "list delegation failed"
grep -q '^sandbox-t3 workflow show run-123' "$mock_log" || fail "show delegation failed"
grep -q '^sandbox-t3 workflow questions' "$mock_log" || fail "questions delegation failed"
printf '%s' "$status_out" | grep -q 'T3 server: running' || fail "status should report T3 server status:\n$status_out"
grep -q '^ssh -o BatchMode=yes -o ConnectTimeout=5 gungnir-shared.sbx true$' "$mock_log" || fail "status SSH check failed"
grep -q '^sbx stop gungnir-shared$' "$mock_log" || fail "stop delegation failed"
grep -q '^sbx rm --force gungnir-shared$' "$mock_log" || fail "rm delegation failed"
pass "factory-sandbox.sh lifecycle, status, and workflow commands delegate cleanly"

# --- 3. Real sbx env plan check when real sbx is installed ---
if command -v sbx >/dev/null 2>&1; then
  sbx env plan "$root/sandbox/sbxenv.yaml" --env-arg "workspace=$target_repo" --env-arg "name=sbx-plan-check" >/dev/null
  pass "real sbx CLI validated sandbox/sbxenv.yaml via sbx env plan"
fi

echo "All sandbox CLI tests passed."
