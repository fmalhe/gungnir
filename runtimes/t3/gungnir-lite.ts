/**
 * Gungnir Lite workflow for T3 Code: fast inner-loop implementation followed by
 * a bounded deferred polish & best-practices loop (default: 3 passes).
 *
 * Keeps linting, OpenRewrite, Checkstyle, and architecture rules out of early
 * coding iterations, then converges them in a dedicated later stage using only
 * the tools and instruction files already present in the target repository.
 *
 * Supported modes:
 *   1. Prompt-driven:
 *        t3 workflow start gungnir-lite --input '{"prompt":"Add health endpoint","repoPath":"/path/to/repo"}'
 *   2. Issue-driven (opens/updates PR or MR, no 4-reviewer factory ceremony):
 *        t3 workflow start gungnir-lite --input '{"issue":12,"repoPath":"/path/to/repo"}'
 *   3. Polish-only (runs only the 2-3 pass polish loop on an existing feature branch):
 *        t3 workflow start gungnir-lite --input '{"mode":"polish","repoPath":"/path/to/repo"}'
 */
import {
  agentModel,
  resolveLiteConfig,
  type LiteConfig,
  type LitePayload,
  type RoleModel,
} from "./lib/config.ts";
import { composeBrief, loadLitePrompts, type LitePrompts } from "./lib/prompts.ts";
import {
  changedFiles,
  currentBranch,
  ensureNamedWorktree,
  headSha,
  issueBranch,
  isWorkingTreeClean,
  pushBranch,
  removeWorktreeAtPath,
  resolveBaseRef,
  slugifyTaskKey,
  validateBranchName,
} from "./lib/git.ts";
import { touchesProtectedPaths } from "./lib/build.ts";
import {
  detectRepoCommands,
  runPolishCommand,
  verifyImplementerGit,
  type RepoCommands,
} from "./lib/polish.ts";
import { runDeferredPolishLoop } from "./lib/polish-loop.ts";
import { getForge } from "../../forges/index.ts";

const { workflow, step, agent, stop, title, store } = T3;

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
  mode: Schema.optional(Schema.Literals(["prompt", "issue", "polish"])),
  prompt: Schema.optional(Schema.String),
  issue: Schema.optional(Schema.Number),
  branch: Schema.optional(Schema.String),
  repoPath: Schema.optional(Schema.String),
  factoryRoot: Schema.optional(Schema.String),
  forge: Schema.optional(Schema.Literals(["github", "gitlab"])),
  repo: Schema.optional(Schema.String),
  baseBranch: Schema.optional(Schema.String),
  maxBuildFailures: Schema.optional(Schema.Number),
  maxPolishPasses: Schema.optional(Schema.Number),
  auditConventions: Schema.optional(Schema.Boolean),
  push: Schema.optional(Schema.Boolean),
  openPr: Schema.optional(Schema.Boolean),
  models: Schema.optional(Schema.Record(Schema.String, RoleModelSchema)),
  sandbox: Schema.optional(Schema.String),
  environment: Schema.optional(Schema.String),
  implementerRuntimeMode: Schema.optional(RuntimeModeSchema),
});

const LiteConfigSchema = Schema.Struct({
  mode: Schema.Literals(["prompt", "issue", "polish"]),
  factoryRoot: Schema.String,
  repoPath: Schema.String,
  baseBranch: Schema.String,
  forge: Schema.optional(Schema.Literals(["github", "gitlab"])),
  repo: Schema.optional(Schema.String),
  maxBuildFailures: Schema.Number,
  maxPolishPasses: Schema.Number,
  auditConventions: Schema.Boolean,
  push: Schema.Boolean,
  openPr: Schema.Boolean,
  defaultProvider: Schema.String,
  defaultModel: Schema.String,
  modelsJson: Schema.String,
  sandboxMode: Schema.Literals(["in-sandbox", "sbx-exec", "host"]),
  sandboxName: Schema.String,
  environment: Schema.String,
  implementerRuntimeMode: RuntimeModeSchema,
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

const LitePromptsSchema = Schema.Struct({
  skill: PromptSchema,
  polishSkill: PromptSchema,
  implementer: PromptSchema,
  implementStage: PromptSchema,
  polishStage: PromptSchema,
});

const TargetWorkspaceSchema = Schema.Struct({
  path: Schema.String,
  branch: Schema.String,
  baseRef: Schema.String,
  isWorktree: Schema.Boolean,
});

const TaskContextSchema = Schema.Struct({
  title: Schema.String,
  body: Schema.String,
  issueNumber: Schema.optional(Schema.Number),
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

const CommandsSchema = Schema.Struct({
  stack: Schema.Literals(["maven", "gradle", "rust", "gungnir", "custom"]),
  fastBuild: Schema.String,
  polishFix: Schema.optional(Schema.String),
  polishVerify: Schema.String,
});

const OwnedLiteWorktreeSchema = Schema.Struct({
  repoPath: Schema.String,
  worktreePath: Schema.String,
});

interface AgentThread {
  threadId: string;
  environment?: string;
}

function ownedWorktreeEntry(runId: string) {
  return store.entry(`gungnir-lite/worktree/${runId}`, OwnedLiteWorktreeSchema);
}

function isProtectedBranch(branch: string, baseBranch: string): boolean {
  return branch === "main" || branch === "master" || branch === baseBranch;
}

function roleModelOption(
  config: Pick<LiteConfig, "defaultProvider" | "defaultModel" | "models">,
  role: string,
  fallbackRole?: string,
) {
  const model =
    agentModel(config, role) ??
    (fallbackRole ? agentModel(config, fallbackRole) : undefined);
  return model ? { model } : {};
}

function workspaceOption(target: { path: string; branch: string; isWorktree: boolean }) {
  if (!target.isWorktree) return {};
  return {
    workspace: {
      type: "existing_worktree" as const,
      worktreePath: target.path,
      branch: target.branch,
    },
  };
}

function environmentOption(environment: string) {
  return environment ? { environment } : {};
}

workflow(
  "gungnir-lite",
  {
    version: 1,
    payload: Payload,
    concurrency: 2,
    onEnd: (_payload: LitePayload, end: { id: string }) =>
      Effect.gen(function* () {
        const entry = ownedWorktreeEntry(end.id);
        const owned = yield* entry.get;
        if (Option.isSome(owned)) {
          removeWorktreeAtPath(owned.value.repoPath, owned.value.worktreePath);
          yield* entry.delete;
        }
      }),
  },
  Effect.fn(function* (payload: LitePayload, run: { id: string }) {
    const stored = yield* step(
      "config",
      { returns: LiteConfigSchema },
      Effect.sync(() => {
        const resolved = resolveLiteConfig(payload);
        return {
          mode: resolved.mode,
          factoryRoot: resolved.factoryRoot,
          repoPath: resolved.repoPath,
          baseBranch: resolved.baseBranch,
          ...(resolved.forge ? { forge: resolved.forge } : {}),
          ...(resolved.repo ? { repo: resolved.repo } : {}),
          maxBuildFailures: resolved.maxBuildFailures,
          maxPolishPasses: resolved.maxPolishPasses,
          auditConventions: resolved.auditConventions,
          push: resolved.push,
          openPr: resolved.openPr,
          defaultProvider: resolved.defaultProvider,
          defaultModel: resolved.defaultModel,
          modelsJson: JSON.stringify(resolved.models),
          sandboxMode: resolved.sandboxMode,
          sandboxName: resolved.sandboxName,
          environment: resolved.environment,
          implementerRuntimeMode: resolved.implementerRuntimeMode,
          ...(resolved.buildCommand ? { buildCommand: resolved.buildCommand } : {}),
          ...(resolved.fastBuildCommand ? { fastBuildCommand: resolved.fastBuildCommand } : {}),
          ...(resolved.polishFixCommand ? { polishFixCommand: resolved.polishFixCommand } : {}),
          ...(resolved.polishVerifyCommand
            ? { polishVerifyCommand: resolved.polishVerifyCommand }
            : {}),
        };
      }),
    );

    const modelConfig = {
      defaultProvider: stored.defaultProvider,
      defaultModel: stored.defaultModel,
      models: JSON.parse(stored.modelsJson) as Record<string, RoleModel>,
    };
    const buildExecOptions =
      stored.sandboxMode === "sbx-exec" ? { sandboxName: stored.sandboxName } : undefined;

    const prompts = (yield* step(
      "prompts",
      { returns: LitePromptsSchema },
      Effect.sync(() => loadLitePrompts(stored.factoryRoot)),
    )) as LitePrompts;

    const task = yield* step(
      "task-context",
      { returns: TaskContextSchema },
      Effect.sync(() => {
        if (stored.mode === "issue") {
          if (!stored.forge || !stored.repo || !payload.issue) {
            throw new Error("Issue mode requires forge, repo, and issue number.");
          }
          const issue = getForge(stored.forge, stored.repoPath).readIssue(
            stored.repo,
            payload.issue,
            stored.repoPath,
          );
          const extra = payload.prompt?.trim()
            ? `\n\nAdditional instructions:\n${payload.prompt.trim()}`
            : "";
          return {
            title: issue.title,
            body: `${issue.body}${extra}`.trim(),
            issueNumber: issue.number,
          };
        }
        if (stored.mode === "prompt") {
          const text = (payload.prompt ?? "").trim();
          const firstLine = text.split("\n")[0].slice(0, 72);
          return {
            title: firstLine || "Task",
            body: text,
          };
        }
        return {
          title: payload.branch ? `Polish ${payload.branch}` : "Polish current branch",
          body:
            payload.prompt?.trim() ||
            "Apply the repository's automated refactoring, linting, and documented best practices to the current branch.",
        };
      }),
    );

    yield* title(
      stored.mode === "issue"
        ? `Gungnir Lite #${task.issueNumber}`
        : stored.mode === "polish"
          ? `Gungnir Polish: ${task.title}`
          : `Gungnir Lite: ${task.title}`,
    );

    const target = yield* step(
      "workspace",
      { returns: TargetWorkspaceSchema },
      Effect.gen(function* () {
        const shortRun = run.id.replace(/[^a-zA-Z0-9]/g, "").slice(-6) || "run";
        if (stored.mode === "issue") {
          const branch = issueBranch(task.issueNumber!);
          const wt = ensureNamedWorktree(
            stored.repoPath,
            `lite-issue-${task.issueNumber}-${shortRun}`,
            branch,
            stored.baseBranch,
          );
          yield* ownedWorktreeEntry(run.id).set({
            repoPath: stored.repoPath,
            worktreePath: wt.path,
          });
          return { ...wt, isWorktree: true };
        }
        if (stored.mode === "prompt") {
          const slug = slugifyTaskKey(task.title, "task");
          const branch = payload.branch?.trim()
            ? validateBranchName(payload.branch.trim(), "branch")
            : `task/${slug}-${shortRun}`;
          if (isProtectedBranch(branch, stored.baseBranch)) {
            throw new Error(
              `Refusing to run prompt mode directly on protected branch '${branch}'. Choose a feature branch.`,
            );
          }
          const wt = ensureNamedWorktree(
            stored.repoPath,
            `task-${slug}-${shortRun}`,
            branch,
            stored.baseBranch,
          );
          yield* ownedWorktreeEntry(run.id).set({
            repoPath: stored.repoPath,
            worktreePath: wt.path,
          });
          return { ...wt, isWorktree: true };
        }

        // Polish-only mode: operate on an existing non-protected feature branch.
        const current = currentBranch(stored.repoPath);
        const requestedBranch = payload.branch?.trim()
          ? validateBranchName(payload.branch.trim(), "branch")
          : "";
        if (requestedBranch && requestedBranch !== current) {
          if (isProtectedBranch(requestedBranch, stored.baseBranch)) {
            throw new Error(
              `Refusing to run polish mode directly on protected branch '${requestedBranch}'. Pass a feature branch.`,
            );
          }
          const slug = slugifyTaskKey(requestedBranch, "branch");
          const wt = ensureNamedWorktree(
            stored.repoPath,
            `polish-${slug}-${shortRun}`,
            requestedBranch,
            stored.baseBranch,
            { requireExistingBranch: true },
          );
          yield* ownedWorktreeEntry(run.id).set({
            repoPath: stored.repoPath,
            worktreePath: wt.path,
          });
          return { ...wt, isWorktree: true };
        }

        if (!current) {
          throw new Error(
            `Repository at ${stored.repoPath} is on a detached HEAD. Pass 'branch' or checkout a feature branch before running polish mode.`,
          );
        }
        if (isProtectedBranch(current, stored.baseBranch)) {
          throw new Error(
            `Refusing to run polish mode in-place on protected branch '${current}'. Checkout or pass a feature branch.`,
          );
        }
        if (!isWorkingTreeClean(stored.repoPath)) {
          throw new Error(
            `Working tree at ${stored.repoPath} has uncommitted changes. Commit or stash them before running polish mode.`,
          );
        }
        return {
          path: stored.repoPath,
          branch: current,
          baseRef: resolveBaseRef(stored.repoPath, stored.baseBranch),
          isWorktree: false,
        };
      }),
    );

    const detectedCommands = yield* step(
      "detect-commands",
      { returns: CommandsSchema },
      Effect.sync(() => {
        const detected = detectRepoCommands(
          target.path,
          stored.factoryRoot,
          target.baseRef,
          {},
          {
            buildCommand: stored.buildCommand,
            fastBuildCommand: stored.fastBuildCommand,
            polishFixCommand: stored.polishFixCommand,
            polishVerifyCommand: stored.polishVerifyCommand,
          },
        );
        return {
          stack: detected.stack,
          fastBuild: detected.fastBuild,
          ...(detected.polishFix ? { polishFix: detected.polishFix } : {}),
          polishVerify: detected.polishVerify,
        };
      }),
    );
    const commands: RepoCommands = {
      stack: detectedCommands.stack,
      fastBuild: detectedCommands.fastBuild,
      polishFix: detectedCommands.polishFix ?? null,
      polishVerify: detectedCommands.polishVerify,
    };

    let lastSummary = "";
    let lastCommit = "";
    let implementerThread: AgentThread | undefined;

    // -------------------------------------------------------------------------
    // Phase 1: Fast implement + fast unit-test loop (skipped in polish mode)
    // -------------------------------------------------------------------------
    if (stored.mode !== "polish") {
      let attempt = 0;
      let buildFailCount = 0;
      let fastPassed = false;
      let lastBuildError = "";

      while (buildFailCount < stored.maxBuildFailures && !fastPassed) {
        attempt += 1;
        const feedback = lastBuildError
          ? `Fix this fast build/git check failure:\n${lastBuildError}`
          : "This is the first implement pass.";

        const facts = [
          stored.mode === "issue"
            ? `Issue #${task.issueNumber}: ${task.title}`
            : `Task: ${task.title}`,
          task.body,
          `Work in this worktree only: ${target.path}`,
          `Branch: ${target.branch}. Base: ${target.baseRef}.`,
          `Fast inner-loop test command: ${commands.fastBuild}`,
          "Focus on working behavior and unit tests first. Do NOT spend time running Checkstyle, OpenRewrite, or full verification rules yet — a dedicated polish stage runs immediately after fast tests pass.",
          feedback,
          "Commit cleanly on the working branch. Do not push or open a PR/MR yourself. Call t3_submit_output with branch, commit, and summary.",
        ].join("\n\n");

        const brief = composeBrief({
          worker: prompts.implementer,
          skill: prompts.skill,
          stage: prompts.implementStage,
          facts,
        });

        const implemented = implementerThread
          ? yield* agent(`implement-${attempt}`, {
              thread: implementerThread,
              brief,
              returns: ImplementSchema,
              timeout: "2 hours",
            })
          : yield* agent(`implement-${attempt}`, {
              project: stored.repoPath,
              ...workspaceOption(target),
              brief,
              returns: ImplementSchema,
              timeout: "2 hours",
              runtimeMode: stored.implementerRuntimeMode,
              title: `implement: ${task.title}`,
              ...roleModelOption(modelConfig, "implementer"),
              ...environmentOption(stored.environment),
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
          Effect.sync(() => verifyImplementerGit(target.path, target.branch, target.baseRef)),
        );

        if (!gitCheck.ok) {
          buildFailCount += 1;
          lastBuildError = gitCheck.reason;
          continue;
        }
        lastCommit = gitCheck.commit;

        const fastBuild = yield* step(
          `fast-build-${attempt}`,
          { returns: BuildSchema },
          Effect.sync(() => runPolishCommand(commands.fastBuild, target.path, buildExecOptions)),
        );

        if (!fastBuild.passed) {
          buildFailCount += 1;
          lastBuildError = fastBuild.output;
          continue;
        }

        fastPassed = true;
      }

      if (!fastPassed) {
        return yield* stop(
          `fast implementation failed after ${buildFailCount} build failure(s) on ${target.branch}`,
        );
      }
    } else {
      lastCommit = yield* step(
        "polish-initial-head",
        { returns: Schema.String },
        Effect.sync(() => headSha(target.path)),
      );
    }

    // -------------------------------------------------------------------------
    // Phase 2: Shared deferred polish & best-practices loop (default 3 passes)
    // -------------------------------------------------------------------------
    const polisherModel =
      agentModel(modelConfig, "polisher") ?? agentModel(modelConfig, "implementer");
    const polishResult = yield* runDeferredPolishLoop(
      { step, agent, Effect, Schema },
      {
        stepPrefix: "polish",
        repoPath: stored.repoPath,
        target,
        commands,
        maxPolishPasses: stored.maxPolishPasses,
        auditConventions: stored.auditConventions,
        taskTitle: task.title,
        taskSummary: `${task.title}\n${task.body}`.trim(),
        prompts: {
          implementer: prompts.implementer,
          polishSkill: prompts.polishSkill,
          polishStage: prompts.polishStage,
        },
        runtimeMode: stored.implementerRuntimeMode,
        model: polisherModel,
        environment: stored.environment || undefined,
        buildExecOptions,
      },
    );

    if (!polishResult.passed) {
      return yield* stop(
        `polish did not converge after ${polishResult.passes} pass(es) on ${target.branch}:\n${polishResult.failureReason}`,
      );
    }

    lastCommit = polishResult.commit || lastCommit;
    if (!lastSummary && polishResult.lastSummary) {
      lastSummary = polishResult.lastSummary;
    }

    // -------------------------------------------------------------------------
    // Phase 3: Protected-path check and optional push / PR creation
    // -------------------------------------------------------------------------
    let changeUrl: string | undefined;
    if (stored.push || stored.openPr) {
      const protectedCheck = yield* step(
        "check-protected-paths",
        {
          returns: Schema.Struct({
            blocked: Schema.Boolean,
            files: Schema.Array(Schema.String),
          }),
        },
        Effect.sync(() => {
          const files = changedFiles(target.path, target.baseRef);
          return {
            blocked: touchesProtectedPaths(files, stored.factoryRoot),
            files,
          };
        }),
      );
      if (protectedCheck.blocked) {
        return yield* stop(
          `refusing to push or open a PR from gungnir-lite because protected paths were modified on ${target.branch}. Review locally or use gungnir-factory with human approval.`,
        );
      }
    }

    if (stored.push) {
      lastCommit = yield* step(
        "push",
        { returns: Schema.String },
        Effect.sync(() => {
          pushBranch(target.path, target.branch, stored.baseBranch);
          return headSha(target.path);
        }),
      );
    }

    if (stored.openPr && stored.forge && stored.repo) {
      const change = yield* step(
        "open-change",
        { returns: Schema.Struct({ id: Schema.Number, url: Schema.String }) },
        Effect.sync(() => {
          const prefix = task.issueNumber ? `Fixes #${task.issueNumber}\n\n` : "";
          const body = `${prefix}${lastSummary || task.body}`.trim();
          const created = getForge(stored.forge!, stored.repoPath).createOrUpdateChangeRequest(
            stored.repo!,
            {
              title: task.title,
              body,
              sourceBranch: target.branch,
              targetBranch: stored.baseBranch,
            },
            stored.repoPath,
          );
          return { id: created.id, url: created.url };
        }),
      );
      changeUrl = change.url;
    }

    return {
      outcome: "completed" as const,
      mode: stored.mode,
      stack: commands.stack,
      branch: target.branch,
      commit: lastCommit,
      polishPasses: polishResult.passes,
      autoFixRuns: polishResult.autoFixRuns,
      ...(changeUrl ? { url: changeUrl } : {}),
    };
  }),
);
