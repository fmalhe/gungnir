/** Shared forge types. GitHub pull requests and GitLab merge requests map onto ChangeRequest. */

export type ForgeKind = "github" | "gitlab";

export type CiState = "passing" | "failing" | "pending" | "none";

export interface IssueDetail {
  number: number;
  title: string;
  body: string;
  labels: string[];
  url: string;
  updatedAt: string;
}

export interface ChangeRequest {
  id: number;
  url: string;
  title: string;
  body: string;
  headSha: string;
  sourceBranch: string;
  targetBranch: string;
  labels: string[];
  state: string;
}

export interface CiStatus {
  state: CiState;
  sha: string;
  details: string;
}

export interface ReviewVerdict {
  role: string;
  verdict: "approve" | "reject";
  commit: string;
  body: string;
}

export interface CreateChangeRequestInput {
  title: string;
  body: string;
  sourceBranch: string;
  targetBranch: string;
}

export interface MergeOptions {
  authorized: boolean;
  expectedHeadSha: string;
}

export interface Forge {
  kind: ForgeKind;
  readIssue(repo: string, number: number, cwd?: string): IssueDetail;
  readChangeRequest(repo: string, id: number, cwd?: string): ChangeRequest;
  createOrUpdateChangeRequest(
    repo: string,
    input: CreateChangeRequestInput,
    cwd?: string,
  ): ChangeRequest;
  fetchDiff(repo: string, id: number, cwd?: string): string;
  fetchCiStatus(repo: string, sha: string, cwd?: string): CiStatus;
  postComment(repo: string, id: number, body: string, cwd?: string): void;
  postReviewVerdict(repo: string, id: number, review: ReviewVerdict, cwd?: string): void;
  hasApprovalLabel(repo: string, id: number, cwd?: string): boolean;
  merge(repo: string, id: number, options: MergeOptions, cwd?: string): void;
}

export const APPROVAL_LABEL = "factory-change-approved";
