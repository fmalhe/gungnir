import { githubForge } from "./github.ts";
import { gitlabForge } from "./gitlab.ts";
import type { Forge, ForgeKind } from "./types.ts";
import { run } from "./exec.ts";

export type {
  ChangeRequest,
  CiStatus,
  CreateChangeRequestInput,
  Forge,
  ForgeKind,
  IssueDetail,
  MergeOptions,
  ReviewVerdict,
} from "./types.ts";
export { APPROVAL_LABEL } from "./types.ts";
export { githubForge } from "./github.ts";
export { gitlabForge } from "./gitlab.ts";

export function extractRemoteHost(remote: string): string | undefined {
  const cleaned = remote.trim();
  if (!cleaned) return undefined;
  const scp = cleaned.match(/^(?:[^@/\s]+@)?([^:/\s]+):/);
  if (scp && !cleaned.includes("://")) {
    return scp[1].toLowerCase();
  }
  try {
    const url = new URL(cleaned);
    return url.hostname.toLowerCase() || undefined;
  } catch {
    return undefined;
  }
}

export function detectForgeFromRemote(remote: string): ForgeKind | undefined {
  const host = extractRemoteHost(remote);
  if (!host) return undefined;
  if (host === "github.com" || host.endsWith(".github.com") || host.includes("github")) {
    return "github";
  }
  if (host === "gitlab.com" || host.endsWith(".gitlab.com") || host.includes("gitlab")) {
    return "gitlab";
  }
  return undefined;
}

export function detectForge(cwd?: string): ForgeKind {
  const fromEnv = (process.env.GUNGNIR_FORGE || "").toLowerCase();
  if (fromEnv === "github" || fromEnv === "gitlab") return fromEnv;

  const remote = run("git", ["remote", "get-url", "origin"], { cwd, allowFail: true }).stdout.trim();
  const fromRemote = detectForgeFromRemote(remote);
  if (fromRemote) return fromRemote;

  if (process.env.GITLAB_CI === "true" || process.env.GITLAB_HOST || process.env.CI_SERVER_HOST) {
    return "gitlab";
  }
  if (process.env.GITHUB_ACTIONS === "true") {
    return "github";
  }

  throw new Error(
    `Could not determine forge from origin remote (${remote || "unset"}). Set GUNGNIR_FORGE=github|gitlab or pass forge explicitly.`,
  );
}

export function parseRemote(remote: string): string {
  const cleaned = remote.trim().replace(/\/+$/, "").replace(/\.git$/, "");
  const ssh = cleaned.match(/^[^@/\s]+@[^:/\s]+:\/?(.+)$/);
  if (ssh && !cleaned.includes("://")) {
    return ssh[1].replace(/^\/+/, "");
  }
  try {
    const url = new URL(cleaned);
    const path = url.pathname.replace(/^\/+/, "").replace(/\/+$/, "");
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
