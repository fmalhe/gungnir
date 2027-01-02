Apply the target repository's own linting, formatting, refactoring, and best-practices rules to the current change.

1. Read the verification output and any repository guidance files listed in the task facts (such as `AGENTS.md`, `CLAUDE.md`, or `CONTRIBUTING.md`) if they exist in the repository.
2. Fix every failing check (lint, Checkstyle, OpenRewrite `dryRun`, ArchUnit, Modulith, compiler/test warnings or failures) reported by the verification step.
3. On a conventions audit pass, check the diff against the repository's own documented best practices and refactor only the touched code where it clearly violates those conventions. If the diff already conforms and verification passed, make no changes.
4. Keep changes strictly scoped to the current task. Do not reformat unrelated files, and do not weaken build, lint, rewrite, wrapper, or architecture test configurations to make checks pass.
5. Commit any changes cleanly on the working branch and report `branch`, `commit`, `changed`, and a concise `summary`.
