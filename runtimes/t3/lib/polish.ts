import { existsSync, lstatSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { run } from "../../../forges/exec.ts";
import { readTrustedSkill, runRepoScript, selectBuildScript, type BuildResult, type RepoBuildOptions } from "./build.ts";
import { changedFiles, changedFilesBetween, commitAll, currentBranch, headSha, isWorkingTreeClean } from "./git.ts";

export type RepoStack = "maven" | "gradle" | "rust" | "gungnir" | "custom";

export interface PolishCommandEnv {
  buildCommand?: string;
  fastBuildCommand?: string;
  polishFixCommand?: string;
  polishVerifyCommand?: string;
}

export interface RepoCommands {
  stack: RepoStack;
  fastBuild: string;
  polishFix: string | null;
  polishVerify: string;
}

export interface RepoGuidance {
  instructionFiles: string[];
  ruleConfigFiles: string[];
}

export interface AutoFixStepResult {
  ran: boolean;
  command: string;
  passed: boolean;
  changed: boolean;
  commit: string;
  output: string;
}

export interface GitCheckResult {
  ok: boolean;
  reason: string;
  commit: string;
}

export interface PostPolishGitResult {
  ok: boolean;
  reason: string;
  commit: string;
  headChanged: boolean;
  tamperedFiles: string[];
}

export const DEFAULT_MAX_POLISH_PASSES = 3;
export const MIN_POLISH_PASSES = 1;
export const MAX_POLISH_PASSES = 5;

const INSTRUCTION_CANDIDATES = ["AGENTS.md", "CLAUDE.md", "CONTRIBUTING.md"] as const;
const RULE_CONFIG_CANDIDATES = [
  "rewrite.yml",
  "checkstyle.xml",
  "lombok.config",
  ".editorconfig",
  "spotless.gradle",
  "rustfmt.toml",
  "clippy.toml",
] as const;

const TAMPER_PROTECTED_POLISH_FILES = new Set<string>([
  ...INSTRUCTION_CANDIDATES,
  ...RULE_CONFIG_CANDIDATES,
  "mvnw",
  "gradlew",
]);

const MAVEN_SKIP_LINT_FLAGS =
  "-Dcheckstyle.skip=true -Drewrite.skip=true -Dspotless.check.skip=true -Dpmd.skip=true -Dspotbugs.skip=true";
const MAVEN_AUTOFIX_SKIP_LINT_FLAGS =
  "-Dcheckstyle.skip=true -Dspotless.check.skip=true -Dpmd.skip=true -Dspotbugs.skip=true";

interface TrustedFileReader {
  has: (relPath: string) => boolean;
  readText: (relPath: string) => string;
}

function isRegularDiskFile(path: string): boolean {
  if (!existsSync(path)) return false;
  try {
    return lstatSync(path).isFile();
  } catch {
    return false;
  }
}

/**
 * Create a reader anchored to `baseRef` (via git tree/blob lookup, rejecting
 * symlink mode `120000`) so an untrusted branch cannot drop `./mvnw` or tamper
 * with `AGENTS.md`/`pom.xml` before detection. Falls back to regular files on
 * disk only when `baseRef` is not a resolvable git ref (e.g., non-git temp dir).
 */
function createTrustedReader(worktree: string, baseRef?: string): TrustedFileReader {
  if (baseRef) {
    const valid = run("git", ["rev-parse", "--verify", "--quiet", `${baseRef}^{tree}`], {
      cwd: worktree,
      allowFail: true,
    });
    if (valid.status === 0) {
      const entryCache = new Map<string, boolean>();
      const has = (relPath: string): boolean => {
        if (entryCache.has(relPath)) return entryCache.get(relPath)!;
        const ls = run("git", ["ls-tree", baseRef, "--", relPath], {
          cwd: worktree,
          allowFail: true,
        });
        const line = ls.stdout.trim();
        // Accept regular file modes 100644 / 100755 only (reject symlinks 120000 & trees 040000).
        const ok = ls.status === 0 && /^100(?:644|755) blob /.test(line);
        entryCache.set(relPath, ok);
        return ok;
      };
      const readText = (relPath: string): string => {
        if (!has(relPath)) return "";
        const shown = run("git", ["show", `${baseRef}:${relPath}`], {
          cwd: worktree,
          allowFail: true,
        });
        return shown.status === 0 ? shown.stdout : "";
      };
      return { has, readText };
    }
  }

  return {
    has: (relPath: string) => isRegularDiskFile(join(worktree, relPath)),
    readText: (relPath: string) => {
      const full = join(worktree, relPath);
      if (!isRegularDiskFile(full)) return "";
      try {
        return readFileSync(full, "utf8");
      } catch {
        return "";
      }
    },
  };
}

function normalizeOptionalOverride(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function resolveFixOverride(value: string | undefined): string | null | undefined {
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  if (!trimmed) {
    // Empty/whitespace env vars behave as unset rather than silently disabling auto-fix.
    return undefined;
  }
  if (trimmed.toLowerCase() === "none" || trimmed.toLowerCase() === "off") {
    return null;
  }
  return trimmed;
}

export function resolveMaxPolishPasses(
  requested?: number,
  envValue?: string,
  fallback = DEFAULT_MAX_POLISH_PASSES,
): number {
  const candidate =
    requested !== undefined
      ? requested
      : envValue !== undefined && envValue.trim() !== ""
        ? Number(envValue)
        : fallback;
  if (!Number.isInteger(candidate) || candidate < MIN_POLISH_PASSES || candidate > MAX_POLISH_PASSES) {
    throw new Error(
      `Invalid maxPolishPasses '${candidate}': expected an integer between ${MIN_POLISH_PASSES} and ${MAX_POLISH_PASSES}.`,
    );
  }
  return candidate;
}

/**
 * Detect fast inner-loop build/test commands vs. deferred polish auto-fix and full
 * verification commands from trusted `baseRef` build files (never mutable branch edits).
 */
export function detectRepoCommands(
  worktree: string,
  factoryRoot: string,
  baseRef?: string,
  env: NodeJS.ProcessEnv = process.env,
  frozenEnv: PolishCommandEnv = {},
): RepoCommands {
  const buildEnvOverride =
    normalizeOptionalOverride(frozenEnv.buildCommand) ??
    normalizeOptionalOverride(env.GUNGNIR_BUILD_CMD);
  const fastOverride =
    normalizeOptionalOverride(frozenEnv.fastBuildCommand) ??
    normalizeOptionalOverride(env.GUNGNIR_FAST_BUILD_CMD);
  const fixOverride =
    resolveFixOverride(frozenEnv.polishFixCommand) !== undefined
      ? resolveFixOverride(frozenEnv.polishFixCommand)
      : resolveFixOverride(env.GUNGNIR_POLISH_FIX_CMD);
  const verifyOverride =
    normalizeOptionalOverride(frozenEnv.polishVerifyCommand) ??
    normalizeOptionalOverride(env.GUNGNIR_POLISH_VERIFY_CMD);

  const reader = createTrustedReader(worktree, baseRef);
  const has = reader.has;

  let stack: RepoStack = "custom";
  let fastBuild = "";
  let polishFix: string | null = null;
  let polishVerify = "";

  if (has("scripts/validate-factory.py") && has("factory.yaml")) {
    stack = "gungnir";
    fastBuild = ["node scripts/check-typescript.mjs", "node --test scripts/test-runtime.mjs"].join("\n");
    polishFix = null;
    polishVerify = selectBuildScript(readTrustedSkill(factoryRoot, baseRef), worktree, {
      ...env,
      ...(buildEnvOverride ? { GUNGNIR_BUILD_CMD: buildEnvOverride } : {}),
    });
  } else if (has("Cargo.toml")) {
    stack = "rust";
    fastBuild = "cargo test";
    polishFix = "cargo fmt";
    polishVerify =
      buildEnvOverride ??
      ["cargo fmt --check", "cargo clippy --all-targets -- -D warnings", "cargo test"].join("\n");
  } else if (has("mvnw") || has("pom.xml")) {
    stack = "maven";
    const mvn = has("mvnw") ? "./mvnw" : "mvn";
    const pom = reader.readText("pom.xml");
    // Require the actual Maven plugin declaration, not just a standalone rewrite.yml.
    const hasOpenRewrite = pom.includes("rewrite-maven-plugin");
    const hasSpotless = pom.includes("spotless-maven-plugin");

    // Keep the inner implementation loop fast and free of lint/rewrite churn.
    fastBuild = `${mvn} test ${MAVEN_SKIP_LINT_FLAGS}`;

    const fixGoals: string[] = [];
    if (hasOpenRewrite) {
      fixGoals.push("test-compile", "rewrite:run");
    }
    if (hasSpotless) {
      fixGoals.push("spotless:apply");
    }
    // Skip Checkstyle/PMD/SpotBugs/Spotless-check during test-compile so auto-fixers can run first.
    polishFix =
      fixGoals.length > 0 ? `${mvn} ${fixGoals.join(" ")} ${MAVEN_AUTOFIX_SKIP_LINT_FLAGS}` : null;
    polishVerify = buildEnvOverride ?? `${mvn} verify`;
  } else if (has("gradlew") || has("build.gradle") || has("build.gradle.kts")) {
    stack = "gradle";
    const gradle = has("gradlew") ? "./gradlew" : "gradle";
    const buildFile = reader.readText("build.gradle.kts") + "\n" + reader.readText("build.gradle");
    const hasOpenRewrite = buildFile.includes("org.openrewrite.rewrite");
    const hasSpotless =
      buildFile.includes("com.diffplug.spotless") || /\bspotless\s*\{/.test(buildFile);

    fastBuild = `${gradle} test`;
    const fixTasks: string[] = [];
    if (hasOpenRewrite) fixTasks.push("rewriteRun");
    if (hasSpotless) fixTasks.push("spotlessApply");
    polishFix = fixTasks.length > 0 ? `${gradle} ${fixTasks.join(" ")}` : null;
    polishVerify = buildEnvOverride ?? `${gradle} check`;
  } else {
    const fallback =
      fastOverride ||
      verifyOverride ||
      buildEnvOverride ||
      selectBuildScript(readTrustedSkill(factoryRoot, baseRef), worktree, env);
    fastBuild = fallback;
    polishVerify = buildEnvOverride ?? fallback;
    polishFix = null;
  }

  return {
    stack,
    fastBuild: fastOverride ?? fastBuild,
    polishFix: fixOverride !== undefined ? fixOverride : polishFix,
    polishVerify: verifyOverride ?? polishVerify,
  };
}

/**
 * Discover repo-native instruction and rule config files from `baseRef` (rejecting
 * symlinks and mutable-branch prompt-injection edits).
 */
export function discoverRepoGuidanceFiles(worktree: string, baseRef?: string): RepoGuidance {
  const reader = createTrustedReader(worktree, baseRef);
  const instructionFiles = INSTRUCTION_CANDIDATES.filter((file) => reader.has(file));
  const ruleConfigFiles = RULE_CONFIG_CANDIDATES.filter((file) => reader.has(file));
  return { instructionFiles, ruleConfigFiles };
}

export function findTamperedPolishConfigs(modifiedFiles: readonly string[]): string[] {
  return modifiedFiles.filter(
    (file) =>
      TAMPER_PROTECTED_POLISH_FILES.has(file) ||
      TAMPER_PROTECTED_POLISH_FILES.has(basename(file)),
  );
}

export function shouldRunPolishAgent(input: {
  verifyPassed: boolean;
  auditConventions: boolean;
  conventionsAudited: boolean;
  instructionFiles: readonly string[];
  changedFilesCount: number;
}): boolean {
  if (!input.verifyPassed) {
    return true;
  }
  return (
    input.auditConventions &&
    !input.conventionsAudited &&
    input.instructionFiles.length > 0 &&
    input.changedFilesCount > 0
  );
}

export function runPolishCommand(
  script: string,
  worktree: string,
  options: RepoBuildOptions = {},
): BuildResult {
  return runRepoScript(script, worktree, options);
}

export function verifyImplementerGit(
  worktreePath: string,
  expectedBranch: string,
  baseRef: string,
): GitCheckResult {
  const branch = currentBranch(worktreePath);
  if (branch !== expectedBranch) {
    return {
      ok: false,
      reason: `Expected branch ${expectedBranch}, found ${branch || "(detached HEAD)"}`,
      commit: "",
    };
  }
  if (!isWorkingTreeClean(worktreePath)) {
    return {
      ok: false,
      reason: "Working tree has uncommitted changes; commit or discard all files before build.",
      commit: "",
    };
  }
  const files = changedFiles(worktreePath, baseRef);
  if (files.length === 0) {
    return {
      ok: false,
      reason: `No committed changes found relative to ${baseRef}.`,
      commit: "",
    };
  }
  return { ok: true, reason: "", commit: headSha(worktreePath) };
}

export function runAutoFixStep(
  polishFix: string | null,
  worktreePath: string,
  commitMessage: string,
  options: RepoBuildOptions = {},
): AutoFixStepResult {
  if (!polishFix) {
    return {
      ran: false,
      command: "",
      passed: true,
      changed: false,
      commit: headSha(worktreePath),
      output: "",
    };
  }
  const result = runPolishCommand(polishFix, worktreePath, options);
  if (!result.passed) {
    return {
      ran: true,
      command: result.command,
      passed: false,
      changed: !isWorkingTreeClean(worktreePath),
      commit: headSha(worktreePath),
      output: result.output,
    };
  }
  const committed = commitAll(worktreePath, commitMessage, { trackedOnly: true });
  return {
    ran: true,
    command: result.command,
    passed: true,
    changed: committed.committed,
    commit: committed.commit,
    output: result.output,
  };
}

export function verifyPostPolishGit(
  worktreePath: string,
  expectedBranch: string,
  prePassCommit: string,
): PostPolishGitResult {
  const branch = currentBranch(worktreePath);
  if (branch !== expectedBranch) {
    return {
      ok: false,
      reason: `Expected branch ${expectedBranch}, found ${branch || "(detached HEAD)"}`,
      commit: "",
      headChanged: false,
      tamperedFiles: [],
    };
  }
  if (!isWorkingTreeClean(worktreePath)) {
    return {
      ok: false,
      reason: "Working tree has uncommitted changes after polish pass; commit or discard all files cleanly.",
      commit: headSha(worktreePath),
      headChanged: false,
      tamperedFiles: [],
    };
  }
  const head = headSha(worktreePath);
  const headChanged = head !== prePassCommit;
  const touched = headChanged ? changedFilesBetween(worktreePath, prePassCommit, head) : [];
  const tamperedFiles = findTamperedPolishConfigs(touched);
  if (tamperedFiles.length > 0) {
    return {
      ok: false,
      reason: `Polish pass modified protected rule/instruction/wrapper config(s): ${tamperedFiles.join(", ")}. Revert config changes and fix the code instead.`,
      commit: head,
      headChanged,
      tamperedFiles,
    };
  }
  return {
    ok: true,
    reason: "",
    commit: head,
    headChanged,
    tamperedFiles: [],
  };
}

export function buildPolishBriefFacts(input: {
  taskSummary: string;
  worktreePath: string;
  branch: string;
  baseRef: string;
  pass: number;
  maxPasses: number;
  guidance: RepoGuidance;
  changedFiles: readonly string[];
  autoFixCommand: string | null;
  autoFixPassed: boolean;
  autoFixChanged: boolean;
  autoFixOutput: string;
  verifyResult: BuildResult | null;
  conventionsAudit: boolean;
}): string {
  const sections: string[] = [
    `Polish pass: ${input.pass} of ${input.maxPasses}`,
    `Task context:\n${input.taskSummary}`,
    `Work in this worktree only: ${input.worktreePath}`,
    `Branch: ${input.branch}. Base: ${input.baseRef}.`,
    input.changedFiles.length > 0
      ? `Files changed in this branch relative to ${input.baseRef}:\n${input.changedFiles.map((f) => `- ${f}`).join("\n")}`
      : `No committed diff found relative to ${input.baseRef}.`,
  ];

  if (input.guidance.instructionFiles.length > 0 || input.guidance.ruleConfigFiles.length > 0) {
    const lines: string[] = ["Repository-native rules and configs discovered at base ref:"];
    if (input.guidance.instructionFiles.length > 0) {
      lines.push(`- Instruction files: ${input.guidance.instructionFiles.join(", ")}`);
    }
    if (input.guidance.ruleConfigFiles.length > 0) {
      lines.push(`- Rule/tool configs: ${input.guidance.ruleConfigFiles.join(", ")}`);
    }
    sections.push(lines.join("\n"));
  }

  if (input.autoFixCommand) {
    if (!input.autoFixPassed) {
      const dirtyNote = input.autoFixChanged
        ? " (left uncommitted working-tree edits; inspect and commit or revert cleanly)"
        : "";
      sections.push(
        `Automated fix step FAILED (${input.autoFixCommand})${dirtyNote}. Fix the underlying error without weakening rule/build configs:\n${tailLines(input.autoFixOutput, 200)}`,
      );
    } else {
      sections.push(
        `Automated fix step (${input.autoFixCommand}): ${input.autoFixChanged ? "modified tracked files and committed changes" : "no file changes"}.`,
      );
    }
  }

  if (input.verifyResult) {
    if (!input.verifyResult.passed) {
      sections.push(
        `Full verification FAILED (${input.verifyResult.command}, exit ${input.verifyResult.status}). Fix all reported violations without weakening build/lint/architecture configs:\n${tailLines(input.verifyResult.output, 200)}`,
      );
    } else if (input.conventionsAudit) {
      sections.push(
        `Full verification PASSED (${input.verifyResult.command}). Perform one focused best-practices audit of the files changed in this branch against the repository's own instruction files (${input.guidance.instructionFiles.join(", ")}). Refactor only clear violations of those documented rules. If everything already conforms, make no edits and return changed=false.`,
      );
    }
  }

  sections.push(
    "Commit any changes cleanly on the working branch. Do not modify rule configs, build wrappers, or repository instruction files. Do not push or merge. Call t3_submit_output with branch, commit, changed, and summary.",
  );

  return sections.join("\n\n");
}

function tailLines(text: string, maxLines: number): string {
  const lines = text.split("\n");
  if (lines.length <= maxLines) return text;
  return ["...(truncated)...", ...lines.slice(-maxLines)].join("\n");
}
