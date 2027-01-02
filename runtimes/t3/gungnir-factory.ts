/**
 * Gungnir factory workflow for T3 Code (v0.1: delivery-through-merge pipeline).
 *
 * Copy or point T3CODE_WORKFLOWS at this directory. Helper modules live in ./lib
 * (T3 ignores subfolders when scanning workflows). Prompts are read from
 * workers/<name>/worker.md, stages/<name>.md, and skills/repo-build/SKILL.md —
 * one source of truth.
 *
 * Start:
 *   t3 workflow start gungnir-factory --input '{"issue":12,"repoPath":"/path/to/repo"}' --key issue/12/
 */
import { resolveConfig, agentModel, type FactoryConfig, type FactoryPayload } from "./lib/config.ts";
import { composeBrief, loadFactoryPrompts, type FactoryPrompts } from "./lib/prompts.ts";
import {
  changedFiles,
  createDetachedReviewWorktree,
  diffAgainst,
  diffStats,
  ensureWorktree,
  headSha,
  isWorkingTreeClean,
  pushBranch,
  removeWorktree,
  removeWorktreeAtPath,
} from "./lib/git.ts";
import { runRepoBuild, touchesProtectedPaths } from "./lib/build.ts";
import {
  DEFAULT_MAX_POLISH_PASSES,
  detectRepoCommands,
  runPolishCommand,
  verifyImplementerGit,
  type RepoCommands,
} from "./lib/polish.ts";
import { runDeferredPolishLoop } from "./lib/polish-loop.ts";
import { getForge } from "../../forges/index.ts";

const { workflow, step, agent, ask, stop, title, store } = T3;

const RoleModelSchema = Schema.Struct({
  instanceId: Schema.optional(Schema.String),
  model: Schema.optional(Schema.String),
});

const RuntimeModeSchema = Schema.Literals([
  "full-access",
  "auto",
  "auto-accept-edits",
  "approval-required",
]);

const Payload = Schema.Struct({
  issue: Schema.Number,
  repoPath: Schema.optional(Schema.String),
  factoryRoot: Schema.optional(Schema.String),
  forge: Schema.optional(Schema.Literals(["github", "gitlab"])),
  repo: Schema.optional(Schema.String),
  baseBranch: Schema.optional(Schema.String),
  autoMergeLowRisk: Schema.optional(Schema.Boolean),
  models: Schema.optional(Schema.Record(Schema.String, RoleModelSchema)),
  sandbox: Schema.optional(Schema.String),
  environment: Schema.optional(Schema.String),
  implementerRuntimeMode: Schema.optional(RuntimeModeSchema),
  deferredPolish: Schema.optional(Schema.Boolean),
  maxPolishPasses: Schema.optional(Schema.Number),
  auditConventions: Schema.optional(Schema.Boolean),
});

const ConfigSchema = Schema.Struct({
  factoryRoot: Schema.String,
  repoPath: Schema.String,
  repo: Schema.String,
  forge: Schema.Literals(["github", "gitlab"]),
  baseBranch: Schema.String,
  autoMergeLowRisk: Schema.Boolean,
  defaultProvider: Schema.String,
  defaultModel: Schema.String,
  modelsJson: Schema.String,
  sandboxMode: Schema.optional(Schema.Literals(["in-sandbox", "sbx-exec", "host"])),
  sandboxName: Schema.optional(Schema.String),
  environment: Schema.optional(Schema.String),
  implementerRuntimeMode: Schema.optional(RuntimeModeSchema),
  deferredPolish: Schema.optional(Schema.Boolean),
  maxPolishPasses: Schema.optional(Schema.Number),
  auditConventions: Schema.optional(Schema.Boolean),
  buildCommand: Schema.optional(Schema.String),
  fastBuildCommand: Schema.optional(Schema.String),
  polishFixCommand: Schema.optional(Schema.String),
  polishVerifyCommand: Schema.optional(Schema.String),
});

const PromptSchema = Schema.Struct({
  name: Schema.String,
  path: Schema.String,
  frontmatter: Schema.String,
  body: Schema.String,
});

const PromptsSchema = Schema.Struct({
  skill: PromptSchema,
  polishSkill: Schema.optional(PromptSchema),
  implementer: PromptSchema,
  implementStage: PromptSchema,
  polishStage: Schema.optional(PromptSchema),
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

const CommandsSchema = Schema.Struct({
  stack: Schema.Literals(["maven", "gradle", "rust", "gungnir", "custom"]),
  fastBuild: Schema.String,
  polishFix: Schema.optional(Schema.String),
  polishVerify: Schema.String,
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

const MAX_BUILD_FAILURES = 3;
const MAX_REVIEW = 10;

interface AgentThread {
  threadId: string;
  environment?: string;
}

const OwnedWorktreeSchema = Schema.Struct({
  repoPath: Schema.String,
  issue: Schema.Number,
});

// Persists worktree ownership in T3's durable store keyed by run id so onEnd
// still cleans up after server restarts, and early exits (e.g. missing factory
// label) never delete another run's worktree.
function ownedWorktreeEntry(runId: string) {
  return store.entry(`gungnir/worktree/${runId}`, OwnedWorktreeSchema);
}

function modelOption(config: FactoryConfig, role: string) {
  const model = agentModel(config, role);
  return model ? { model } : {};
}

function environmentOption(config: FactoryConfig) {
  return config.environment ? { environment: config.environment } : {};
}

function reviewFacts(input: {
  issueTitle: string;
  issueBody: string;
  baseRef: string;
  diff: string;
  commit: string;
  buildOutput: string;
  previousFindings: string;
}): string {
  return [
    `Issue: ${input.issueTitle}`,
    input.issueBody,
    `Base ref: ${input.baseRef}`,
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

function isBranchProtectionApprovalError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /review|approv|protected branch|branch protection|code owner/i.test(message);
}

workflow(
  "gungnir-factory",
  {
    version: 1,
    payload: Payload,
    concurrency: 2,
    asks: { merge: "Merge this change?" },
    onEnd: (_payload: FactoryPayload, end: { id: string }) =>
      Effect.gen(function* () {
        const entry = ownedWorktreeEntry(end.id);
        const owned = yield* entry.get;
        if (Option.isSome(owned)) {
          removeWorktree(owned.value.repoPath, owned.value.issue);
          yield* entry.delete;
        }
      }),
  },
  Effect.fn(function* (payload: FactoryPayload, run: { id: string }) {
    if (!Number.isInteger(payload.issue) || payload.issue <= 0) {
      return yield* stop(`issue must be a positive integer, got: ${payload.issue}`);
    }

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
          defaultProvider: resolved.defaultProvider,
          defaultModel: resolved.defaultModel,
          modelsJson: JSON.stringify(resolved.models),
          sandboxMode: resolved.sandboxMode,
          sandboxName: resolved.sandboxName,
          environment: resolved.environment,
          implementerRuntimeMode: resolved.implementerRuntimeMode,
          deferredPolish: resolved.deferredPolish,
          maxPolishPasses: resolved.maxPolishPasses,
          auditConventions: resolved.auditConventions,
          ...(resolved.buildCommand ? { buildCommand: resolved.buildCommand } : {}),
          ...(resolved.fastBuildCommand ? { fastBuildCommand: resolved.fastBuildCommand } : {}),
          ...(resolved.polishFixCommand ? { polishFixCommand: resolved.polishFixCommand } : {}),
          ...(resolved.polishVerifyCommand
            ? { polishVerifyCommand: resolved.polishVerifyCommand }
            : {}),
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
      defaultProvider: stored.defaultProvider,
      defaultModel: stored.defaultModel,
      models: JSON.parse(stored.modelsJson) as FactoryConfig["models"],
      sandboxMode: stored.sandboxMode ?? "host",
      sandboxName: stored.sandboxName ?? "",
      environment: stored.environment ?? "",
      implementerRuntimeMode: stored.implementerRuntimeMode ?? "auto-accept-edits",
      deferredPolish: stored.deferredPolish ?? false,
      maxPolishPasses: stored.maxPolishPasses ?? DEFAULT_MAX_POLISH_PASSES,
      auditConventions: stored.auditConventions ?? true,
      buildCommand: stored.buildCommand,
      fastBuildCommand: stored.fastBuildCommand,
      polishFixCommand: stored.polishFixCommand,
      polishVerifyCommand: stored.polishVerifyCommand,
    };

    const prompts = (yield* step(
      "prompts",
      { returns: PromptsSchema },
      Effect.sync(() => loadFactoryPrompts(config.factoryRoot, config.deferredPolish)),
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
      Effect.gen(function* () {
        const wt = ensureWorktree(config.repoPath, payload.issue, config.baseBranch);
        yield* ownedWorktreeEntry(run.id).set({
          repoPath: config.repoPath,
          issue: payload.issue,
        });
        return wt;
      }),
    );

    const buildExecOptions =
      config.sandboxMode === "sbx-exec" ? { sandboxName: config.sandboxName } : undefined;

    let polishCommands: RepoCommands | undefined;
    if (config.deferredPolish) {
      const detected = yield* step(
        "polish-commands",
        { returns: CommandsSchema },
        Effect.sync(() => {
          const cmds = detectRepoCommands(
            worktree.path,
            config.factoryRoot,
            worktree.baseRef,
            {},
            {
              buildCommand: config.buildCommand,
              fastBuildCommand: config.fastBuildCommand,
              polishFixCommand: config.polishFixCommand,
              polishVerifyCommand: config.polishVerifyCommand,
            },
          );
          return {
            stack: cmds.stack,
            fastBuild: cmds.fastBuild,
            ...(cmds.polishFix ? { polishFix: cmds.polishFix } : {}),
            polishVerify: cmds.polishVerify,
          };
        }),
      );
      polishCommands = {
        stack: detected.stack,
        fastBuild: detected.fastBuild,
        polishFix: detected.polishFix ?? null,
        polishVerify: detected.polishVerify,
      };
    }

    let attempt = 0;
    let buildFailCount = 0;
    let reviewPass = 0;
    let conventionsAudited = false;
    let lastErrorFromPolish = false;
    let implementerThread: AgentThread | undefined;
    let lastBuild = { command: "", status: 1, output: "", passed: false };
    let lastBuildError = "";
    let lastReviewFindings = "";
    let lastSummary = "";
    let lastCommit = "";
    let lastDiff = "";
    let approvedVerdicts: Array<{ role: string; verdict: string; commit: string }> = [];
    let approved = false;

    while (buildFailCount < MAX_BUILD_FAILURES && reviewPass < MAX_REVIEW && !approved) {
      attempt += 1;
      const implementName = `implement-${attempt}`;
      const feedback = lastBuildError
        ? `Fix this build/git check failure:\n${lastBuildError}`
        : lastReviewFindings
          ? `Fix these review findings:\n${lastReviewFindings}`
          : "This is the first implement pass.";

      const facts = [
        `Issue #${issue.number}: ${issue.title}`,
        issue.body,
        `Work in this worktree only: ${worktree.path}`,
        `Branch: ${worktree.branch}. Base: ${worktree.baseRef}.`,
        ...(polishCommands && !lastErrorFromPolish
          ? [
              `Deferred polish mode is enabled. During this step, focus on behavior and fast unit tests (${polishCommands.fastBuild}) — do not spend time running Checkstyle, OpenRewrite, or full verification rules yet.`,
            ]
          : []),
        feedback,
        "Commit cleanly on the issue branch. Do not push or open/update a PR/MR yourself; return your change summary in t3_submit_output and the runtime will push and open/update the change request. Do not push to main. Do not merge.",
        "Call t3_submit_output with branch, commit, and summary.",
      ].join("\n\n");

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
            project: config.repoPath,
            workspace: {
              type: "existing_worktree",
              worktreePath: worktree.path,
              branch: worktree.branch,
            },
            brief,
            returns: ImplementSchema,
            timeout: "2 hours",
            runtimeMode: config.implementerRuntimeMode,
            title: `implement #${payload.issue}`,
            ...modelOption(config, "implementer"),
            ...environmentOption(config),
          });
      implementerThread = implemented.thread;
      lastSummary = implemented.value.summary;

      const gitCheck = yield* step(
        `verify-git-${attempt}`,
        {
          returns: Schema.Struct({
            ok: Schema.Boolean,
            reason: Schema.String,
            commit: Schema.String,
          }),
        },
        Effect.sync(() => verifyImplementerGit(worktree.path, worktree.branch, worktree.baseRef)),
      );

      if (!gitCheck.ok) {
        buildFailCount += 1;
        lastBuildError = gitCheck.reason;
        lastErrorFromPolish = false;
        continue;
      }

      lastBuild = yield* step(
        `build-${attempt}`,
        { returns: BuildSchema },
        Effect.sync(() =>
          polishCommands
            ? runPolishCommand(polishCommands.fastBuild, worktree.path, buildExecOptions)
            : runRepoBuild(
                config.factoryRoot,
                worktree.path,
                worktree.baseRef,
                buildExecOptions,
              ),
        ),
      );

      if (!lastBuild.passed) {
        buildFailCount += 1;
        lastBuildError = lastBuild.output;
        lastErrorFromPolish = false;
        continue;
      }

      if (polishCommands) {
        const polisherModel =
          agentModel(config, "polisher") ?? agentModel(config, "implementer");
        const polishResult = yield* runDeferredPolishLoop(
          { step, agent, Effect, Schema },
          {
            stepPrefix: `polish-${attempt}`,
            repoPath: config.repoPath,
            target: { ...worktree, isWorktree: true },
            commands: polishCommands,
            maxPolishPasses: config.maxPolishPasses,
            auditConventions: config.auditConventions,
            initialConventionsAudited: conventionsAudited,
            taskTitle: `#${issue.number} ${issue.title}`,
            taskSummary: `Issue #${issue.number}: ${issue.title}\n${issue.body}`,
            prompts: {
              implementer: prompts.implementer,
              polishSkill: prompts.polishSkill ?? prompts.skill,
              polishStage: prompts.polishStage ?? prompts.implementStage,
            },
            runtimeMode: config.implementerRuntimeMode,
            model: polisherModel,
            environment: config.environment || undefined,
            buildExecOptions,
          },
        );
        conventionsAudited = polishResult.conventionsAudited;
        lastBuild = polishResult.lastBuild;

        if (!polishResult.passed) {
          buildFailCount += 1;
          lastBuildError = `Deferred polish did not converge after ${polishResult.passes} pass(es):\n${polishResult.failureReason}`;
          lastErrorFromPolish = true;
          continue;
        }
      }

      // Build (and optional deferred polish) passed: clear build error so it never leaks into reviewer prompts.
      lastBuildError = "";
      lastErrorFromPolish = false;

      const pushedSha = yield* step(
        `push-${attempt}`,
        { returns: Schema.String },
        Effect.sync(() => {
          pushBranch(worktree.path, worktree.branch, config.baseBranch);
          return headSha(worktree.path);
        }),
      );

      reviewPass += 1;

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
          commit: pushedSha,
        })),
      );
      lastCommit = snapshot.commit;
      lastDiff = snapshot.diff;

      // Run each reviewer against its own detached-HEAD worktree and verify zero mutations.
      const pairedReviews: Array<{
        role: (typeof REVIEWERS)[number];
        value: {
          verdict: "approve" | "reject";
          commit: string;
          findings: Array<{ title: string; detail: string }>;
          notes: Array<{ title: string; detail: string }>;
        };
      }> = [];

      for (const role of REVIEWERS) {
        const reviewWorktree = yield* step(
          `review-worktree-${role}-${reviewPass}`,
          { returns: Schema.String },
          Effect.sync(() =>
            createDetachedReviewWorktree(
              config.repoPath,
              payload.issue,
              snapshot.commit,
              `${role}-r${reviewPass}`,
            ),
          ),
        );

        const review = yield* agent(`review-${role}-${reviewPass}`, {
          project: config.repoPath,
          workspace: {
            type: "existing_worktree",
            worktreePath: reviewWorktree,
          },
          brief: composeBrief({
            worker: prompts.reviewers[role],
            stage: prompts.reviewStage,
            facts: reviewFacts({
              issueTitle: issue.title,
              issueBody: issue.body,
              baseRef: worktree.baseRef,
              diff: snapshot.diff,
              commit: snapshot.commit,
              buildOutput: lastBuild.output,
              previousFindings: lastReviewFindings,
            }),
          }),
          returns: ReviewSchema,
          timeout: "1 hour",
          runtimeMode: "auto",
          title: `${role} #${payload.issue} r${reviewPass}`,
          ...modelOption(config, role),
          ...environmentOption(config),
        });

        const mutationCheck = yield* step(
          `review-clean-${role}-${reviewPass}`,
          { returns: Schema.Struct({ clean: Schema.Boolean, head: Schema.String }) },
          Effect.sync(() => {
            const clean = isWorkingTreeClean(reviewWorktree);
            const head = headSha(reviewWorktree);
            removeWorktreeAtPath(config.repoPath, reviewWorktree);
            return { clean, head };
          }),
        );

        if (!mutationCheck.clean || mutationCheck.head !== snapshot.commit) {
          return yield* stop(
            `read-only reviewer ${role} mutated its detached review worktree (clean=${mutationCheck.clean}, head=${mutationCheck.head})`,
          );
        }

        pairedReviews.push({ role, value: review.value });
      }

      const rejected = pairedReviews.filter(
        ({ value }) =>
          value.verdict !== "approve" ||
          value.commit !== snapshot.commit ||
          value.findings.length > 0,
      );

      if (rejected.length === 0) {
        approvedVerdicts = pairedReviews.map(({ role, value }) => ({
          role,
          verdict: value.verdict,
          commit: value.commit,
        }));
        approved = true;
        break;
      }

      lastReviewFindings = rejected
        .map(({ role, value }) => {
          const findings = value.findings.map((finding) => `- ${finding.title}: ${finding.detail}`).join("\n");
          const mismatch =
            value.commit !== snapshot.commit
              ? `Reviewed commit ${value.commit} does not match head commit ${snapshot.commit}.`
              : "";
          const detail = [mismatch, findings || value.verdict].filter(Boolean).join("\n");
          return `${role} rejected ${value.commit}:\n${detail}`;
        })
        .join("\n\n");
    }

    if (!approved) {
      return yield* stop(
        `delivery blocked for issue #${payload.issue} after ${buildFailCount} build failure(s) and ${reviewPass} review pass(es)`,
      );
    }

    const changeBody = `Fixes #${issue.number}\n\n${lastSummary || issue.body}`;
    const change = yield* step(
      "open-change",
      { returns: ChangeSchema },
      Effect.sync(() =>
        getForge(config.forge, config.repoPath).createOrUpdateChangeRequest(
          config.repo,
          {
            title: issue.title,
            body: changeBody,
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
          hasBinary: Schema.Boolean,
          issueEdited: Schema.Boolean,
        }),
      },
      Effect.sync(() => {
        const files = changedFiles(worktree.path, worktree.baseRef);
        const stats = diffStats(worktree.path, worktree.baseRef);
        const latestIssue = getForge(config.forge, config.repoPath).readIssue(
          config.repo,
          issue.number,
          config.repoPath,
        );
        return {
          files,
          fileCount: stats.files,
          lines: stats.lines,
          hasBinary: stats.hasBinary,
          issueEdited: latestIssue.updatedAt !== issue.updatedAt,
        };
      }),
    );

    const riskWorktree = yield* step(
      "risk-worktree",
      { returns: Schema.String },
      Effect.sync(() =>
        createDetachedReviewWorktree(config.repoPath, payload.issue, lastCommit, "risk"),
      ),
    );

    const risk = yield* agent("risk-assessor", {
      project: config.repoPath,
      workspace: {
        type: "existing_worktree",
        worktreePath: riskWorktree,
      },
      brief: composeBrief({
        worker: prompts.riskAssessor,
        stage: prompts.riskStage,
        facts: [
          `Issue #${issue.number}: ${issue.title}`,
          issue.body,
          `Issue edited after work started: ${facts.issueEdited}`,
          `Base ref: ${worktree.baseRef}`,
          `Head commit: ${lastCommit}`,
          `Changed files:\n${facts.files.join("\n")}`,
          `Diff stats: ${facts.fileCount} files, ${facts.lines} lines, binary=${facts.hasBinary}`,
          `Review verdicts:\n${approvedVerdicts.map((r) => `- ${r.role}: ${r.verdict} (${r.commit})`).join("\n")}`,
          `Diff against the base branch:\n${lastDiff || "(empty diff)"}`,
          "Call t3_submit_output with risk, small, human_required, and reasons. Do not change the repository.",
        ].join("\n\n"),
      }),
      returns: RiskSchema,
      timeout: "1 hour",
      runtimeMode: "auto",
      title: `risk #${payload.issue}`,
      ...modelOption(config, "risk-assessor"),
      ...environmentOption(config),
    });

    const riskClean = yield* step(
      "risk-clean",
      { returns: Schema.Struct({ clean: Schema.Boolean, head: Schema.String }) },
      Effect.sync(() => {
        const clean = isWorkingTreeClean(riskWorktree);
        const head = headSha(riskWorktree);
        removeWorktreeAtPath(config.repoPath, riskWorktree);
        return { clean, head };
      }),
    );

    if (!riskClean.clean || riskClean.head !== lastCommit) {
      return yield* stop(
        `read-only risk-assessor mutated its detached worktree (clean=${riskClean.clean}, head=${riskClean.head})`,
      );
    }

    const ci = yield* step(
      "ci",
      { returns: CiSchema },
      Effect.sync(() => getForge(config.forge, config.repoPath).fetchCiStatus(config.repo, lastCommit, config.repoPath)),
    );

    const protectedHit = touchesProtectedPaths(facts.files, config.factoryRoot);
    const tooBig = facts.lines > 400 || facts.fileCount > 15 || facts.hasBinary;
    const lowRisk =
      risk.value.risk === "low" &&
      risk.value.small === true &&
      risk.value.human_required === false &&
      !protectedHit &&
      !tooBig &&
      !facts.issueEdited &&
      ci.state === "passing";

    yield* step(
      "post-summary",
      { returns: Schema.String },
      Effect.sync(() => {
        const summaryComment = [
          `### Gungnir verification summary (commit \`${lastCommit}\`)`,
          "",
          "**Review verdicts:**",
          ...approvedVerdicts.map((r) => `- \`${r.role}\`: **${r.verdict}**`),
          "",
          `**Risk:** \`${risk.value.risk}\` (small=${risk.value.small}, human_required=${risk.value.human_required})`,
          `**Checks:** CI=${ci.state}, protected_paths=${protectedHit}, too_big=${tooBig}, binary=${facts.hasBinary}, issue_edited=${facts.issueEdited}`,
          risk.value.reasons.length ? `**Reasons:** ${risk.value.reasons.join("; ")}` : undefined,
        ]
          .filter((line): line is string => line !== undefined)
          .join("\n");
        getForge(config.forge, config.repoPath).postComment(
          config.repo,
          change.id,
          summaryComment,
          config.repoPath,
        );
        return "posted";
      }),
    );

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
          hasBinary: facts.hasBinary,
          issueEdited: facts.issueEdited,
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

    // Re-verify head SHA, issue edits, CI status, and protected-path approval label right before merge
    // to close any TOCTOU window during human approval.
    const preMerge = yield* step(
      "pre-merge-check",
      {
        returns: Schema.Struct({
          ok: Schema.Boolean,
          reason: Schema.String,
        }),
      },
      Effect.sync(() => {
        const forge = getForge(config.forge, config.repoPath);
        const latestChange = forge.readChangeRequest(config.repo, change.id, config.repoPath);
        if (latestChange.headSha !== lastCommit) {
          return {
            ok: false,
            reason: `Head commit changed from ${lastCommit} to ${latestChange.headSha} during approval window.`,
          };
        }
        const latestIssue = forge.readIssue(config.repo, issue.number, config.repoPath);
        if (latestIssue.updatedAt !== issue.updatedAt) {
          return {
            ok: false,
            reason: `Issue #${issue.number} was edited after work started (${issue.updatedAt} -> ${latestIssue.updatedAt}).`,
          };
        }
        const latestCi = forge.fetchCiStatus(config.repo, lastCommit, config.repoPath);
        if (latestCi.state !== "passing") {
          return {
            ok: false,
            reason: `CI on ${lastCommit} is ${latestCi.state}, not passing.`,
          };
        }
        if (protectedHit && !forge.hasApprovalLabel(config.repo, change.id, config.repoPath)) {
          return {
            ok: false,
            reason: `Protected paths changed but factory-change-approved label is missing on ${change.url}.`,
          };
        }
        return { ok: true, reason: "" };
      }),
    );

    if (!preMerge.ok) {
      return yield* stop(`pre-merge verification failed for ${change.url}: ${preMerge.reason}`);
    }

    const mergeResult = yield* step(
      "merge",
      { returns: Schema.Literals(["merged", "awaiting-forge-approval"]) },
      Effect.sync(() => {
        try {
          getForge(config.forge, config.repoPath).merge(
            config.repo,
            change.id,
            { authorized: true, expectedHeadSha: lastCommit },
            config.repoPath,
          );
          return "merged" as const;
        } catch (error) {
          if (isBranchProtectionApprovalError(error)) {
            return "awaiting-forge-approval" as const;
          }
          throw error;
        }
      }),
    );

    return { outcome: mergeResult, url: change.url, risk: risk.value.risk };
  }),
);
