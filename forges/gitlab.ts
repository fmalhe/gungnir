import {
  APPROVAL_LABEL,
  type ChangeRequest,
  type CiState,
  type CiStatus,
  type CreateChangeRequestInput,
  type Forge,
  type IssueDetail,
  type MergeOptions,
  type ReviewVerdict,
} from "./types.ts";
import { commandExists, encodeProject, run } from "./exec.ts";

interface GlLabelIssue {
  iid: number;
  title: string;
  description: string | null;
  labels: string[];
  web_url: string;
  updated_at: string;
}

interface GlMr {
  iid: number;
  web_url: string;
  title: string;
  description: string | null;
  sha: string | null;
  diff_refs?: { head_sha?: string | null };
  source_branch: string;
  target_branch: string;
  labels: string[];
  state: string;
}

export interface GlPipeline {
  status?: string;
  source?: string;
}

export interface GlCommitStatus {
  name?: string;
  status?: string;
}

export function normalizeGitLabHost(raw?: string): string {
  const value = (raw || "").trim();
  if (!value) return "gitlab.com";
  return value.replace(/^https?:\/\//i, "").replace(/\/+$/, "");
}

function gitlabHost(): string {
  return normalizeGitLabHost(process.env.GITLAB_HOST || process.env.CI_SERVER_HOST);
}

export function gitlabAuthHeader(
  env: NodeJS.ProcessEnv = process.env,
): { header: "PRIVATE-TOKEN" | "JOB-TOKEN"; token: string } | undefined {
  if (env.GITLAB_TOKEN) {
    return { header: "PRIVATE-TOKEN", token: env.GITLAB_TOKEN };
  }
  if (env.GLAB_TOKEN) {
    return { header: "PRIVATE-TOKEN", token: env.GLAB_TOKEN };
  }
  if (env.CI_JOB_TOKEN) {
    return { header: "JOB-TOKEN", token: env.CI_JOB_TOKEN };
  }
  return undefined;
}

function glabAvailable(): boolean {
  return commandExists("glab");
}

function rest<T>(method: string, path: string, body?: Record<string, unknown>): T {
  const auth = gitlabAuthHeader();
  if (!auth) {
    throw new Error("GitLab REST fallback needs GITLAB_TOKEN, GLAB_TOKEN, or CI_JOB_TOKEN");
  }
  const url = `https://${gitlabHost()}/api/v4/${path}`;
  // Pass auth header via curl --config - over stdin so tokens never appear in argv/ps.
  const escapedToken = auth.token.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
  const curlConfig = [
    `header = "${auth.header}: ${escapedToken}"`,
    'header = "Content-Type: application/json"',
  ].join("\n");
  const args = ["-sS", "--fail-with-body", "--config", "-", "-X", method];
  if (body) {
    args.push("-d", JSON.stringify(body));
  }
  args.push(url);
  const { stdout } = run("curl", args, { input: `${curlConfig}\n` });
  return stdout ? (JSON.parse(stdout) as T) : ({} as T);
}

function toChange(mr: GlMr): ChangeRequest {
  const headSha = mr.sha ?? mr.diff_refs?.head_sha ?? "";
  return {
    id: mr.iid,
    url: mr.web_url,
    title: mr.title,
    body: mr.description ?? "",
    headSha,
    sourceBranch: mr.source_branch,
    targetBranch: mr.target_branch,
    labels: mr.labels ?? [],
    state: mr.state,
  };
}

function readMr(repo: string, id: number, cwd?: string): ChangeRequest {
  if (glabAvailable()) {
    const raw = run("glab", ["mr", "view", String(id), "-R", repo, "-F", "json"], { cwd }).stdout;
    return toChange(JSON.parse(raw) as GlMr);
  }
  return toChange(rest<GlMr>("GET", `projects/${encodeProject(repo)}/merge_requests/${id}`));
}

function findOpenMr(repo: string, sourceBranch: string, cwd?: string): ChangeRequest | undefined {
  if (glabAvailable()) {
    const raw = run("glab", ["mr", "list", "-R", repo, "--source-branch", sourceBranch, "-F", "json"], { cwd }).stdout;
    if (!raw.trim()) return undefined;
    const list = JSON.parse(raw) as GlMr[];
    const open = list.find((mr) => mr.state === "opened" || mr.state === "open");
    return open ? toChange(open) : undefined;
  }
  const list = rest<GlMr[]>(
    "GET",
    `projects/${encodeProject(repo)}/merge_requests?state=opened&source_branch=${encodeURIComponent(sourceBranch)}`,
  );
  const open = list.find((mr) => mr.state === "opened" || mr.state === "open");
  return open ? toChange(open) : undefined;
}

function mapGitlabStatus(status: string): CiState {
  if (status === "success") return "passing";
  if (status === "failed" || status === "canceled" || status === "skipped") return "failing";
  if (
    status === "pending" ||
    status === "running" ||
    status === "created" ||
    status === "waiting_for_resource" ||
    status === "preparing" ||
    status === "scheduled" ||
    status === "manual"
  ) {
    return "pending";
  }
  if (status === "none" || status === "") return "none";
  return "pending";
}

export function evaluateGitLabCiStatus(
  pipelines: GlPipeline[],
  statuses: GlCommitStatus[],
): CiState {
  const states: CiState[] = [];
  if (pipelines.length > 0) {
    // Prefer the latest merge_request_event pipeline when present.
    const mrPipeline = pipelines.find((p) => p.source === "merge_request_event");
    const target = mrPipeline ?? pipelines[0];
    states.push(mapGitlabStatus(target.status ?? ""));
  }
  for (const st of statuses) {
    states.push(mapGitlabStatus(st.status ?? ""));
  }
  if (states.length === 0) return "none";
  if (states.includes("failing")) return "failing";
  if (states.includes("pending")) return "pending";
  if (states.every((s) => s === "passing")) return "passing";
  return "pending";
}

export const gitlabForge: Forge = {
  kind: "gitlab",

  readIssue(repo, number, cwd) {
    if (glabAvailable()) {
      const raw = run("glab", ["issue", "view", String(number), "-R", repo, "-F", "json"], { cwd }).stdout;
      const issue = JSON.parse(raw) as GlLabelIssue;
      return {
        number: issue.iid,
        title: issue.title,
        body: issue.description ?? "",
        labels: issue.labels ?? [],
        url: issue.web_url,
        updatedAt: issue.updated_at,
      } satisfies IssueDetail;
    }
    const issue = rest<GlLabelIssue>("GET", `projects/${encodeProject(repo)}/issues/${number}`);
    return {
      number: issue.iid,
      title: issue.title,
      body: issue.description ?? "",
      labels: issue.labels ?? [],
      url: issue.web_url,
      updatedAt: issue.updated_at,
    };
  },

  readChangeRequest(repo, id, cwd) {
    return readMr(repo, id, cwd);
  },

  createOrUpdateChangeRequest(repo, input: CreateChangeRequestInput, cwd) {
    const existing = findOpenMr(repo, input.sourceBranch, cwd);
    if (existing) {
      if (glabAvailable()) {
        run(
          "glab",
          ["mr", "update", String(existing.id), "-R", repo, "--title", input.title, "--description", input.body],
          { cwd },
        );
      } else {
        rest("PUT", `projects/${encodeProject(repo)}/merge_requests/${existing.id}`, {
          title: input.title,
          description: input.body,
        });
      }
      return readMr(repo, existing.id, cwd);
    }
    if (glabAvailable()) {
      run(
        "glab",
        [
          "mr",
          "create",
          "-R",
          repo,
          "--source-branch",
          input.sourceBranch,
          "--target-branch",
          input.targetBranch,
          "--title",
          input.title,
          "--description",
          input.body,
          "--yes",
        ],
        { cwd },
      );
    } else {
      const created = rest<GlMr>("POST", `projects/${encodeProject(repo)}/merge_requests`, {
        source_branch: input.sourceBranch,
        target_branch: input.targetBranch,
        title: input.title,
        description: input.body,
      });
      if (created.iid) {
        return toChange(created);
      }
    }
    const found = findOpenMr(repo, input.sourceBranch, cwd);
    if (!found) {
      throw new Error(`GitLab merge request for ${input.sourceBranch} was not found after create`);
    }
    return found;
  },

  fetchDiff(repo, id, cwd) {
    if (glabAvailable()) {
      return run("glab", ["mr", "diff", String(id), "-R", repo], { cwd }).stdout;
    }
    const diffs = rest<Array<{ diff: string; old_path?: string; new_path: string }>>(
      "GET",
      `projects/${encodeProject(repo)}/merge_requests/${id}/diffs`,
    );
    return diffs
      .map((change) => `diff --git a/${change.old_path ?? change.new_path} b/${change.new_path}\n${change.diff}`)
      .join("\n");
  },

  fetchCiStatus(repo, sha, cwd) {
    const encoded = encodeProject(repo);
    let pipelines: GlPipeline[];
    let statuses: GlCommitStatus[];
    if (glabAvailable()) {
      const pRaw = run("glab", ["api", `projects/${encoded}/pipelines?sha=${encodeURIComponent(sha)}`], { cwd }).stdout;
      const sRaw = run(
        "glab",
        ["api", `projects/${encoded}/repository/commits/${encodeURIComponent(sha)}/statuses`],
        { cwd },
      ).stdout;
      pipelines = JSON.parse(pRaw || "[]") as GlPipeline[];
      statuses = JSON.parse(sRaw || "[]") as GlCommitStatus[];
    } else {
      pipelines = rest<GlPipeline[]>("GET", `projects/${encoded}/pipelines?sha=${encodeURIComponent(sha)}`);
      statuses = rest<GlCommitStatus[]>(
        "GET",
        `projects/${encoded}/repository/commits/${encodeURIComponent(sha)}/statuses`,
      );
    }
    const state = evaluateGitLabCiStatus(pipelines, statuses);
    return {
      state,
      sha,
      details: JSON.stringify({ pipelines, statuses }),
    } satisfies CiStatus;
  },

  postComment(repo, id, body, cwd) {
    if (glabAvailable()) {
      run("glab", ["mr", "note", String(id), "-R", repo, "--message", body], { cwd });
      return;
    }
    rest("POST", `projects/${encodeProject(repo)}/merge_requests/${id}/notes`, { body });
  },

  postReviewVerdict(repo, id, review: ReviewVerdict, cwd) {
    const body = `**${review.role} review: ${review.verdict}** (commit \`${review.commit}\`)\n\n${review.body}`;
    gitlabForge.postComment(repo, id, body, cwd);
  },

  hasApprovalLabel(repo, id, cwd) {
    return readMr(repo, id, cwd).labels.includes(APPROVAL_LABEL);
  },

  merge(repo, id, options: MergeOptions, cwd) {
    if (!options.authorized) {
      throw new Error("Refusing to merge: merge was not explicitly authorized");
    }
    if (!options.expectedHeadSha) {
      throw new Error("Refusing to merge: expectedHeadSha is required");
    }
    const encoded = encodeProject(repo);
    if (glabAvailable()) {
      run(
        "glab",
        [
          "api",
          "--method",
          "PUT",
          `projects/${encoded}/merge_requests/${id}/merge`,
          "-F",
          "squash=true",
          "-f",
          `sha=${options.expectedHeadSha}`,
        ],
        { cwd },
      );
      return;
    }
    rest("PUT", `projects/${encoded}/merge_requests/${id}/merge`, {
      squash: true,
      sha: options.expectedHeadSha,
    });
  },
};