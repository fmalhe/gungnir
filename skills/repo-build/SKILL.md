---
name: repo-build
description: Build and test commands for this repository. Use when building, testing, or checking a change before review.
---

# Repository build and test

Run the commands for the language of this repository. The build command must compile the program and run its tests.

## This repository (Gungnir)

```sh
python3 scripts/validate-factory.py . --schemas schemas/open-factory-spec
bash scripts/test-guardrails.sh
bash scripts/test-sandbox.sh
node scripts/check-typescript.mjs
node --test scripts/test-runtime.mjs
```

## Rust

```sh
cargo fmt --check
cargo clippy --all-targets -- -D warnings
cargo test
```

## Java (Maven wrapper)

```sh
./mvnw verify
```

## Java (Gradle wrapper)

```sh
./gradlew check
```

## Other repositories

If the repository instructions (CLAUDE.md, AGENTS.md, or CONTRIBUTING.md) name a build command, use that command.

Report the command, the exit status, and the failing tests. Do not change the build files to make a build pass.
