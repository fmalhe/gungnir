import { APPROVAL_LABEL, type ChangeRequest, type CiStatus, type CreateChangeRequestInput, type Forge, type IssueDetail, type ReviewVerdict } from "./types.ts";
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
  sha: string;
  source_branch: string;
  target_branch: string;
  labels: string[];
  state: string;
}

function gitlabHost(): string {
  return process.env.GITLAB_HOST || process.env.CI_SERVER_HOST || "gitlab.com";
}

function gitlabToken(): string {
  return process.env.GITLAB_TOKEN || process.env.GLAB_TOKEN || process.env.CI_JOB_TOKEN || "";
}

function glabAvailable(): boolean {
  return commandExists("glab");
}

function rest<T>(method: string, path: string, body?: Record<string, unknown>): T {
  const token = gitlabToken();
  if (!token) {
    throw new Error("GitLab REST fallback needs GITLAB_TOKEN, GLAB_TOKEN, or CI_JOB_TOKEN");
  }
  const url = `https://${gitlabHost()}/api/v4/${path}`;
  const args = ["-sS", "-X", method, "-H", `PRIVATE-TOKEN: ${token}`, "-H", "Content-Type: application/json"];
  if (body) {
    args.push("-d", JSON.stringify(body));
  }
  args.push(url);
  const { stdout } = run("curl", args);
  return stdout ? (JSON.parse(stdout) as T) : ({} as T);
}

function toChange(mr: GlMr): ChangeRequest {
  return {
    id: mr.iid,
    url: mr.web_url,
    title: mr.title,
    body: mr.description ?? "",
    headSha: mr.sha,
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
    const raw = run(
      "glab",
      ["mr", "list", "-R", repo, "--source-branch", sourceBranch, "-F", "json"],
      { cwd, allowFail: true },
    );
    if (raw.status !== 0 || !raw.stdout.trim()) return undefined;
    const list = JSON.parse(raw.stdout) as GlMr[];
    const open = list.find((mr) => mr.state === "opened" || mr.state === "open") ?? list[0];
    return open ? toChange(open) : undefined;
  }
  const list = rest<GlMr[]>(
    "GET",
    `projects/${encodeProject(repo)}/merge_requests?state=opened&source_branch=${encodeURIComponent(sourceBranch)}`,
  );
  return list[0] ? toChange(list[0]) : undefined;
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

  createOrUpdateChangeRequest(repo, input: CreateChangeRequestInput, cwd) {
    const existing = findOpenMr(repo, input.sourceBranch, cwd);
    if (existing) {
      if (glabAvailable()) {
        run("glab", ["mr", "update", String(existing.id), "-R", repo, "--title", input.title, "--description", input.body], { cwd });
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
      rest("POST", `projects/${encodeProject(repo)}/merge_requests`, {
        source_branch: input.sourceBranch,
        target_branch: input.targetBranch,
        title: input.title,
        description: input.body,
      });
    }
    const created = findOpenMr(repo, input.sourceBranch, cwd);
    if (!created) {
      throw new Error(`GitLab merge request for ${input.sourceBranch} was not found after create`);
    }
    return created;
  },

  fetchDiff(repo, id, cwd) {
    if (glabAvailable()) {
      return run("glab", ["mr", "diff", String(id), "-R", repo], { cwd }).stdout;
    }
    const changes = rest<{ changes?: Array<{ diff: string; new_path: string }> }>(
      "GET",
      `projects/${encodeProject(repo)}/merge_requests/${id}/changes`,
    );
    return (changes.changes ?? []).map((change) => `diff -- ${change.new_path}\n${change.diff}`).join("\n");
  },

  fetchCiStatus(repo, sha, cwd) {
    let pipelineStatus = "none";
    if (glabAvailable()) {
      const raw = run(
        "glab",
        ["api", `projects/${encodeProject(repo)}/repository/commits/${sha}/statuses`],
        { cwd, allowFail: true },
      );
      const pipelines = run(
        "glab",
        ["api", `projects/${encodeProject(repo)}/pipelines?sha=${sha}`],
        { cwd, allowFail: true },
      );
      try {
        const list = JSON.parse(pipelines.stdout || "[]") as Array<{ status: string }>;
        pipelineStatus = list[0]?.status ?? "none";
      } catch {
        pipelineStatus = "none";
      }
      return { state: mapGitlabStatus(pipelineStatus), sha, details: raw.stdout || pipelines.stdout };
    }
    const pipelines = rest<Array<{ status: string }>>(
      "GET",
      `projects/${encodeProject(repo)}/pipelines?sha=${encodeURIComponent(sha)}`,
    );
    pipelineStatus = pipelines[0]?.status ?? "none";
    return { state: mapGitlabStatus(pipelineStatus), sha, details: JSON.stringify(pipelines) };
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
    this.postComment(repo, id, body, cwd);
  },

  hasApprovalLabel(repo, id, cwd) {
    return readMr(repo, id, cwd).labels.includes(APPROVAL_LABEL);
  },

  merge(repo, id, authorized, cwd) {
    if (!authorized) {
      throw new Error("Refusing to merge: merge was not explicitly authorized");
    }
    if (glabAvailable()) {
      run("glab", ["mr", "merge", String(id), "-R", repo, "--yes"], { cwd });
      return;
    }
    rest("PUT", `projects/${encodeProject(repo)}/merge_requests/${id}/merge`, { squash: true });
  },
};

function mapGitlabStatus(status: string): CiStatus["state"] {
  if (status === "success") return "passing";
  if (status === "failed" || status === "canceled") return "failing";
  if (status === "pending" || status === "running" || status === "created") return "pending";
  if (status === "none" || status === "") return "none";
  return "pending";
}