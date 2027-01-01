import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { run } from "../../../forges/exec.ts";

export interface Worktree {
  path: string;
  branch: string;
  baseRef: string;
}

export function issueBranch(issue: number): string {
  return `factory/issue-${issue}`;
}

export function ensureWorktree(repoPath: string, issue: number, baseBranch: string): Worktree {
  const branch = issueBranch(issue);
  const path = join(repoPath, ".gungnir", "worktrees", `issue-${issue}`);
  mkdirSync(join(repoPath, ".gungnir", "worktrees"), { recursive: true });
  run("git", ["fetch", "origin", baseBranch], { cwd: repoPath, allowFail: true });
  const baseRef = run("git", ["rev-parse", `origin/${baseBranch}`], { cwd: repoPath, allowFail: true });
  const start = baseRef.status === 0 ? `origin/${baseBranch}` : baseBranch;

  const existing = run("git", ["worktree", "list", "--porcelain"], { cwd: repoPath }).stdout;
  if (existing.includes(`worktree ${path}`)) {
    return { path, branch, baseRef: start };
  }

  const branchExists = run("git", ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`], {
    cwd: repoPath,
    allowFail: true,
  });
  if (branchExists.status === 0) {
    run("git", ["worktree", "add", path, branch], { cwd: repoPath });
  } else {
    run("git", ["worktree", "add", "-b", branch, path, start], { cwd: repoPath });
  }
  return { path, branch, baseRef: start };
}

export function removeWorktree(repoPath: string, issue: number): void {
  const path = join(repoPath, ".gungnir", "worktrees", `issue-${issue}`);
  run("git", ["worktree", "remove", "--force", path], { cwd: repoPath, allowFail: true });
}

export function headSha(cwd: string): string {
  return run("git", ["rev-parse", "HEAD"], { cwd }).stdout.trim();
}

export function diffAgainst(cwd: string, baseRef: string): string {
  return run("git", ["diff", `${baseRef}...HEAD`], { cwd }).stdout;
}

export function changedFiles(cwd: string, baseRef: string): string[] {
  return run("git", ["diff", "--name-only", `${baseRef}...HEAD`], { cwd })
    .stdout.split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
}

export function pushBranch(cwd: string, branch: string): void {
  run("git", ["push", "-u", "origin", branch], { cwd });
}

export function diffStats(cwd: string, baseRef: string): { files: number; lines: number } {
  const files = changedFiles(cwd, baseRef);
  const numstat = run("git", ["diff", "--numstat", `${baseRef}...HEAD`], { cwd }).stdout;
  let lines = 0;
  for (const row of numstat.split("\n")) {
    const [added, deleted] = row.split("\t");
    const a = Number(added);
    const d = Number(deleted);
    if (Number.isFinite(a)) lines += a;
    if (Number.isFinite(d)) lines += d;
  }
  return { files: files.length, lines };
}
