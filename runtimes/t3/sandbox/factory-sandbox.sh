#!/usr/bin/env bash
# Gungnir Factory shared Docker Sandbox manager (integrated with T3 Code).
#
# Composes on top of the standalone `sandbox/t3-sandbox.sh` setup so the entire
# Gungnir factory (workflow engine, persistent implementer, deterministic builds,
# four fresh-context reviewers, risk assessor, and concurrent issue worktrees)
# shares ONE single isolated Docker Sandbox microVM.
#
# Security boundary:
#   - The Docker Sandbox microVM isolates the host OS, host Docker daemon, and
#     host working tree (in --clone mode).
#   - In --clone / --direct modes, the host Gungnir factory tree is mounted
#     read-only at /opt/gungnir so nothing inside the sandbox can mutate the
#     host checkout. In --mountless mode, a root-owned read-only copy is staged
#     at /opt/gungnir.
#   - Because T3 and the implementer share one UID inside the single sandbox,
#     forge branch protection, pull_request_target, CODEOWNERS, and human merge
#     gates remain the authoritative enforcement boundary.
#
# Usage:
#   runtimes/t3/sandbox/factory-sandbox.sh <command> [options] [-- <args...>]
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
DEFAULT_FACTORY_ROOT="$(cd "$SCRIPT_DIR/../../.." && pwd -P)"
BASE_SANDBOX_CLI="${T3_SANDBOX_CLI:-$DEFAULT_FACTORY_ROOT/sandbox/t3-sandbox.sh}"
SBX_BIN="${SBX_BIN:-sbx}"

NAME="${GUNGNIR_SANDBOX_NAME:-gungnir-factory}"
FACTORY_ROOT="${GUNGNIR_FACTORY_ROOT:-$DEFAULT_FACTORY_ROOT}"
FACTORY_MOUNT_TARGET="/opt/gungnir"
REPO_PATH="${GUNGNIR_REPO_PATH:-}"
REPO_PATH_EXPLICIT=0
AGENT="${T3_SANDBOX_AGENT:-claude}"
WORKSPACE_MODE="clone" # clone | direct | mountless
CPUS=""
MEMORY=""
TEMPLATE=""
AUTH_MODE="auto"
SSH_SETUP=1
INSTALL_DEPS="auto" # auto | always | never
FORCE=0
DRY_RUN=0
SERVE_PORT="3773"

# run-issue options
ISSUE_NUMBER=""
FORGE=""
REPO_SLUG=""
BASE_BRANCH=""
AUTO_MERGE_LOW_RISK=""
IMPLEMENTER_RUNTIME_MODE=""

declare -a EXTRA_KITS=()
declare -a EXTRA_ENVS=()
declare -a EXTRA_MOUNTS=()
declare -a EXTRA_PORTS=()
declare -a PASSTHROUGH=()

usage() {
  cat <<'EOF'
Usage: runtimes/t3/sandbox/factory-sandbox.sh <command> [options] [-- <args...>]

Runs the entire Gungnir factory inside one shared Docker Sandbox integrated with T3 Code.
Built on top of the standalone `sandbox/t3-sandbox.sh` module.

Commands:
  up                    Create/start the shared factory sandbox and wire Gungnir into T3
  serve                 Start a headless `t3 serve` inside the shared sandbox (alternative to T3 Desktop SSH)
  run-issue <number>    Start a `gungnir-factory` T3 workflow run inside the shared sandbox
  list                  List T3 workflow runs inside the shared sandbox
  show <run-id>         Show a T3 workflow run inside the shared sandbox
  questions             List pending human-approval questions (`ask`) inside the sandbox
  status                Show sandbox, SSH, and T3 server/workflow readiness
  ssh [-- cmd...]       Open SSH to <name>.sbx (or run a command)
  exec -- cmd...        Run a command inside the shared sandbox via `sbx exec`
  sync-git              Fetch branches from clone-mode sandbox into the host repo
  stop                  Stop the shared sandbox (keeps filesystem & worktrees)
  rm                    Remove the shared sandbox (pass --force to skip confirmation)
  help                  Show this help text

Common options:
  --name <name>                 Shared sandbox name (default: gungnir-factory)
  --repo <path>                 Target repository path on host (default: current directory for up; saved sandbox path for run-issue)
  --factory-root <path>         Gungnir factory root on host (default: this Gungnir checkout)
  --agent <agent>               Agent workload: claude, codex, opencode, ... (default: claude)
  --clone                       Use an isolated Git clone inside the sandbox (default)
  --direct                      Direct read-write bind mount of the target repository
  --mountless                   Create a mountless sandbox (stages a root-owned read-only copy of Gungnir at /opt/gungnir)
  --ro-mount <host>:<target>    Extra read-only host mount (repeatable; clone/direct only)
  --rw-mount <host>:<target>    Extra read-write host mount (repeatable; clone/direct only)
  --kit <ref>                   Extra sbx mixin kit (repeatable)
  --env <KEY=VALUE>             Extra sandbox environment variable (repeatable; overrides host GUNGNIR_* env)
  --publish <host:sandbox>      Publish a sandbox port on the host (repeatable)
  --cpus <n>                    CPU count for the shared microVM
  --memory <size>               Memory limit (e.g. 8g)
  --template <image>            Custom base template image
  --auth <auto|github|none>     Sandbox-scoped host-proxied forge auth (default: auto)
  --install-deps                Install Gungnir Python validation deps inside the sandbox
  --no-install-deps             Skip installing Python validation deps inside the sandbox
  --no-ssh-setup                Skip `sbx setup ssh`
  --port <port>                 Port for `serve` (default: 3773)
  --force                       Skip confirmation on `rm`
  --dry-run                     Print commands without executing them

Options for `run-issue`:
  --forge <github|gitlab>       Override detected forge
  --repo-slug <owner/repo>      Override detected forge repository slug
  --base-branch <branch>        Override base branch (default: main)
  --auto-merge-low-risk         Opt in to verified low-risk auto-merge
  --runtime-mode <mode>         Override implementer T3 runtime mode (default in sandbox: full-access)

Note: For a standalone T3 + Docker Sandbox WITHOUT Gungnir, use `sandbox/t3-sandbox.sh` directly.
EOF
}

die() {
  echo "error: $*" >&2
  exit 1
}

log() {
  echo "[gungnir-sandbox] $*"
}

validate_sandbox_name() {
  local candidate="$1"
  if [ "${#candidate}" -lt 2 ] || [ "${#candidate}" -gt 63 ] || [ "$candidate" = "default" ]; then
    die "Invalid sandbox name '$candidate': must be 2-63 chars (letters, digits, '-', '.') and not 'default'."
  fi
  [[ "$candidate" =~ ^[A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?(\.[A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?)*$ ]] || \
    die "Invalid sandbox name '$candidate': use 2-63 ASCII letters, digits, hyphens, or periods (each dot-separated part must start and end with a letter or digit)."
}

run_cmd() {
  if [ "$DRY_RUN" -eq 1 ]; then
    printf '[dry-run]'
    for arg in "$@"; do
      printf ' %q' "$arg"
    done
    printf '\n'
    return 0
  fi
  "$@"
}

resolve_abs_dir() {
  local dir="$1"
  [ -d "$dir" ] || die "Directory does not exist: $dir"
  (cd "$dir" && pwd -P)
}

collect_forwarded_gungnir_envs() {
  local -a host_envs=()
  local var
  while IFS= read -r var; do
    case "$var" in
      GUNGNIR_MODEL|GUNGNIR_PROVIDER|GUNGNIR_MODEL_*|GUNGNIR_PROVIDER_*|GUNGNIR_BUILD_CMD|GUNGNIR_FAST_BUILD_CMD|GUNGNIR_POLISH_FIX_CMD|GUNGNIR_POLISH_VERIFY_CMD|GUNGNIR_DEFERRED_POLISH|GUNGNIR_MAX_POLISH_PASSES|GUNGNIR_AUDIT_CONVENTIONS|GUNGNIR_BASE_BRANCH|GUNGNIR_AUTO_MERGE_LOW_RISK|GUNGNIR_IMPLEMENTER_RUNTIME_MODE)
        if [ -n "${!var:-}" ]; then
          host_envs+=("${var}=${!var}")
        fi
        ;;
    esac
  done < <(compgen -e)
  # Prepend host defaults so explicit CLI --env flags always take precedence.
  if [ "${#host_envs[@]}" -gt 0 ]; then
    EXTRA_ENVS=("${host_envs[@]}" ${EXTRA_ENVS[@]+"${EXTRA_ENVS[@]}"})
  fi
}

stage_factory_into_mountless_sandbox() {
  local sandbox_name="$1"
  local abs_factory="$2"
  log "Staging root-owned read-only copy of Gungnir at ${FACTORY_MOUNT_TARGET} inside mountless sandbox '$sandbox_name'"
  if [ "$DRY_RUN" -eq 1 ]; then
    printf '[dry-run] tar -C %q --exclude=.git --exclude=.gungnir -cf - . | %q exec -i -u root %q -- bash -c ...\n' \
      "$abs_factory" "$SBX_BIN" "$sandbox_name"
    return 0
  fi
  tar -C "$abs_factory" --exclude=.git --exclude=.gungnir -cf - . | \
    "$SBX_BIN" exec -i -u root "$sandbox_name" -- bash -c '
      set -euo pipefail
      target="$1"
      rm -rf "$target"
      mkdir -p "$target"
      tar --no-same-owner -C "$target" -xf -
      chmod -R a+rX,a-w "$target"
    ' -- "$FACTORY_MOUNT_TARGET"
}

install_factory_workflow_in_sandbox() {
  local sandbox_name="$1"
  local sandbox_repo="$2"
  local install_script
  install_script='
set -euo pipefail
FACTORY_DIR="$1"
SANDBOX_NAME="$2"
REPO_PATH="$3"
WORKFLOWS_DIR="${FACTORY_DIR}/runtimes/t3"

mkdir -p "$HOME/.t3/workflows" "$HOME/.t3"

# Fallback loaders for SSH-started T3 servers that do not inherit T3CODE_WORKFLOWS.
# Preferred path is T3CODE_WORKFLOWS=/opt/gungnir/runtimes/t3 (set below).
for WF_FILE in gungnir-factory.ts gungnir-lite.ts; do
  LOADER="$HOME/.t3/workflows/${WF_FILE}"
  rm -f "$LOADER"
  cat > "$LOADER" <<EOF
// Managed by Gungnir factory-sandbox.sh — loads the read-only Gungnir workflow.
import "${FACTORY_DIR}/runtimes/t3/${WF_FILE}";
EOF
  chmod 444 "$LOADER"
done

# Persist defaults in ~/.t3/service.env (used by T3 background services & factory-sandbox.sh helpers)
SERVICE_ENV="$HOME/.t3/service.env"
touch "$SERVICE_ENV"
python3 - "$SERVICE_ENV" "$FACTORY_DIR" "$SANDBOX_NAME" "$REPO_PATH" "$WORKFLOWS_DIR" <<"PY"
import pathlib, sys
path = pathlib.Path(sys.argv[1])
updates = {
    "T3CODE_WORKFLOWS": sys.argv[5],
    "GUNGNIR_FACTORY_ROOT": sys.argv[2],
    "GUNGNIR_SANDBOX": "1",
    "GUNGNIR_SANDBOX_NAME": sys.argv[3],
    "GUNGNIR_REPO_PATH": sys.argv[4],
}
def fmt(v: str) -> str:
    if "\n" in v or "\r" in v:
        raise ValueError(f"Newlines are not allowed in service.env values: {v!r}")
    if any(ch in v for ch in (" ", "\t", "#", "\"", chr(39), "\\")):
        escaped = v.replace("\\", "\\\\").replace("\"", "\\\"")
        return f"\"{escaped}\""
    return v
lines = path.read_text(encoding="utf-8").splitlines() if path.exists() else []
kept = [line for line in lines if not any(line.startswith(f"{k}=") for k in updates)]
for k, v in updates.items():
    kept.append(f"{k}={fmt(v)}")
path.write_text("\n".join(kept) + "\n", encoding="utf-8")
PY

# Persist defaults in /etc/sandbox-persistent.sh if writable (sourced by bash login/agent shells)
PERSISTENT="/etc/sandbox-persistent.sh"
if [ -w "$PERSISTENT" ] || [ -w "$(dirname "$PERSISTENT")" ]; then
  python3 - "$PERSISTENT" "$FACTORY_DIR" "$SANDBOX_NAME" "$REPO_PATH" "$WORKFLOWS_DIR" <<"PY"
import pathlib, shlex, sys
path = pathlib.Path(sys.argv[1])
start_mark = "# >>> gungnir-factory (managed) >>>"
end_mark = "# <<< gungnir-factory (managed) <<<"
block = "\n".join([
    start_mark,
    f"export T3CODE_WORKFLOWS={shlex.quote(sys.argv[5])}",
    f"export GUNGNIR_FACTORY_ROOT={shlex.quote(sys.argv[2])}",
    "export GUNGNIR_SANDBOX=1",
    f"export GUNGNIR_SANDBOX_NAME={shlex.quote(sys.argv[3])}",
    f"export GUNGNIR_REPO_PATH={shlex.quote(sys.argv[4])}",
    end_mark,
])
text = path.read_text(encoding="utf-8") if path.exists() else ""
if start_mark in text and end_mark in text:
    before = text.split(start_mark, 1)[0].rstrip("\n")
    after = text.split(end_mark, 1)[1].lstrip("\n")
    parts = [p for p in [before, block, after] if p]
    out = "\n".join(parts) + "\n"
else:
    out = (text.rstrip("\n") + "\n\n" + block + "\n") if text.strip() else (block + "\n")
path.write_text(out, encoding="utf-8")
PY
fi
'
  log "Installing Gungnir T3 workflow config in '$sandbox_name'"
  run_cmd "$SBX_BIN" exec "$sandbox_name" -- bash -c "$install_script" -- \
    "$FACTORY_MOUNT_TARGET" "$sandbox_name" "$sandbox_repo"
}

maybe_install_validation_deps() {
  local sandbox_name="$1"
  local abs_repo="$2"
  local should_install=0
  case "$INSTALL_DEPS" in
    always) should_install=1 ;;
    never) should_install=0 ;;
    auto)
      if [ -n "$abs_repo" ] && [ -f "$abs_repo/scripts/validate-factory.py" ]; then
        should_install=1
      fi
      ;;
  esac
  if [ "$should_install" -eq 0 ]; then
    return 0
  fi
  log "Ensuring Python factory validation deps (pyyaml, jsonschema, referencing) inside '$sandbox_name'"
  run_cmd "$SBX_BIN" exec "$sandbox_name" -- bash -c '
    python3 -c "import yaml, jsonschema, referencing" >/dev/null 2>&1 || \
      python3 -m pip install --quiet --break-system-packages pyyaml jsonschema referencing || \
      python3 -m pip install --quiet --user pyyaml jsonschema referencing
  '
}

read_saved_sandbox_repo_path() {
  local sandbox_name="$1"
  if [ "$DRY_RUN" -eq 1 ]; then
    return 0
  fi
  "$SBX_BIN" exec "$sandbox_name" -- python3 -c '
import pathlib, shlex
p = pathlib.Path.home() / ".t3" / "service.env"
if not p.exists():
    raise SystemExit(0)
for line in p.read_text(encoding="utf-8").splitlines():
    if line.startswith("GUNGNIR_REPO_PATH="):
        val = line.split("=", 1)[1].strip()
        if len(val) >= 2 and val[0] == val[-1] and val[0] in ("\"", "\x27"):
            val = shlex.split(val)[0]
        print(val)
        break
' 2>/dev/null || true
}

run_t3_workflow_cmd() {
  local sandbox_name="$1"
  shift
  validate_sandbox_name "$sandbox_name"
  if [ "$DRY_RUN" -eq 1 ]; then
    run_cmd "$SBX_BIN" exec "$sandbox_name" -- t3 workflow "$@"
    return 0
  fi
  local out rc
  set +e
  out="$("$SBX_BIN" exec "$sandbox_name" -- t3 workflow "$@" 2>&1)"
  rc=$?
  set -e
  if [ -n "$out" ]; then
    printf '%s\n' "$out"
  fi
  if [ "$rc" -ne 0 ]; then
    if printf '%s' "$out" | grep -qiE "No running T3 Code server|ThreadServerNotRunningError"; then
      cat >&2 <<EOF

hint: No T3 Code server is running inside sandbox '${sandbox_name}' yet.
Start one using either:
  1. Connect T3 Code Desktop/Web to SSH environment '${sandbox_name}.sbx' (recommended), OR
  2. Run a headless server in another terminal:
       runtimes/t3/sandbox/factory-sandbox.sh serve --name ${sandbox_name}
EOF
    fi
    return "$rc"
  fi
}

cmd_up() {
  [ -x "$BASE_SANDBOX_CLI" ] || die "Base sandbox CLI not found or not executable: $BASE_SANDBOX_CLI"
  validate_sandbox_name "$NAME"

  local abs_factory
  abs_factory="$(resolve_abs_dir "$FACTORY_ROOT")"
  [ -f "$abs_factory/runtimes/t3/gungnir-factory.ts" ] || die "Factory root missing runtimes/t3/gungnir-factory.ts: $abs_factory"
  [ -f "$abs_factory/runtimes/t3/gungnir-lite.ts" ] || die "Factory root missing runtimes/t3/gungnir-lite.ts: $abs_factory"

  if [ "$WORKSPACE_MODE" = "mountless" ] && [ "${#EXTRA_MOUNTS[@]}" -gt 0 ]; then
    die "--mountless cannot be combined with --ro-mount/--rw-mount (sbx create requires a primary host workspace before extra mounts)."
  fi

  local abs_repo=""
  local sandbox_repo=""
  if [ "$WORKSPACE_MODE" != "mountless" ]; then
    abs_repo="$(resolve_abs_dir "${REPO_PATH:-.}")"
    sandbox_repo="$abs_repo"
  else
    sandbox_repo="/home/agent/workspace"
  fi

  collect_forwarded_gungnir_envs

  local -a base_args=("up" "--name" "$NAME" "--agent" "$AGENT" "--auth" "$AUTH_MODE" "--enable-workflows")
  case "$WORKSPACE_MODE" in
    clone)
      base_args+=("--clone" "--workspace" "$abs_repo")
      base_args+=("--ro-mount" "${abs_factory}:${FACTORY_MOUNT_TARGET}")
      ;;
    direct)
      base_args+=("--direct" "--workspace" "$abs_repo")
      base_args+=("--ro-mount" "${abs_factory}:${FACTORY_MOUNT_TARGET}")
      ;;
    mountless)
      base_args+=("--mountless")
      ;;
  esac
  base_args+=("--env" "T3CODE_WORKFLOWS=${FACTORY_MOUNT_TARGET}/runtimes/t3")
  base_args+=("--env" "GUNGNIR_FACTORY_ROOT=${FACTORY_MOUNT_TARGET}")
  base_args+=("--env" "GUNGNIR_SANDBOX=1")
  base_args+=("--env" "GUNGNIR_SANDBOX_NAME=${NAME}")
  base_args+=("--env" "GUNGNIR_REPO_PATH=${sandbox_repo}")

  if [ -n "$CPUS" ]; then base_args+=("--cpus" "$CPUS"); fi
  if [ -n "$MEMORY" ]; then base_args+=("--memory" "$MEMORY"); fi
  if [ -n "$TEMPLATE" ]; then base_args+=("--template" "$TEMPLATE"); fi
  if [ "$SSH_SETUP" -eq 0 ]; then base_args+=("--no-ssh-setup"); fi
  if [ "$DRY_RUN" -eq 1 ]; then base_args+=("--dry-run"); fi

  local item
  for item in ${EXTRA_KITS[@]+"${EXTRA_KITS[@]}"}; do base_args+=("--kit" "$item"); done
  for item in ${EXTRA_ENVS[@]+"${EXTRA_ENVS[@]}"}; do base_args+=("--env" "$item"); done
  for item in ${EXTRA_PORTS[@]+"${EXTRA_PORTS[@]}"}; do base_args+=("--publish" "$item"); done
  for item in ${EXTRA_MOUNTS[@]+"${EXTRA_MOUNTS[@]}"}; do
    local mode="${item%%|*}"
    local spec="${item#*|}"
    if [ "$mode" = "ro" ]; then
      base_args+=("--ro-mount" "$spec")
    else
      base_args+=("--rw-mount" "$spec")
    fi
  done

  log "Provisioning shared sandbox '$NAME' via sandbox/t3-sandbox.sh"
  "$BASE_SANDBOX_CLI" "${base_args[@]}"

  if [ "$WORKSPACE_MODE" = "mountless" ]; then
    stage_factory_into_mountless_sandbox "$NAME" "$abs_factory"
  fi

  install_factory_workflow_in_sandbox "$NAME" "$sandbox_repo"
  maybe_install_validation_deps "$NAME" "$abs_repo"

  cat <<EOF

Gungnir Factory is ready on shared Docker Sandbox '${NAME}'!
  Shared sandbox:      ${NAME} (SSH host: ${NAME}.sbx)
  Factory path (:ro):  ${FACTORY_MOUNT_TARGET}
  Target repository:   ${sandbox_repo} (${WORKSPACE_MODE} mode)
  Workflows dir:       ${FACTORY_MOUNT_TARGET}/runtimes/t3 (with ~/.t3/workflows/gungnir-{factory,lite}.ts fallbacks)

Next steps:
  1. Start the T3 server inside the sandbox by connecting T3 Code Desktop/Web/Phone to SSH host '${NAME}.sbx'
     (or run a headless server: runtimes/t3/sandbox/factory-sandbox.sh serve --name ${NAME}).
  2. Start an issue run from T3 Code's Workflows UI or from your host CLI:
       runtimes/t3/sandbox/factory-sandbox.sh run-issue <ISSUE_NUMBER> --name ${NAME} --repo ${sandbox_repo}
EOF
}

cmd_serve() {
  validate_sandbox_name "$NAME"
  [[ "$SERVE_PORT" =~ ^[1-9][0-9]*$ ]] && [ "$SERVE_PORT" -le 65535 ] \
    || die "--port must be an integer between 1 and 65535, got: $SERVE_PORT"
  local sandbox_repo=""
  if [ "$REPO_PATH_EXPLICIT" -eq 1 ] || [ -n "$REPO_PATH" ]; then
    if [ -d "$REPO_PATH" ]; then
      sandbox_repo="$(resolve_abs_dir "$REPO_PATH")"
    else
      sandbox_repo="$REPO_PATH"
    fi
  else
    sandbox_repo="$(read_saved_sandbox_repo_path "$NAME")"
  fi
  local -a env_args=(
    -e "T3CODE_WORKFLOWS=${FACTORY_MOUNT_TARGET}/runtimes/t3"
    -e "GUNGNIR_FACTORY_ROOT=${FACTORY_MOUNT_TARGET}"
    -e "GUNGNIR_SANDBOX=1"
    -e "GUNGNIR_SANDBOX_NAME=${NAME}"
  )
  if [ -n "$sandbox_repo" ]; then
    env_args+=(-e "GUNGNIR_REPO_PATH=${sandbox_repo}")
  fi
  log "Starting headless T3 Code server inside sandbox '${NAME}' on 127.0.0.1:${SERVE_PORT}"
  run_cmd "$SBX_BIN" exec "${env_args[@]}" \
    "$NAME" -- t3 serve --no-browser --host 127.0.0.1 --port "$SERVE_PORT" ${PASSTHROUGH[@]+"${PASSTHROUGH[@]}"}
}

cmd_run_issue() {
  validate_sandbox_name "$NAME"
  [[ "$ISSUE_NUMBER" =~ ^[1-9][0-9]*$ ]] || die "run-issue requires a positive integer issue number, got: '$ISSUE_NUMBER'"

  local sandbox_repo=""
  if [ "$REPO_PATH_EXPLICIT" -eq 1 ] || [ -n "$REPO_PATH" ]; then
    if [ -d "$REPO_PATH" ]; then
      sandbox_repo="$(resolve_abs_dir "$REPO_PATH")"
    else
      sandbox_repo="$REPO_PATH"
    fi
  elif [ "$WORKSPACE_MODE" = "mountless" ]; then
    sandbox_repo="/home/agent/workspace"
  else
    sandbox_repo="$(read_saved_sandbox_repo_path "$NAME")"
    if [ -z "$sandbox_repo" ]; then
      sandbox_repo="$(resolve_abs_dir ".")"
    fi
  fi

  local payload
  payload="$(python3 - "$ISSUE_NUMBER" "$sandbox_repo" "$FACTORY_MOUNT_TARGET" "$FORGE" "$REPO_SLUG" "$BASE_BRANCH" "$AUTO_MERGE_LOW_RISK" "$IMPLEMENTER_RUNTIME_MODE" <<'PY'
import json, sys
issue = int(sys.argv[1])
repo_path, factory_root, forge, repo_slug, base_branch, auto_merge, runtime_mode = sys.argv[2:9]
data = {
    "issue": issue,
    "repoPath": repo_path,
    "factoryRoot": factory_root,
}
if forge:
    data["forge"] = forge
if repo_slug:
    data["repo"] = repo_slug
if base_branch:
    data["baseBranch"] = base_branch
if auto_merge == "true":
    data["autoMergeLowRisk"] = True
elif auto_merge == "false":
    data["autoMergeLowRisk"] = False
if runtime_mode:
    data["implementerRuntimeMode"] = runtime_mode
print(json.dumps(data, separators=(",", ":")))
PY
)"
  local key="issue/${ISSUE_NUMBER}/"
  log "Starting gungnir-factory for issue #${ISSUE_NUMBER} inside shared sandbox '${NAME}'"
  run_t3_workflow_cmd "$NAME" start gungnir-factory --input "$payload" --key "$key"
}

cmd_status() {
  validate_sandbox_name "$NAME"
  delegate_to_base status
  if [ "$DRY_RUN" -eq 1 ]; then
    run_cmd "$SBX_BIN" exec "$NAME" -- test -f "${FACTORY_MOUNT_TARGET}/runtimes/t3/gungnir-factory.ts"
    run_cmd "$SBX_BIN" exec "$NAME" -- test -f "${FACTORY_MOUNT_TARGET}/runtimes/t3/gungnir-lite.ts"
    run_cmd "$SBX_BIN" exec "$NAME" -- t3 workflow list
    return 0
  fi
  echo "--- gungnir factory inside sandbox ---"
  for wf in gungnir-factory.ts gungnir-lite.ts; do
    if "$SBX_BIN" exec "$NAME" -- test -f "${FACTORY_MOUNT_TARGET}/runtimes/t3/${wf}" 2>/dev/null; then
      echo "Workflow present: ${FACTORY_MOUNT_TARGET}/runtimes/t3/${wf}"
    else
      echo "warning: ${FACTORY_MOUNT_TARGET}/runtimes/t3/${wf} not found inside '${NAME}'"
    fi
  done
  if "$SBX_BIN" exec "$NAME" -- t3 workflow list >/dev/null 2>&1; then
    echo "T3 server: running (workflows reachable)"
  else
    echo "T3 server: not running yet (connect T3 Code to ${NAME}.sbx over SSH, or run 'factory-sandbox.sh serve --name ${NAME}')"
  fi
}

delegate_to_base() {
  local sub="$1"
  validate_sandbox_name "$NAME"
  local -a args=("$sub" "--name" "$NAME")
  if [ -n "$REPO_PATH" ]; then args+=("--workspace" "$REPO_PATH"); fi
  if [ "$FORCE" -eq 1 ]; then args+=("--force"); fi
  if [ "$DRY_RUN" -eq 1 ]; then args+=("--dry-run"); fi
  if [ "${#PASSTHROUGH[@]}" -gt 0 ]; then
    args+=("--" "${PASSTHROUGH[@]}")
  fi
  "$BASE_SANDBOX_CLI" "${args[@]}"
}

COMMAND="${1:-help}"
if [ "$#" -gt 0 ]; then
  shift
fi

while [ "$#" -gt 0 ]; do
  case "$1" in
    --)
      shift
      PASSTHROUGH+=("$@")
      break
      ;;
    --name)
      [ "$#" -ge 2 ] || die "--name requires a value"
      NAME="$2"
      shift 2
      ;;
    --repo|--workspace)
      [ "$#" -ge 2 ] || die "$1 requires a path"
      REPO_PATH="$2"
      REPO_PATH_EXPLICIT=1
      shift 2
      ;;
    --factory-root)
      [ "$#" -ge 2 ] || die "--factory-root requires a path"
      FACTORY_ROOT="$2"
      shift 2
      ;;
    --agent)
      [ "$#" -ge 2 ] || die "--agent requires a value"
      AGENT="$2"
      shift 2
      ;;
    --clone)
      WORKSPACE_MODE="clone"
      shift
      ;;
    --direct)
      WORKSPACE_MODE="direct"
      shift
      ;;
    --mountless)
      WORKSPACE_MODE="mountless"
      shift
      ;;
    --ro-mount)
      [ "$#" -ge 2 ] || die "--ro-mount requires <host>:<target>"
      EXTRA_MOUNTS+=("ro|$2")
      shift 2
      ;;
    --rw-mount)
      [ "$#" -ge 2 ] || die "--rw-mount requires <host>:<target>"
      EXTRA_MOUNTS+=("rw|$2")
      shift 2
      ;;
    --kit)
      [ "$#" -ge 2 ] || die "--kit requires a kit reference"
      EXTRA_KITS+=("$2")
      shift 2
      ;;
    --env)
      [ "$#" -ge 2 ] || die "--env requires KEY=VALUE"
      EXTRA_ENVS+=("$2")
      shift 2
      ;;
    --publish)
      [ "$#" -ge 2 ] || die "--publish requires <host:sandbox>"
      EXTRA_PORTS+=("$2")
      shift 2
      ;;
    --cpus)
      [ "$#" -ge 2 ] || die "--cpus requires a number"
      CPUS="$2"
      shift 2
      ;;
    --memory)
      [ "$#" -ge 2 ] || die "--memory requires a size"
      MEMORY="$2"
      shift 2
      ;;
    --template)
      [ "$#" -ge 2 ] || die "--template requires an image reference"
      TEMPLATE="$2"
      shift 2
      ;;
    --auth)
      [ "$#" -ge 2 ] || die "--auth requires auto, github, or none"
      AUTH_MODE="$2"
      shift 2
      ;;
    --install-deps)
      INSTALL_DEPS="always"
      shift
      ;;
    --no-install-deps)
      INSTALL_DEPS="never"
      shift
      ;;
    --no-ssh-setup)
      SSH_SETUP=0
      shift
      ;;
    --port)
      [ "$#" -ge 2 ] || die "--port requires a port number"
      SERVE_PORT="$2"
      shift 2
      ;;
    --forge)
      [ "$#" -ge 2 ] || die "--forge requires github or gitlab"
      FORGE="$2"
      shift 2
      ;;
    --repo-slug)
      [ "$#" -ge 2 ] || die "--repo-slug requires owner/repo"
      REPO_SLUG="$2"
      shift 2
      ;;
    --base-branch)
      [ "$#" -ge 2 ] || die "--base-branch requires a branch name"
      BASE_BRANCH="$2"
      shift 2
      ;;
    --auto-merge-low-risk)
      AUTO_MERGE_LOW_RISK="true"
      shift
      ;;
    --no-auto-merge-low-risk)
      AUTO_MERGE_LOW_RISK="false"
      shift
      ;;
    --runtime-mode)
      [ "$#" -ge 2 ] || die "--runtime-mode requires a T3 runtime mode"
      IMPLEMENTER_RUNTIME_MODE="$2"
      shift 2
      ;;
    --force)
      FORCE=1
      shift
      ;;
    --dry-run)
      DRY_RUN=1
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    -*)
      die "Unknown option: $1 (run 'runtimes/t3/sandbox/factory-sandbox.sh help')"
      ;;
    *)
      if [ "$COMMAND" = "run-issue" ] && [ -z "$ISSUE_NUMBER" ]; then
        ISSUE_NUMBER="$1"
        shift
      elif [ "$COMMAND" = "show" ] && [ "${#PASSTHROUGH[@]}" -eq 0 ]; then
        PASSTHROUGH+=("$1")
        shift
      else
        die "Unexpected positional argument: $1 (run 'runtimes/t3/sandbox/factory-sandbox.sh help')"
      fi
      ;;
  esac
done

case "$COMMAND" in
  up) cmd_up ;;
  serve) cmd_serve ;;
  run-issue) cmd_run_issue ;;
  list) run_t3_workflow_cmd "$NAME" list ${PASSTHROUGH[@]+"${PASSTHROUGH[@]}"} ;;
  show)
    [ "${#PASSTHROUGH[@]}" -gt 0 ] || die "show requires a run ID"
    run_t3_workflow_cmd "$NAME" show ${PASSTHROUGH[@]+"${PASSTHROUGH[@]}"}
    ;;
  questions) run_t3_workflow_cmd "$NAME" questions ${PASSTHROUGH[@]+"${PASSTHROUGH[@]}"} ;;
  status) cmd_status ;;
  ssh|exec|sync-git|stop|rm) delegate_to_base "$COMMAND" ;;
  help|-h|--help) usage ;;
  *) die "Unknown command: $COMMAND (run 'runtimes/t3/sandbox/factory-sandbox.sh help')" ;;
esac
