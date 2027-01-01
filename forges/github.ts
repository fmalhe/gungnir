import { APPROVAL_LABEL, type ChangeRequest, type CiStatus, type CreateChangeRequestInput, type Forge, type IssueDetail, type ReviewVerdict } from "./types.ts";
import { run, runJson } from "./exec.ts";

interface GhLabel {
  name: string;
}

interface GhIssue {
  number: number;
  title: string;
  body: string;
  labels: GhLabel[];
  url: string;
  updatedAt: string;
}

interface GhPr {
  number: number;
  url: string;
  title: string;
  body: string;
  headRefOid: string;
  headRefName: string;
  baseRefName: string;
  labels: GhLabel[];
  state: string;
}

function labelsOf(labels: GhLabel[] | undefined): string[] {
  return (labels ?? []).map((label) => label.name);
}

function toChange(pr: GhPr): ChangeRequest {
  return {
    id: pr.number,
    url: pr.url,
    title: pr.title,
    body: pr.body ?? "",
    headSha: pr.headRefOid,
    sourceBranch: pr.headRefName,
    targetBranch: pr.baseRefName,
    labels: labelsOf(pr.labels),
    state: pr.state,
  };
}

function findOpenPr(repo: string, sourceBranch: string, cwd?: string): ChangeRequest | undefined {
  const list = runJson<GhPr[]>(
    "gh",
    [
      "pr",
      "list",
      "--repo",
      repo,
      "--head",
      sourceBranch,
      "--state",
      "open",
      "--json",
      "number,url,title,body,headRefOid,headRefName,baseRefName,labels,state",
    ],
    cwd,
  );
  return list[0] ? toChange(list[0]) : undefined;
}

function readPr(repo: string, id: number, cwd?: string): ChangeRequest {
  return toChange(
    runJson<GhPr>(
      "gh",
      [
        "pr",
        "view",
        String(id),
        "--repo",
        repo,
        "--json",
        "number,url,title,body,headRefOid,headRefName,baseRefName,labels,state",
      ],
      cwd,
    ),
  );
}

export const githubForge: Forge = {
  kind: "github",

  readIssue(repo, number, cwd) {
    const issue = runJson<GhIssue>(
      "gh",
      ["issue", "view", String(number), "--repo", repo, "--json", "number,title,body,labels,url,updatedAt"],
      cwd,
    );
    return {
      number: issue.number,
      title: issue.title,
      body: issue.body ?? "",
      labels: labelsOf(issue.labels),
      url: issue.url,
      updatedAt: issue.updatedAt,
    } satisfies IssueDetail;
  },

  createOrUpdateChangeRequest(repo, input: CreateChangeRequestInput, cwd) {
    const existing = findOpenPr(repo, input.sourceBranch, cwd);
    if (existing) {
      run("gh", ["pr", "edit", String(existing.id), "--repo", repo, "--title", input.title, "--body", input.body], { cwd });
      return readPr(repo, existing.id, cwd);
    }
    run(
      "gh",
      [
        "pr",
        "create",
        "--repo",
        repo,
        "--head",
        input.sourceBranch,
        "--base",
        input.targetBranch,
        "--title",
        input.title,
        "--body",
        input.body,
      ],
      { cwd },
    );
    const created = findOpenPr(repo, input.sourceBranch, cwd);
    if (!created) {
      throw new Error(`GitHub pull request for ${input.sourceBranch} was not found after create`);
    }
    return created;
  },

  fetchDiff(repo, id, cwd) {
    return run("gh", ["pr", "diff", String(id), "--repo", repo], { cwd }).stdout;
  },

  fetchCiStatus(repo, sha, cwd) {
    const combined = runJson<{ state: string; statuses?: Array<{ context: string; state: string }> }>(
      "gh",
      ["api", `repos/${repo}/commits/${sha}/status`],
      cwd,
    );
    const checks = run(
      "gh",
      ["api", `repos/${repo}/commits/${sha}/check-runs`, "--jq", "[.check_runs[] | {name, status, conclusion}]"],
      { cwd, allowFail: true },
    );
    let state: CiStatus["state"] = "none";
    if (combined.state === "success") state = "passing";
    else if (combined.state === "failure" || combined.state === "error") state = "failing";
    else if (combined.state === "pending") state = "pending";
    return {
      state,
      sha,
      details: JSON.stringify({ combined, checks: checks.stdout }),
    };
  },

  postComment(repo, id, body, cwd) {
    run("gh", ["pr", "comment", String(id), "--repo", repo, "--body", body], { cwd });
  },

  postReviewVerdict(repo, id, review: ReviewVerdict, cwd) {
    const event = review.verdict === "approve" ? "COMMENT" : "COMMENT";
    const body = `**${review.role} review: ${review.verdict}** (commit \`${review.commit}\`)\n\n${review.body}`;
    run("gh", ["pr", "review", String(id), "--repo", repo, "--comment", "--body", body], { cwd });
    void event;
  },

  hasApprovalLabel(repo, id, cwd) {
    return readPr(repo, id, cwd).labels.includes(APPROVAL_LABEL);
  },

  merge(repo, id, authorized, cwd) {
    if (!authorized) {
      throw new Error("Refusing to merge: merge was not explicitly authorized");
    }
    run("gh", ["pr", "merge", String(id), "--repo", repo, "--squash"], { cwd });
  },
};
