import { mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { run } from "../../../forges/exec.ts";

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

export function issueBranch(issue: number): string {
  return `factory/issue-${issue}`;
}

/** Exact line check against `git worktree list --porcelain` to avoid issue-1 vs issue-12 prefix collisions. */
export function isWorktreeRegistered(porcelain: string, targetPath: string): boolean {
  const resolved = resolve(targetPath);
  return porcelain
    .split("\n")
    .some((line) => line === `worktree ${targetPath}` || line === `worktree ${resolved}`);
}

export function ensureWorktree(repoPath: string, issue: number, baseBranch: string): Worktree {
  const root = resolve(repoPath);
  const branch = issueBranch(issue);
  const path = join(root, ".gungnir", "worktrees", `issue-${issue}`);
  mkdirSync(join(root, ".gungnir", "worktrees"), { recursive: true });
  run("git", ["fetch", "origin", "--", baseBranch], { cwd: root, allowFail: true });
  const baseRef = run("git", ["rev-parse", "--verify", `origin/${baseBranch}`], {
    cwd: root,
    allowFail: true,
  });
  const start = baseRef.status === 0 ? `origin/${baseBranch}` : baseBranch;

  const existing = run("git", ["worktree", "list", "--porcelain"], { cwd: root }).stdout;
  if (isWorktreeRegistered(existing, path)) {
    return { path, branch, baseRef: start };
  }

  const branchExists = run("git", ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`], {
    cwd: root,
    allowFail: true,
  });
  if (branchExists.status === 0) {
    run("git", ["worktree", "add", path, branch], { cwd: root });
  } else {
    run("git", ["worktree", "add", "-b", branch, path, start], { cwd: root });
  }
  return { path, branch, baseRef: start };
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
  return run("git", ["status", "--porcelain"], { cwd }).stdout.trim() === "";
}

export function diffAgainst(cwd: string, baseRef: string): string {
  return run("git", ["-c", "core.quotePath=false", "diff", "--no-renames", `${baseRef}...HEAD`], {
    cwd,
  }).stdout;
}

export function changedFiles(cwd: string, baseRef: string): string[] {
  return run(
    "git",
    ["-c", "core.quotePath=false", "diff", "--no-renames", "--name-only", `${baseRef}...HEAD`],
    { cwd },
  )
    .stdout.split("\n")
    .filter(Boolean);
}

export function pushBranch(cwd: string, branch: string): void {
  run("git", ["push", "-u", "origin", branch], { cwd });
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
    ["-c", "core.quotePath=false", "diff", "--no-renames", "--numstat", `${baseRef}...HEAD`],
    { cwd },
  ).stdout;
  const { lines, hasBinary } = parseDiffNumstat(numstat);
  return { files: files.length, lines, hasBinary };
}
