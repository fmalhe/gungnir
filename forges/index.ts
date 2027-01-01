import { githubForge } from "./github.ts";
import { gitlabForge } from "./gitlab.ts";
import type { Forge, ForgeKind } from "./types.ts";
import { run } from "./exec.ts";

export type { ChangeRequest, CiStatus, CreateChangeRequestInput, Forge, ForgeKind, IssueDetail, ReviewVerdict } from "./types.ts";
export { APPROVAL_LABEL } from "./types.ts";
export { githubForge } from "./github.ts";
export { gitlabForge } from "./gitlab.ts";

export function detectForge(cwd?: string): ForgeKind {
  const fromEnv = (process.env.GUNGNIR_FORGE || "").toLowerCase();
  if (fromEnv === "github" || fromEnv === "gitlab") return fromEnv;
  try {
    const remote = run("git", ["remote", "get-url", "origin"], { cwd, allowFail: true }).stdout.trim();
    if (remote.includes("gitlab")) return "gitlab";
    if (remote.includes("github")) return "github";
  } catch {
    // Fall through to the default.
  }
  return "github";
}

export function parseRemote(remote: string): string {
  const cleaned = remote.trim().replace(/\.git$/, "");
  const ssh = cleaned.match(/^git@[^:]+:(.+)$/);
  if (ssh) return ssh[1];
  try {
    const url = new URL(cleaned);
    const path = url.pathname.replace(/^\//, "");
    if (path.includes("/")) return path;
  } catch {
    // Fall through.
  }
  const plain = cleaned.match(/([^/:]+\/[^/]+(?:\/[^/]+)*)$/);
  if (plain) return plain[1];
  throw new Error(`Could not parse repository from remote: ${remote}`);
}

export function detectRepo(cwd?: string): string {
  if (process.env.GUNGNIR_REPO) return process.env.GUNGNIR_REPO;
  const remote = run("git", ["remote", "get-url", "origin"], { cwd }).stdout.trim();
  return parseRemote(remote);
}

export function getForge(kind?: ForgeKind, cwd?: string): Forge {
  const resolved = kind ?? detectForge(cwd);
  return resolved === "gitlab" ? gitlabForge : githubForge;
}
