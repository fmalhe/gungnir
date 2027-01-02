import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { run } from "../../../forges/exec.ts";
import { sanitizedBuildEnv } from "./build.ts";

export interface Worktree {
  path: string;
  branch: string;
  baseRef: string;
}

export interface DiffStats {
  files: number;
  lines: number;
  hasBinary: boolean;
}

export interface NamedWorktreeOptions {
  requireExistingBranch?: boolean;
}

export interface CommitOptions {
  trackedOnly?: boolean;
}

export function issueBranch(issue: number): string {
  return `factory/issue-${issue}`;
}

/**
 * Validate a git branch name against option injection and invalid ref syntax.
 */
export function validateBranchName(branch: string, label = "branch"): string {
  const trimmed = branch.trim();
  if (
    !trimmed ||
    trimmed !== branch ||
    trimmed.startsWith("-") ||
    trimmed.includes("..") ||
    trimmed.includes(":") ||
    /[\s\x00-\x1f\x7f~^?*[\]\\]/.test(trimmed)
  ) {
    throw new Error(`Invalid ${label} name: ${JSON.stringify(branch)}`);
  }
  const check = run("git", ["check-ref-format", "--branch", trimmed], { allowFail: true });
  if (check.status !== 0) {
    throw new Error(`Invalid ${label} name: ${JSON.stringify(branch)}`);
  }
  return trimmed;
}

/**
 * Ensure `.gungnir/` is ignored locally via `<git-common-dir>/info/exclude` so
 * nested worktrees never pollute `git status` in target repositories.
 */
export function ensureGungnirGitExclude(repoPath: string): void {
  const root = resolve(repoPath);
  const commonDir = run("git", ["rev-parse", "--git-common-dir"], {
    cwd: root,
    allowFail: true,
  });
  if (commonDir.status !== 0 || !commonDir.stdout.trim()) return;
  const infoDir = join(resolve(root, commonDir.stdout.trim()), "info");
  const excludeFile = join(infoDir, "exclude");
  mkdirSync(infoDir, { recursive: true });
  const existing = existsSync(excludeFile) ? readFileSync(excludeFile, "utf8") : "";
  const lines = existing.split("\n").map((line) => line.trim());
  if (lines.includes(".gungnir/") || lines.includes(".gungnir")) {
    return;
  }
  const prefix = existing.length > 0 && !existing.endsWith("\n") ? "\n" : "";
  writeFileSync(excludeFile, `${existing}${prefix}.gungnir/\n`, "utf8");
}

/** Exact line check against `git worktree list --porcelain` to avoid issue-1 vs issue-12 prefix collisions. */
export function isWorktreeRegistered(porcelain: string, targetPath: string): boolean {
  const resolved = resolve(targetPath);
  return porcelain
    .split("\n")
    .some((line) => line === `worktree ${targetPath}` || line === `worktree ${resolved}`);
}

export function findBranchWorktree(porcelain: string, branch: string): string | undefined {
  let currentPath = "";
  for (const line of porcelain.split("\n")) {
    if (line.startsWith("worktree ")) {
      currentPath = line.slice("worktree ".length).trim();
    } else if (line === `branch refs/heads/${branch}`) {
      return currentPath;
    } else if (line === "") {
      currentPath = "";
    }
  }
  return undefined;
}

export function slugifyTaskKey(input: string, fallback = "task"): string {
  const slug = input
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40)
    .replace(/-+$/g, "");
  return slug || fallback;
}

export function resolveBaseRef(repoPath: string, baseBranch: string): string {
  const root = resolve(repoPath);
  const safeBase = validateBranchName(baseBranch, "baseBranch");
  run("git", ["fetch", "origin", "--", safeBase], { cwd: root, allowFail: true });
  const remoteRef = run("git", ["rev-parse", "--verify", "--quiet", `refs/remotes/origin/${safeBase}`], {
    cwd: root,
    allowFail: true,
  });
  if (remoteRef.status === 0) {
    return `origin/${safeBase}`;
  }
  const localRef = run("git", ["rev-parse", "--verify", "--quiet", `refs/heads/${safeBase}`], {
    cwd: root,
    allowFail: true,
  });
  if (localRef.status === 0) {
    return safeBase;
  }
  throw new Error(
    `Base branch '${safeBase}' was not found locally or on origin in ${root}. Pass 'baseBranch' explicitly if this repository uses another default branch.`,
  );
}

export function ensureNamedWorktree(
  repoPath: string,
  dirName: string,
  branch: string,
  baseBranch: string,
  options: NamedWorktreeOptions = {},
): Worktree {
  const root = resolve(repoPath);
  const safeDir = dirName.replace(/[^a-zA-Z0-9._-]/g, "-");
  if (!safeDir || safeDir === "." || safeDir === "..") {
    throw new Error(`Invalid worktree directory name: ${dirName}`);
  }
  const safeBranch = validateBranchName(branch, "branch");
  ensureGungnirGitExclude(root);
  const path = join(root, ".gungnir", "worktrees", safeDir);
  mkdirSync(join(root, ".gungnir", "worktrees"), { recursive: true });
  const start = resolveBaseRef(root, baseBranch);

  const existing = run("git", ["worktree", "list", "--porcelain"], { cwd: root }).stdout;
  if (isWorktreeRegistered(existing, path)) {
    const actual = currentBranch(path);
    if (actual !== safeBranch) {
      throw new Error(
        `Existing worktree ${path} is checked out on '${actual || "(detached HEAD)"}', expected '${safeBranch}'.`,
      );
    }
    return { path, branch: safeBranch, baseRef: start };
  }

  const branchInUseAt = findBranchWorktree(existing, safeBranch);
  if (branchInUseAt) {
    throw new Error(
      `Branch '${safeBranch}' is already checked out in worktree '${branchInUseAt}'.`,
    );
  }

  const branchExists = run("git", ["show-ref", "--verify", "--quiet", `refs/heads/${safeBranch}`], {
    cwd: root,
    allowFail: true,
  });
  if (branchExists.status === 0) {
    run("git", ["worktree", "add", path, safeBranch], { cwd: root });
    return { path, branch: safeBranch, baseRef: start };
  }

  run("git", ["fetch", "origin", "--", `refs/heads/${safeBranch}:refs/remotes/origin/${safeBranch}`], {
    cwd: root,
    allowFail: true,
  });
  const remoteExists = run(
    "git",
    ["show-ref", "--verify", "--quiet", `refs/remotes/origin/${safeBranch}`],
    { cwd: root, allowFail: true },
  );
  if (remoteExists.status === 0) {
    run("git", ["worktree", "add", "-b", safeBranch, path, `origin/${safeBranch}`], { cwd: root });
    return { path, branch: safeBranch, baseRef: start };
  }

  if (options.requireExistingBranch) {
    throw new Error(
      `Branch '${safeBranch}' does not exist locally or on origin. Pass an existing branch for polish mode.`,
    );
  }

  run("git", ["worktree", "add", "-b", safeBranch, path, start], { cwd: root });
  return { path, branch: safeBranch, baseRef: start };
}

export function ensureWorktree(repoPath: string, issue: number, baseBranch: string): Worktree {
  return ensureNamedWorktree(repoPath, `issue-${issue}`, issueBranch(issue), baseBranch);
}

export function createDetachedReviewWorktree(
  repoPath: string,
  issue: number,
  commit: string,
  tag: string,
): string {
  const root = resolve(repoPath);
  const safeTag = tag.replace(/[^a-zA-Z0-9._-]/g, "-");
  const path = join(root, ".gungnir", "worktrees", `review-${issue}-${safeTag}`);
  mkdirSync(join(root, ".gungnir", "worktrees"), { recursive: true });
  run("git", ["worktree", "remove", "--force", path], { cwd: root, allowFail: true });
  run("git", ["worktree", "add", "--detach", path, commit], { cwd: root });
  return path;
}

export function removeWorktreeAtPath(repoPath: string, path: string): void {
  const root = resolve(repoPath);
  run("git", ["worktree", "remove", "--force", path], { cwd: root, allowFail: true });
  run("git", ["worktree", "prune"], { cwd: root, allowFail: true });
}

export function removeWorktree(repoPath: string, issue: number): void {
  const root = resolve(repoPath);
  const path = join(root, ".gungnir", "worktrees", `issue-${issue}`);
  removeWorktreeAtPath(root, path);
}

export function headSha(cwd: string): string {
  return run("git", ["rev-parse", "HEAD"], { cwd }).stdout.trim();
}

export function currentBranch(cwd: string): string {
  return run("git", ["branch", "--show-current"], { cwd }).stdout.trim();
}

export function isWorkingTreeClean(cwd: string): boolean {
  return run("git", ["status", "--porcelain", "--", ".", ":(exclude).gungnir"], { cwd }).stdout.trim() === "";
}

/**
 * Commit working-tree changes safely: strips host secrets, disables git hooks,
 * defaults to tracked files only (for deterministic auto-fixers), and checks
 * the staged index before invoking `git commit`.
 */
export function commitAll(
  cwd: string,
  message: string,
  options: CommitOptions = {},
): { committed: boolean; commit: string } {
  const trackedOnly = options.trackedOnly ?? true;
  const env = sanitizedBuildEnv();
  if (trackedOnly) {
    run("git", ["add", "-u", "--", ".", ":(exclude).gungnir"], { cwd, env });
  } else {
    run("git", ["add", "-A", "--", ".", ":(exclude).gungnir"], { cwd, env });
  }
  const hasStaged = run("git", ["diff", "--cached", "--quiet"], {
    cwd,
    env,
    allowFail: true,
  });
  if (hasStaged.status === 0) {
    return { committed: false, commit: headSha(cwd) };
  }
  run("git", ["-c", "core.hooksPath=/dev/null", "commit", "--no-verify", "-m", message], {
    cwd,
    env,
  });
  return { committed: true, commit: headSha(cwd) };
}

export function diffAgainst(cwd: string, baseRef: string): string {
  return run(
    "git",
    ["-c", "core.quotePath=false", "diff", "--no-renames", `${baseRef}...HEAD`, "--"],
    { cwd },
  ).stdout;
}

export function changedFiles(cwd: string, baseRef: string): string[] {
  return run(
    "git",
    ["-c", "core.quotePath=false", "diff", "--no-renames", "--name-only", `${baseRef}...HEAD`, "--"],
    { cwd },
  )
    .stdout.split("\n")
    .filter(Boolean);
}

export function changedFilesBetween(cwd: string, fromCommit: string, toCommit = "HEAD"): string[] {
  return run(
    "git",
    ["-c", "core.quotePath=false", "diff", "--no-renames", "--name-only", `${fromCommit}..${toCommit}`, "--"],
    { cwd },
  )
    .stdout.split("\n")
    .filter(Boolean);
}

export function pushBranch(cwd: string, branch: string, protectedBaseBranch?: string): void {
  const safeBranch = validateBranchName(branch, "branch");
  if (
    safeBranch === "main" ||
    safeBranch === "master" ||
    (protectedBaseBranch && safeBranch === protectedBaseBranch)
  ) {
    throw new Error(`Refusing to push protected branch '${safeBranch}'.`);
  }
  run("git", ["push", "-u", "origin", "--", `refs/heads/${safeBranch}:refs/heads/${safeBranch}`], {
    cwd,
  });
}

export function parseDiffNumstat(numstat: string): { lines: number; hasBinary: boolean } {
  let lines = 0;
  let hasBinary = false;
  for (const row of numstat.split("\n")) {
    if (!row.trim()) continue;
    const [added, deleted] = row.split("\t");
    if (added === "-" || deleted === "-") {
      hasBinary = true;
      continue;
    }
    const a = Number(added);
    const d = Number(deleted);
    if (Number.isFinite(a)) lines += a;
    if (Number.isFinite(d)) lines += d;
  }
  return { lines, hasBinary };
}

export function diffStats(cwd: string, baseRef: string): DiffStats {
  const files = changedFiles(cwd, baseRef);
  const numstat = run(
    "git",
    ["-c", "core.quotePath=false", "diff", "--no-renames", "--numstat", `${baseRef}...HEAD`, "--"],
    { cwd },
  ).stdout;
  const { lines, hasBinary } = parseDiffNumstat(numstat);
  return { files: files.length, lines, hasBinary };
}
