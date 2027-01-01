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

export interface GhCombinedStatus {
  state?: string;
  statuses?: Array<{ context?: string; state?: string }>;
}

export interface GhCheckRun {
  name?: string;
  status?: string;
  conclusion?: string | null;
}

const PASSING_CHECK_CONCLUSIONS = new Set(["success", "neutral", "skipped"]);

/**
 * Fail-closed CI aggregation combining GitHub Actions check-runs and legacy commit statuses.
 */
export function evaluateGitHubCiStatus(
  combined: GhCombinedStatus,
  checkRuns: GhCheckRun[],
): CiState {
  const statuses = combined.statuses ?? [];
  let hasAny = false;
  let hasPending = false;

  for (const check of checkRuns) {
    hasAny = true;
    if (check.status !== "completed") {
      hasPending = true;
      continue;
    }
    if (!check.conclusion || !PASSING_CHECK_CONCLUSIONS.has(check.conclusion)) {
      return "failing";
    }
  }

  for (const st of statuses) {
    hasAny = true;
    if (st.state === "failure" || st.state === "error") {
      return "failing";
    }
    if (st.state !== "success") {
      hasPending = true;
    }
  }

  if (statuses.length > 0 && (combined.state === "failure" || combined.state === "error")) {
    return "failing";
  }

  if (!hasAny) {
    return "none";
  }
  if (hasPending) {
    return "pending";
  }
  return "passing";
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

  readChangeRequest(repo, id, cwd) {
    return readPr(repo, id, cwd);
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
    const combined = runJson<GhCombinedStatus>(
      "gh",
      ["api", `repos/${repo}/commits/${sha}/status`],
      cwd,
    );
    const pages = runJson<Array<{ check_runs?: GhCheckRun[] }>>(
      "gh",
      ["api", "--paginate", "--slurp", `repos/${repo}/commits/${sha}/check-runs?per_page=100`],
      cwd,
    );
    const checkRuns = pages.flatMap((page) => page.check_runs ?? []);
    const state = evaluateGitHubCiStatus(combined, checkRuns);
    return {
      state,
      sha,
      details: JSON.stringify({
        combined,
        checks: checkRuns.map((c) => ({ name: c.name, status: c.status, conclusion: c.conclusion })),
      }),
    } satisfies CiStatus;
  },

  postComment(repo, id, body, cwd) {
    run("gh", ["pr", "comment", String(id), "--repo", repo, "--body", body], { cwd });
  },

  postReviewVerdict(repo, id, review: ReviewVerdict, cwd) {
    const body = `**${review.role} review: ${review.verdict}** (commit \`${review.commit}\`)\n\n${review.body}`;
    run("gh", ["pr", "review", String(id), "--repo", repo, "--comment", "--body", body], { cwd });
  },

  hasApprovalLabel(repo, id, cwd) {
    return readPr(repo, id, cwd).labels.includes(APPROVAL_LABEL);
  },

  merge(repo, id, options: MergeOptions, cwd) {
    if (!options.authorized) {
      throw new Error("Refusing to merge: merge was not explicitly authorized");
    }
    if (!options.expectedHeadSha) {
      throw new Error("Refusing to merge: expectedHeadSha is required");
    }
    run(
      "gh",
      [
        "pr",
        "merge",
        String(id),
        "--repo",
        repo,
        "--squash",
        "--match-head-commit",
        options.expectedHeadSha,
      ],
      { cwd },
    );
  },
};
