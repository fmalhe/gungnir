/**
 * Gungnir factory workflow for T3 Code.
 *
 * Copy or point T3CODE_WORKFLOWS at this directory. Helper modules live in ./lib
 * (T3 ignores subfolders when scanning workflows). Prompts are read from
 * workers/<name>/worker.md and skills/repo-build/SKILL.md — one source of truth.
 *
 * Start:
 *   t3 workflow start gungnir-factory --input '{"issue":12,"repoPath":"/path/to/repo"}' --key issue/12/
 */
import { resolveConfig, agentModel, type FactoryConfig, type FactoryPayload } from "./lib/config.ts";
import { composeBrief, loadFactoryPrompts, type FactoryPrompts } from "./lib/prompts.ts";
import {
  changedFiles,
  diffAgainst,
  diffStats,
  ensureWorktree,
  headSha,
  pushBranch,
  removeWorktree,
} from "./lib/git.ts";
import { runRepoBuild, touchesProtectedPaths } from "./lib/build.ts";
import { getForge } from "../../forges/index.ts";

const { workflow, step, agent, ask, stop, title, within } = T3;

const Payload = Schema.Struct({
  issue: Schema.Number,
  repoPath: Schema.optional(Schema.String),
  factoryRoot: Schema.optional(Schema.String),
  forge: Schema.optional(Schema.Literals(["github", "gitlab"])),
  repo: Schema.optional(Schema.String),
  baseBranch: Schema.optional(Schema.String),
  autoMergeLowRisk: Schema.optional(Schema.Boolean),
});

const ConfigSchema = Schema.Struct({
  factoryRoot: Schema.String,
  repoPath: Schema.String,
  repo: Schema.String,
  forge: Schema.Literals(["github", "gitlab"]),
  baseBranch: Schema.String,
  autoMergeLowRisk: Schema.Boolean,
  modelsJson: Schema.String,
});

const PromptSchema = Schema.Struct({
  name: Schema.String,
  path: Schema.String,
  frontmatter: Schema.String,
  body: Schema.String,
});

const PromptsSchema = Schema.Struct({
  skill: PromptSchema,
  implementer: PromptSchema,
  implementStage: PromptSchema,
  reviewStage: PromptSchema,
  riskAssessor: PromptSchema,
  riskStage: PromptSchema,
  reviewers: Schema.Record(Schema.String, PromptSchema),
});

const IssueSchema = Schema.Struct({
  number: Schema.Number,
  title: Schema.String,
  body: Schema.String,
  labels: Schema.Array(Schema.String),
  url: Schema.String,
  updatedAt: Schema.String,
});

const WorktreeSchema = Schema.Struct({
  path: Schema.String,
  branch: Schema.String,
  baseRef: Schema.String,
});

const ImplementSchema = Schema.Struct({
  branch: Schema.String,
  commit: Schema.String,
  summary: Schema.String,
});

const BuildSchema = Schema.Struct({
  command: Schema.String,
  status: Schema.Number,
  output: Schema.String,
  passed: Schema.Boolean,
});

const ReviewSchema = Schema.Struct({
  verdict: Schema.Literals(["approve", "reject"]),
  commit: Schema.String,
  findings: Schema.Array(Schema.Struct({ title: Schema.String, detail: Schema.String })),
  notes: Schema.Array(Schema.Struct({ title: Schema.String, detail: Schema.String })),
});

const RiskSchema = Schema.Struct({
  risk: Schema.Literals(["low", "medium", "high"]),
  small: Schema.Boolean,
  human_required: Schema.Boolean,
  reasons: Schema.Array(Schema.String),
});

const ChangeSchema = Schema.Struct({
  id: Schema.Number,
  url: Schema.String,
  title: Schema.String,
  body: Schema.String,
  headSha: Schema.String,
  sourceBranch: Schema.String,
  targetBranch: Schema.String,
  labels: Schema.Array(Schema.String),
  state: Schema.String,
});

const CiSchema = Schema.Struct({
  state: Schema.Literals(["passing", "failing", "pending", "none"]),
  sha: Schema.String,
  details: Schema.String,
});

const REVIEWERS = [
  "reviewer-correctness",
  "reviewer-security",
  "reviewer-architecture",
  "reviewer-quality",
] as const;

const MAX_IMPLEMENT = 3;
const MAX_REVIEW = 10;

function modelOption(config: FactoryConfig, role: string) {
  const model = agentModel(config, role);
  return model ? { model } : {};
}

function reviewFacts(input: {
  issueTitle: string;
  issueBody: string;
  diff: string;
  commit: string;
  buildOutput: string;
  previousFindings: string;
}): string {
  return [
    `Issue: ${input.issueTitle}`,
    input.issueBody,
    `Head commit: ${input.commit}`,
    "Diff against the base branch:",
    input.diff || "(empty diff)",
    "Build and test output:",
    input.buildOutput,
    input.previousFindings
      ? `Findings of the last rejected review round:\n${input.previousFindings}`
      : "There is no previous rejected review round.",
    "Call t3_submit_output with JSON that matches the required schema. Do not change the repository.",
  ].join("\n\n");
}

workflow(
  "gungnir-factory",
  {
    version: 1,
    payload: Payload,
    concurrency: 2,
    asks: { merge: "Merge this change?" },
    onEnd: (payload: FactoryPayload) =>
      Effect.sync(() => {
        const repoPath = payload.repoPath || process.env.GUNGNIR_REPO_PATH || process.cwd();
        removeWorktree(repoPath, payload.issue);
      }),
  },
  Effect.fn(function* (payload: FactoryPayload) {
    const stored = yield* step(
      "config",
      { returns: ConfigSchema },
      Effect.sync(() => {
        const resolved = resolveConfig(payload);
        return {
          factoryRoot: resolved.factoryRoot,
          repoPath: resolved.repoPath,
          repo: resolved.repo,
          forge: resolved.forge,
          baseBranch: resolved.baseBranch,
          autoMergeLowRisk: resolved.autoMergeLowRisk,
          modelsJson: JSON.stringify(resolved.models),
        };
      }),
    );
    const config: FactoryConfig = {
      factoryRoot: stored.factoryRoot,
      repoPath: stored.repoPath,
      repo: stored.repo,
      forge: stored.forge,
      baseBranch: stored.baseBranch,
      autoMergeLowRisk: stored.autoMergeLowRisk,
      models: JSON.parse(stored.modelsJson) as FactoryConfig["models"],
    };

    const prompts = (yield* step(
      "prompts",
      { returns: PromptsSchema },
      Effect.sync(() => loadFactoryPrompts(config.factoryRoot)),
    )) as FactoryPrompts;

    yield* title(`Gungnir #${payload.issue}`);

    const issue = yield* step(
      "issue",
      { returns: IssueSchema },
      Effect.sync(() => getForge(config.forge, config.repoPath).readIssue(config.repo, payload.issue, config.repoPath)),
    );

    if (!issue.labels.includes("factory")) {
      return yield* stop(`issue #${payload.issue} does not have the factory label`);
    }

    const worktree = yield* step(
      "worktree",
      { returns: WorktreeSchema },
      Effect.sync(() => ensureWorktree(config.repoPath, payload.issue, config.baseBranch)),
    );

    let implementPass = 0;
    let reviewPass = 0;
    let implementerThread: string | undefined;
    let lastBuild = { command: "", status: 1, output: "", passed: false };
    let lastFindings = "";
    let lastCommit = "";
    let approved = false;

    while (implementPass < MAX_IMPLEMENT && !approved) {
      implementPass += 1;
      const implementName = `implement-${implementPass}`;
      const facts = [
        `Issue #${issue.number}: ${issue.title}`,
        issue.body,
        `Work in this worktree only: ${worktree.path}`,
        `Branch: ${worktree.branch}. Base: ${worktree.baseRef}.`,
        lastFindings ? `Fix these findings:\n${lastFindings}` : "This is the first implement pass.",
        lastBuild.passed ? "" : lastBuild.output ? `Last build output:\n${lastBuild.output}` : "",
        "Commit on the issue branch. Do not push to main. Do not merge.",
        "Call t3_submit_output with branch, commit, and summary.",
      ]
        .filter(Boolean)
        .join("\n\n");

      const brief = composeBrief({
        worker: prompts.implementer,
        skill: prompts.skill,
        stage: prompts.implementStage,
        facts,
      });

      const implemented = implementerThread
        ? yield* agent(implementName, {
            thread: implementerThread,
            brief,
            returns: ImplementSchema,
            timeout: "2 hours",
          })
        : yield* agent(implementName, {
            project: worktree.path,
            brief,
            returns: ImplementSchema,
            timeout: "2 hours",
            runtimeMode: "auto-accept-edits",
            title: `implement #${payload.issue}`,
            ...modelOption(config, "implementer"),
          });
      implementerThread = implemented.thread;
      lastCommit = implemented.value.commit;

      lastBuild = yield* step(
        `build-${implementPass}`,
        { returns: BuildSchema },
        Effect.sync(() => runRepoBuild(config.factoryRoot, worktree.path)),
      );

      if (!lastBuild.passed) {
        lastFindings = `Build failed:\n${lastBuild.output}`;
        continue;
      }

      yield* step(
        `push-${implementPass}`,
        { returns: Schema.String },
        Effect.sync(() => {
          pushBranch(worktree.path, worktree.branch);
          return headSha(worktree.path);
        }),
      );

      reviewPass += 1;
      if (reviewPass > MAX_REVIEW) {
        return yield* stop(`review pass limit (${MAX_REVIEW}) reached for issue #${payload.issue}`);
      }

      const snapshot = yield* step(
        `review-input-${reviewPass}`,
        {
          returns: Schema.Struct({
            diff: Schema.String,
            commit: Schema.String,
          }),
        },
        Effect.sync(() => ({
          diff: diffAgainst(worktree.path, worktree.baseRef),
          commit: headSha(worktree.path),
        })),
      );
      lastCommit = snapshot.commit;

      const reviews = yield* within(
        "builders",
        { limit: 2 },
        Effect.all(
          REVIEWERS.map((role) =>
            agent(`review-${role}-${reviewPass}`, {
              project: worktree.path,
              brief: composeBrief({
                worker: prompts.reviewers[role],
                stage: prompts.reviewStage,
                facts: reviewFacts({
                  issueTitle: issue.title,
                  issueBody: issue.body,
                  diff: snapshot.diff,
                  commit: snapshot.commit,
                  buildOutput: lastBuild.output,
                  previousFindings: lastFindings,
                }),
              }),
              returns: ReviewSchema,
              timeout: "1 hour",
              runtimeMode: "auto",
              title: `${role} #${payload.issue} r${reviewPass}`,
              ...modelOption(config, role),
            }),
          ),
          { concurrency: 2 },
        ),
      );

      const rejected = reviews.filter(
        (review: { value: { verdict: string; commit: string } }) =>
          review.value.verdict !== "approve" || review.value.commit !== snapshot.commit,
      );
      if (rejected.length === 0) {
        approved = true;
        break;
      }
      lastFindings = rejected
        .map((review: { value: { commit: string; verdict: string; findings: Array<{ title: string; detail: string }> } }, index: number) => {
          const role = REVIEWERS[index] ?? `reviewer-${index}`;
          const findings = review.value.findings.map((finding) => `- ${finding.title}: ${finding.detail}`).join("\n");
          return `${role} rejected ${review.value.commit}:\n${findings || review.value.verdict}`;
        })
        .join("\n\n");
    }

    if (!approved) {
      return yield* stop(
        `delivery blocked for issue #${payload.issue} after ${implementPass} implement pass(es) and ${reviewPass} review pass(es)`,
      );
    }

    const change = yield* step(
      "open-change",
      { returns: ChangeSchema },
      Effect.sync(() =>
        getForge(config.forge, config.repoPath).createOrUpdateChangeRequest(
          config.repo,
          {
            title: issue.title,
            body: `Fixes #${issue.number}\n\n${issue.body}\n\nImplemented by Gungnir.`,
            sourceBranch: worktree.branch,
            targetBranch: config.baseBranch,
          },
          config.repoPath,
        ),
      ),
    );

    const facts = yield* step(
      "risk-input",
      {
        returns: Schema.Struct({
          files: Schema.Array(Schema.String),
          fileCount: Schema.Number,
          lines: Schema.Number,
        }),
      },
      Effect.sync(() => {
        const files = changedFiles(worktree.path, worktree.baseRef);
        const stats = diffStats(worktree.path, worktree.baseRef);
        return { files, fileCount: stats.files, lines: stats.lines };
      }),
    );

    const risk = yield* agent("risk-assessor", {
      project: worktree.path,
      brief: composeBrief({
        worker: prompts.riskAssessor,
        stage: prompts.riskStage,
        facts: [
          `Issue #${issue.number}: ${issue.title}`,
          issue.body,
          `Head commit: ${lastCommit}`,
          `Changed files:\n${facts.files.join("\n")}`,
          `Diff stats: ${facts.fileCount} files, ${facts.lines} lines`,
          "Call t3_submit_output with risk, small, human_required, and reasons.",
        ].join("\n\n"),
      }),
      returns: RiskSchema,
      timeout: "1 hour",
      runtimeMode: "auto",
      title: `risk #${payload.issue}`,
      ...modelOption(config, "risk-assessor"),
    });

    const ci = yield* step(
      "ci",
      { returns: CiSchema },
      Effect.sync(() => getForge(config.forge, config.repoPath).fetchCiStatus(config.repo, lastCommit, config.repoPath)),
    );

    const protectedHit = touchesProtectedPaths(facts.files);
    const tooBig = facts.lines > 400 || facts.fileCount > 15;
    const lowRisk =
      risk.value.risk === "low" &&
      risk.value.small === true &&
      risk.value.human_required === false &&
      !protectedHit &&
      !tooBig &&
      ci.state === "passing";

    let authorized = false;
    if (lowRisk && config.autoMergeLowRisk) {
      authorized = true;
    } else {
      const answer = yield* ask("merge-approval", {
        title: `Merge ${change.url}? risk=${risk.value.risk} small=${risk.value.small} ci=${ci.state}`,
        choices: ["approve", "reject"],
        kind: "merge",
        data: {
          url: change.url,
          risk: risk.value,
          ci: ci.state,
          protectedHit,
          tooBig,
        },
        timeout: "7 days",
      });
      if (Option.isNone(answer) || answer.value.choice !== "approve") {
        return yield* stop(`merge not approved for ${change.url}`);
      }
      authorized = true;
    }

    if (!authorized) {
      return yield* stop(`merge not authorized for ${change.url}`);
    }

    yield* step(
      "merge",
      { returns: Schema.String },
      Effect.sync(() => {
        getForge(config.forge, config.repoPath).merge(config.repo, change.id, true, config.repoPath);
        return change.url;
      }),
    );
    return { outcome: "merged", url: change.url, risk: risk.value.risk };
  }),
);
