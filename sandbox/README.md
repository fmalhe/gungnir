# Standalone Docker Sandbox + T3 Code setup

This directory is **self-contained and factory-free**. You can use it on **any** repository to run T3 Code coding agents (Claude Code, Codex, OpenCode, etc.) inside an isolated [Docker Sandbox](https://docs.docker.com/sandboxes-cli/) microVM without using Gungnir's factory workflow.

## Why this setup

- **MicroVM isolation**: Agents and builds run inside a Docker Sandbox with its own Linux kernel, filesystem, network policy, and private Docker daemon — never directly on your host OS.
- **Clone-mode Git safety (default)**: `--clone` gives the sandbox its own Git checkout and full `git worktree` support while keeping your host working tree untouched. Fetch committed branches back anytime with `sync-git` (`git fetch sandbox-<name>`), or push straight to your Git remote.
- **Host-proxied credentials**: When `gh` is authenticated on your host, `sbx secret set github --sandbox <name> --command 'gh auth token'` injects tokens at the host proxy for that sandbox without exposing plaintext secrets inside the microVM or overwriting your host-wide `github` secret.
- **Native T3 Code integration**: Pre-installs the official `docker.io/sbx/t3code:latest` mixin (`t3` + `libatomic1`) and configures `sbx setup ssh`, so T3 Code Desktop/Web connects directly to `<name>.sbx` over SSH.

## Prerequisites

1. [Docker Sandboxes CLI (`sbx` >= 0.37.0)](https://docs.docker.com/sandboxes-cli/install/) installed and signed in (`sbx login`).
2. Model access configured for your agent (e.g. `sbx secret set anthropic`, `sbx secret set openai`, `--kit docker/inference`, or OAuth login inside the sandbox).
3. [T3 Code](https://github.com/pingdotgg/t3code) installed on your workstation.

## Quickstart (no factory required)

```sh
# Create and start a T3-ready sandbox for any repository (defaults to --clone and --agent claude)
sandbox/t3-sandbox.sh up --name my-repo --workspace /path/to/my-repo
```

Then connect T3 Code:

1. Open **Settings → Environments → Add environment → SSH**.
2. Enter host: **`my-repo.sbx`**.
3. Add a new project on the `my-repo.sbx` environment and select `/path/to/my-repo` (or `/home/agent/workspace` in `--mountless` mode).

## Common operations

```sh
# Use Codex instead of Claude Code
sandbox/t3-sandbox.sh up --name my-repo --agent codex --workspace /path/to/my-repo

# Direct read-write mount (see edits live in host editor) or mountless sandbox
sandbox/t3-sandbox.sh up --name my-repo --direct --workspace /path/to/my-repo
sandbox/t3-sandbox.sh up --name scratch --mountless

# Mount extra reference directories read-only and add extra kits
sandbox/t3-sandbox.sh up --name my-repo --workspace /path/to/my-repo \
  --ro-mount /path/to/shared-docs:/workspace/docs \
  --kit docker.io/sbx/playwright:latest

# Enable T3 Workflows inside the sandbox (optional, works for any custom T3 workflow)
sandbox/t3-sandbox.sh up --name my-repo --workspace /path/to/my-repo --enable-workflows

# Check status, open SSH, or run commands inside the sandbox
sandbox/t3-sandbox.sh status --name my-repo
sandbox/t3-sandbox.sh ssh --name my-repo
sandbox/t3-sandbox.sh exec --name my-repo -- git status

# Fetch branches created in clone mode back to your host checkout
sandbox/t3-sandbox.sh sync-git --name my-repo --workspace /path/to/my-repo

# Stop (keeps files & worktrees) or remove
sandbox/t3-sandbox.sh stop --name my-repo
sandbox/t3-sandbox.sh rm --name my-repo
```

## Declarative `sbxenv.yaml` (optional)

If you prefer Docker Sandboxes' experimental `sbx env` workflow, copy `sandbox/sbxenv.yaml` beside your project directory (outside any writable mount) and run:

```sh
sbx setup ssh
sbx env create /path/to/sbxenv.yaml --env-arg name=my-repo --env-arg workspace=/path/to/my-repo
sbx run -d --name my-repo
```

## Layering Gungnir on top (optional)

Gungnir's factory sandbox (`runtimes/t3/sandbox/factory-sandbox.sh`) is a thin layer on top of `sandbox/t3-sandbox.sh` that mounts Gungnir read-only at `/opt/gungnir` and registers the `gungnir-factory` workflow. You do not need any of it to use `sandbox/` standalone.
