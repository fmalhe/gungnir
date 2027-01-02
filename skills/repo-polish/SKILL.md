---
name: repo-polish
description: Deferred linting, automated refactoring, formatting, and repository best-practices verification. Use only after fast implementation and tests pass, or during a dedicated polish run.
---

# Deferred repository polish and best practices

Keep the inner implementation loop fast: do not spend early coding iterations fighting style linters, import order, or code-modernization rewriters. Apply those rules in a dedicated, bounded polish phase (typically 2-3 passes) once the behavior and unit tests work.

## How a polish pass works

Run only the tools and conventions configured in the target repository itself (detected from the trusted base ref):

1. **Deterministic auto-fix (if present in the repository):**
   - Maven with `rewrite-maven-plugin` in `pom.xml`: `./mvnw test-compile rewrite:run -Dcheckstyle.skip=true -Dspotless.check.skip=true -Dpmd.skip=true -Dspotbugs.skip=true`
   - Maven with `spotless-maven-plugin` in `pom.xml`: adds `spotless:apply`
   - Gradle with `org.openrewrite.rewrite`: `./gradlew rewriteRun` (plus `spotlessApply` if Spotless is configured)
   - Rust: `cargo fmt`
2. **Full repository verification:**
   - Maven: `./mvnw verify` (runs tests, architecture/module checks, Checkstyle, OpenRewrite `dryRun`, and any other configured verification plugins)
   - Gradle: `./gradlew check`
   - Rust: `cargo fmt --check`, `cargo clippy --all-targets -- -D warnings`, `cargo test`
   - Operator overrides via environment variables (`GUNGNIR_FAST_BUILD_CMD`, `GUNGNIR_POLISH_FIX_CMD`, `GUNGNIR_POLISH_VERIFY_CMD`, or `GUNGNIR_BUILD_CMD` / `skills/repo-build/SKILL.md`)
3. **Repository conventions (when documented in the target repository):**
   - Check repository instruction files if present at the base ref (for example `AGENTS.md`, `CLAUDE.md`, `CONTRIBUTING.md`) and apply those conventions only to the code touched by the current change.

## Rules

- Do not invent external rules that the target repository does not configure or document.
- Do not weaken, disable, or modify linter configs, rewrite configs, build wrappers, repository instruction files, or architecture tests to make verification pass.
- Keep edits tightly scoped to files changed for the current task (plus minimal mechanical fixes produced by the repository's own auto-fixer).
- Stop as soon as full verification passes (after any deterministic auto-fix edits are committed) and the diff conforms to the repository's documented conventions.
