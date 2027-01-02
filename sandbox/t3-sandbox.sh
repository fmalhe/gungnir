#!/usr/bin/env bash
# Standalone Docker Sandbox + T3 Code setup CLI.
#
# Creates and manages a single Docker Sandbox microVM pre-configured for T3 Code
# (via the official docker.io/sbx/t3code:latest mixin and SSH integration).
# This script is completely independent of Gungnir / factory workflows and can
# be used on any repository or project.
#
# Usage:
#   sandbox/t3-sandbox.sh <command> [options] [-- <args...>]
#
# Commands:
#   up        Create (if needed), start detached, and prepare the sandbox for T3 Code
#   status    Show sandbox state, SSH reachability, and T3 version inside the sandbox
#   ssh       Connect to the sandbox over SSH (or run a command via SSH)
#   exec      Run a command inside the sandbox via `sbx exec`
#   sync-git  Fetch branches from a clone-mode sandbox into the host repository
#   stop      Stop the sandbox (preserving filesystem, branches, and worktrees)
#   rm        Remove the sandbox
#   help      Show this help message
set -euo pipefail

SBX_BIN="${SBX_BIN:-sbx}"
SSH_BIN="${SSH_BIN:-ssh}"
GIT_BIN="${GIT_BIN:-git}"
GH_BIN="${GH_BIN:-gh}"

DEFAULT_T3_KIT="docker.io/sbx/t3code:latest"
DEFAULT_AGENT="claude"

NAME="${T3_SANDBOX_NAME:-}"
AGENT="${T3_SANDBOX_AGENT:-$DEFAULT_AGENT}"
WORKSPACE=""
WORKSPACE_MODE="clone" # clone | direct | mountless
CPUS=""
MEMORY=""
TEMPLATE=""
AUTH_MODE="auto" # auto | github | none
SSH_SETUP=1
ENABLE_WORKFLOWS=0
REGISTER_PROJECT=1
FORCE=0
DRY_RUN=0
T3_KIT="${T3_SANDBOX_KIT:-$DEFAULT_T3_KIT}"

declare -a EXTRA_KITS=()
declare -a EXTRA_MOUNTS=()
declare -a EXTRA_ENVS=()
declare -a EXTRA_PORTS=()
declare -a PASSTHROUGH=()

usage() {
  cat <<'EOF'
Usage: sandbox/t3-sandbox.sh <command> [options] [-- <command-args...>]

Standalone Docker Sandbox + T3 Code manager (no factory required).

Commands:
  up                 Create (if needed), start in detached mode, and configure for T3 Code
  status             Inspect sandbox status, SSH connectivity, and T3 CLI availability
  ssh [-- cmd...]    Open an interactive SSH shell to <name>.sbx (or run a remote command)
  exec -- cmd...     Run a command inside the sandbox via `sbx exec`
  sync-git           Run `git fetch sandbox-<name>` in the host repo (clone mode)
  stop               Stop the sandbox while preserving its filesystem
  rm                 Remove the sandbox (pass --force to skip confirmation)
  help               Show this help text

Common options:
  --name <name>              Sandbox name (default: derived from workspace directory name)
  --workspace <path>         Host workspace directory (default: current directory)
  --agent <agent>            Agent workload: claude, codex, opencode, shell, ... (default: claude)
  --clone                    Use an isolated Git clone inside the sandbox (default)
  --direct                   Direct read-write bind mount of the host workspace
  --mountless                Create a mountless sandbox (no host workspace mount)
  --ro-mount <host>:<target> Mount an extra host directory read-only at <target> (repeatable; requires a primary workspace)
  --rw-mount <host>:<target> Mount an extra host directory read-write at <target> (repeatable; requires a primary workspace)
  --kit <ref>                Add an extra sbx mixin kit (repeatable)
  --t3-kit <ref>             Override the T3 mixin kit (default: docker.io/sbx/t3code:latest)
  --env <KEY=VALUE>          Set an environment variable in the sandbox (repeatable)
  --publish <host:sandbox>   Publish a sandbox port on the host (repeatable)
  --cpus <n>                 CPU count for the microVM
  --memory <size>            Memory limit (e.g. 8g)
  --template <image>         Custom base template image
  --auth <auto|github|none>  Configure sandbox-scoped host-proxied forge auth (default: auto)
  --enable-workflows         Enable T3 Labs Workflows in ~/.t3/userdata/settings.json
  --no-ssh-setup             Skip running `sbx setup ssh`
  --no-register-project      Skip running `t3 project add` inside the sandbox
  --force                    Pass --force to destructive operations (e.g. rm)
  --dry-run                  Print commands without executing them

Environment overrides:
  T3_SANDBOX_NAME, T3_SANDBOX_AGENT, T3_SANDBOX_KIT, SBX_BIN, SSH_BIN, GIT_BIN, GH_BIN
EOF
}

die() {
  echo "error: $*" >&2
  exit 1
}

log() {
  echo "[t3-sandbox] $*"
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

require_bin() {
  local bin="$1"
  local hint="$2"
  if [ "$DRY_RUN" -eq 1 ]; then
    return 0
  fi
  command -v "$bin" >/dev/null 2>&1 || die "'$bin' not found on PATH. $hint"
}

resolve_abs_dir() {
  local dir="$1"
  [ -d "$dir" ] || die "Directory does not exist: $dir"
  (cd "$dir" && pwd -P)
}

sanitize_name() {
  local raw="$1"
  local cleaned
  cleaned="$(printf '%s' "$raw" | tr '[:upper:]' '[:lower:]' | sed -E 's/[^a-z0-9.-]+/-/g; s/^[.-]+//; s/[.-]+$//')"
  cleaned="${cleaned:0:63}"
  if [ "${#cleaned}" -lt 2 ] || [ "$cleaned" = "default" ]; then
    cleaned="t3-sandbox"
  fi
  printf '%s' "$cleaned"
}

validate_sandbox_name() {
  local candidate="$1"
  if [ "${#candidate}" -lt 2 ] || [ "${#candidate}" -gt 63 ] || [ "$candidate" = "default" ]; then
    die "Invalid sandbox name '$candidate': must be 2-63 chars (letters, digits, '-', '.') and not 'default'."
  fi
  [[ "$candidate" =~ ^[A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?(\.[A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?)*$ ]] || \
    die "Invalid sandbox name '$candidate': use 2-63 ASCII letters, digits, hyphens, or periods (each dot-separated part must start and end with a letter or digit)."
}

sandbox_exists() {
  local target="$1"
  if [ "$DRY_RUN" -eq 1 ]; then
    return 1
  fi
  "$SBX_BIN" inspect "$target" >/dev/null 2>&1
}

validate_mount_spec() {
  local spec="$1"
  local mode="$2"
  local host_path="${spec%%:*}"
  local target_path="${spec#*:}"
  if [ "$host_path" = "$spec" ] || [ -z "$host_path" ] || [ -z "$target_path" ]; then
    die "Mount spec must be <host-path>:<sandbox-target>, got: $spec"
  fi
  case "$target_path" in
    *:*) die "Sandbox mount target must not contain ':': $target_path" ;;
    /*) ;;
    *) die "Sandbox mount target must be an absolute POSIX path, got: $target_path" ;;
  esac
  # Reject '..' path segments and root paths ('/', '//', '/a/..', etc.).
  local normalized
  normalized="$(python3 -c 'import posixpath, sys; p = sys.argv[1]; parts = [x for x in p.split("/") if x]; assert parts and ".." not in parts; n = "/" + "/".join(parts); assert posixpath.normpath(n) == n; print(n)' "$target_path" 2>/dev/null)" \
    || die "Sandbox mount target must be a clean absolute path other than '/': $target_path"
  local abs_host
  abs_host="$(resolve_abs_dir "$host_path")"
  if [ "$mode" = "ro" ]; then
    EXTRA_MOUNTS+=("${abs_host}:${normalized}:ro")
  else
    EXTRA_MOUNTS+=("${abs_host}:${normalized}")
  fi
}

preflight_auth() {
  case "$AUTH_MODE" in
    none|auto)
      return 0
      ;;
    github)
      require_bin "$GH_BIN" "Install GitHub CLI (gh) and run 'gh auth login', or pass --auth none."
      if [ "$DRY_RUN" -eq 0 ] && ! "$GH_BIN" auth status >/dev/null 2>&1; then
        die "gh is not authenticated. Run 'gh auth login' first or pass --auth none."
      fi
      ;;
    *)
      die "Unsupported --auth value: $AUTH_MODE (expected auto, github, or none)"
      ;;
  esac
}

setup_auth() {
  local sandbox_name="$1"
  local gh_cmd
  printf -v gh_cmd '%q auth token' "$GH_BIN"
  case "$AUTH_MODE" in
    none)
      return 0
      ;;
    github)
      log "Configuring sandbox-scoped host-proxied GitHub credential for '$sandbox_name'"
      run_cmd "$SBX_BIN" secret set github --sandbox "$sandbox_name" --force --command "$gh_cmd"
      ;;
    auto)
      if [ "$DRY_RUN" -eq 1 ]; then
        log "Auto auth: would configure sandbox-scoped GitHub secret for '$sandbox_name' if '$GH_BIN auth status' succeeds"
        return 0
      fi
      if command -v "$GH_BIN" >/dev/null 2>&1 && "$GH_BIN" auth status >/dev/null 2>&1; then
        log "Detected authenticated gh CLI; configuring sandbox-scoped host-proxied GitHub credential for '$sandbox_name'"
        run_cmd "$SBX_BIN" secret set github --sandbox "$sandbox_name" --force --command "$gh_cmd"
      fi
      ;;
    *)
      die "Unsupported --auth value: $AUTH_MODE (expected auto, github, or none)"
      ;;
  esac
}

enable_workflows_in_sandbox() {
  local target="$1"
  local py_script
  py_script='
import json, pathlib
p = pathlib.Path.home() / ".t3" / "userdata" / "settings.json"
p.parent.mkdir(parents=True, exist_ok=True)
data = {}
if p.exists():
    try:
        loaded = json.loads(p.read_text(encoding="utf-8"))
        if isinstance(loaded, dict):
            data = loaded
    except Exception:
        data = {}
data["workflowsEnabled"] = True
p.write_text(json.dumps(data, indent=2) + "\n", encoding="utf-8")
'
  log "Enabling T3 Workflows in ~/.t3/userdata/settings.json inside '$target'"
  run_cmd "$SBX_BIN" exec "$target" -- python3 -c "$py_script"
}

configure_git_identity_in_sandbox() {
  local target="$1"
  local host_name=""
  local host_email=""
  if command -v "$GIT_BIN" >/dev/null 2>&1; then
    host_name="$("$GIT_BIN" config --get user.name 2>/dev/null || true)"
    host_email="$("$GIT_BIN" config --get user.email 2>/dev/null || true)"
  fi
  [ -n "$host_name" ] || host_name="Sandbox Agent"
  [ -n "$host_email" ] || host_email="agent@sandbox.local"
  # Only fill git user.name / user.email if unset inside the sandbox.
  run_cmd "$SBX_BIN" exec "$target" -- bash -c '
    git config --global --get user.name >/dev/null 2>&1 || git config --global user.name "$1"
    git config --global --get user.email >/dev/null 2>&1 || git config --global user.email "$2"
  ' -- "$host_name" "$host_email"
}

register_project_in_sandbox() {
  local target="$1"
  local project_path="$2"
  log "Registering project '$project_path' in T3 inside '$target'"
  run_cmd "$SBX_BIN" exec "$target" -- bash -c '
    set +e
    out="$(t3 project add "$1" 2>&1)"
    rc=$?
    set -e
    if [ "$rc" -ne 0 ]; then
      if printf "%s" "$out" | grep -qiE "already exists|ProjectAlreadyExists"; then
        exit 0
      fi
      echo "warning: t3 project add $1 failed ($rc): $out" >&2
    fi
  ' -- "$project_path"
}

cmd_up() {
  require_bin "$SBX_BIN" "Install Docker Sandboxes CLI: https://docs.docker.com/sandboxes-cli/install/"

  if [ "$WORKSPACE_MODE" = "mountless" ] && [ "${#EXTRA_MOUNTS[@]}" -gt 0 ]; then
    die "--mountless cannot be combined with --ro-mount/--rw-mount: sbx create requires a primary read-write host workspace before additional PATH:TARGET[:ro] mounts."
  fi

  local abs_workspace=""
  local sandbox_workspace=""
  if [ "$WORKSPACE_MODE" != "mountless" ]; then
    abs_workspace="$(resolve_abs_dir "${WORKSPACE:-.}")"
    sandbox_workspace="$abs_workspace"
    if [ "$WORKSPACE_MODE" = "clone" ] && [ "$DRY_RUN" -eq 0 ]; then
      if [ ! -d "$abs_workspace/.git" ]; then
        if [ -f "$abs_workspace/.git" ]; then
          die "--clone requires the main Git repository checkout (not a linked worktree). Pass --direct or run from the main checkout."
        fi
        die "--clone requires a Git repository at $abs_workspace (pass --direct or --mountless for non-Git workspaces)."
      fi
    fi
  else
    sandbox_workspace="/home/agent/workspace"
  fi

  if [ -z "$NAME" ]; then
    if [ -n "$abs_workspace" ]; then
      NAME="$(sanitize_name "$(basename "$abs_workspace")")"
    else
      NAME="t3-sandbox"
    fi
  fi
  validate_sandbox_name "$NAME"
  preflight_auth

  if [ "$SSH_SETUP" -eq 1 ]; then
    log "Ensuring Docker Sandboxes SSH integration is configured (sbx setup ssh)"
    run_cmd "$SBX_BIN" setup ssh
  fi

  if sandbox_exists "$NAME"; then
    log "Reusing existing sandbox '$NAME' (creation-time options such as --clone/--direct/--cpus/--memory/--ro-mount/--kit apply only when creating a new sandbox)"
  else
    log "Creating sandbox '$NAME' (agent=$AGENT, mode=$WORKSPACE_MODE)"
    local -a create_args=("create" "--name" "$NAME")
    if [ "$WORKSPACE_MODE" = "clone" ]; then
      create_args+=("--clone")
    fi
    if [ -n "$CPUS" ]; then
      create_args+=("--cpus" "$CPUS")
    fi
    if [ -n "$MEMORY" ]; then
      create_args+=("--memory" "$MEMORY")
    fi
    if [ -n "$TEMPLATE" ]; then
      create_args+=("--template" "$TEMPLATE")
    fi
    if [ -n "$T3_KIT" ]; then
      create_args+=("--kit" "$T3_KIT")
    fi
    local kit
    for kit in ${EXTRA_KITS[@]+"${EXTRA_KITS[@]}"}; do
      create_args+=("--kit" "$kit")
    done
    local env_pair
    for env_pair in ${EXTRA_ENVS[@]+"${EXTRA_ENVS[@]}"}; do
      create_args+=("--env" "$env_pair")
    done
    local port_spec
    for port_spec in ${EXTRA_PORTS[@]+"${EXTRA_PORTS[@]}"}; do
      create_args+=("--publish" "$port_spec")
    done
    create_args+=("$AGENT")
    if [ -n "$abs_workspace" ]; then
      create_args+=("$abs_workspace")
    fi
    local mount_spec
    for mount_spec in ${EXTRA_MOUNTS[@]+"${EXTRA_MOUNTS[@]}"}; do
      create_args+=("$mount_spec")
    done
    run_cmd "$SBX_BIN" "${create_args[@]}"
  fi

  # Scope forge credentials to this sandbox so we never clobber host-wide secrets.
  setup_auth "$NAME"

  log "Starting sandbox '$NAME' in detached mode so T3 Code SSH stays connected"
  run_cmd "$SBX_BIN" run -d --no-progress --name "$NAME"

  log "Verifying T3 CLI inside sandbox '$NAME'"
  run_cmd "$SBX_BIN" exec "$NAME" -- t3 --version

  configure_git_identity_in_sandbox "$NAME"

  if [ "$ENABLE_WORKFLOWS" -eq 1 ]; then
    enable_workflows_in_sandbox "$NAME"
  fi

  if [ "$REGISTER_PROJECT" -eq 1 ] && [ -n "$sandbox_workspace" ]; then
    register_project_in_sandbox "$NAME" "$sandbox_workspace"
  fi

  cat <<EOF

Sandbox ready for T3 Code!
  Sandbox name:   ${NAME}
  SSH hostname:   ${NAME}.sbx
  Workspace mode: ${WORKSPACE_MODE}
  Project path:   ${sandbox_workspace}

Connect from T3 Code:
  1. Settings -> Environments -> Add environment -> SSH
  2. Host: ${NAME}.sbx
  3. Add project -> select environment '${NAME}.sbx' -> folder: ${sandbox_workspace}

Quick checks:
  ssh ${NAME}.sbx
  sandbox/t3-sandbox.sh status --name ${NAME}
EOF
}

resolve_name_for_subcommand() {
  if [ -z "$NAME" ]; then
    local abs_ws
    abs_ws="$(resolve_abs_dir "${WORKSPACE:-.}")"
    NAME="$(sanitize_name "$(basename "$abs_ws")")"
  fi
  validate_sandbox_name "$NAME"
}

cmd_status() {
  require_bin "$SBX_BIN" "Install Docker Sandboxes CLI."
  resolve_name_for_subcommand
  log "Sandbox '$NAME' (${NAME}.sbx)"
  run_cmd "$SBX_BIN" inspect "$NAME"
  if [ "$DRY_RUN" -eq 1 ]; then
    run_cmd "$SBX_BIN" exec "$NAME" -- t3 --version
    run_cmd "$SSH_BIN" -o BatchMode=yes -o ConnectTimeout=5 "${NAME}.sbx" true
    return 0
  fi
  echo "--- t3 inside sandbox ---"
  "$SBX_BIN" exec "$NAME" -- t3 --version || echo "warning: t3 not found in sandbox"
  echo "--- ssh connectivity ---"
  if "$SSH_BIN" -o BatchMode=yes -o ConnectTimeout=5 "${NAME}.sbx" true 2>/dev/null; then
    echo "SSH OK: ${NAME}.sbx"
  else
    echo "SSH not reachable yet: run 'sbx setup ssh' and retry 'ssh ${NAME}.sbx'"
  fi
}

cmd_ssh() {
  require_bin "$SSH_BIN" "Install OpenSSH client."
  resolve_name_for_subcommand
  if [ "${#PASSTHROUGH[@]}" -gt 0 ]; then
    run_cmd "$SSH_BIN" "${NAME}.sbx" "${PASSTHROUGH[@]}"
  else
    run_cmd "$SSH_BIN" "${NAME}.sbx"
  fi
}

cmd_exec() {
  require_bin "$SBX_BIN" "Install Docker Sandboxes CLI."
  resolve_name_for_subcommand
  [ "${#PASSTHROUGH[@]}" -gt 0 ] || die "exec requires a command after -- (e.g. sandbox/t3-sandbox.sh exec --name $NAME -- bash)"
  run_cmd "$SBX_BIN" exec "$NAME" -- "${PASSTHROUGH[@]}"
}

cmd_sync_git() {
  require_bin "$GIT_BIN" "Install git."
  resolve_name_for_subcommand
  local abs_ws
  abs_ws="$(resolve_abs_dir "${WORKSPACE:-.}")"
  local remote="sandbox-${NAME}"
  log "Fetching branches from clone-mode remote '${remote}' into ${abs_ws}"
  run_cmd "$GIT_BIN" -C "$abs_ws" fetch "$remote"
}

cmd_stop() {
  require_bin "$SBX_BIN" "Install Docker Sandboxes CLI."
  resolve_name_for_subcommand
  run_cmd "$SBX_BIN" stop "$NAME"
}

cmd_rm() {
  require_bin "$SBX_BIN" "Install Docker Sandboxes CLI."
  resolve_name_for_subcommand
  if [ "$FORCE" -eq 1 ]; then
    run_cmd "$SBX_BIN" rm --force "$NAME"
  else
    run_cmd "$SBX_BIN" rm "$NAME"
  fi
}

COMMAND="${1:-help}"
if [ "$#" -gt 0 ]; then
  shift
fi

while [ "$#" -gt 0 ]; do
  case "$1" in
    --)
      shift
      PASSTHROUGH=("$@")
      break
      ;;
    --name)
      [ "$#" -ge 2 ] || die "--name requires a value"
      NAME="$2"
      shift 2
      ;;
    --workspace)
      [ "$#" -ge 2 ] || die "--workspace requires a value"
      WORKSPACE="$2"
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
      validate_mount_spec "$2" "ro"
      shift 2
      ;;
    --rw-mount)
      [ "$#" -ge 2 ] || die "--rw-mount requires <host>:<target>"
      validate_mount_spec "$2" "rw"
      shift 2
      ;;
    --kit)
      [ "$#" -ge 2 ] || die "--kit requires a kit reference"
      EXTRA_KITS+=("$2")
      shift 2
      ;;
    --t3-kit)
      [ "$#" -ge 2 ] || die "--t3-kit requires a kit reference"
      T3_KIT="$2"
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
      [ "$#" -ge 2 ] || die "--memory requires a size (e.g. 8g)"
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
    --enable-workflows)
      ENABLE_WORKFLOWS=1
      shift
      ;;
    --no-ssh-setup)
      SSH_SETUP=0
      shift
      ;;
    --no-register-project)
      REGISTER_PROJECT=0
      shift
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
    *)
      die "Unknown option: $1 (use -- before passthrough commands, or run 'help')"
      ;;
  esac
done

case "$COMMAND" in
  up) cmd_up ;;
  status) cmd_status ;;
  ssh) cmd_ssh ;;
  exec) cmd_exec ;;
  sync-git) cmd_sync_git ;;
  stop) cmd_stop ;;
  rm) cmd_rm ;;
  help|-h|--help) usage ;;
  *) die "Unknown command: $COMMAND (run 'sandbox/t3-sandbox.sh help')" ;;
esac
