import type { BuildResult, RepoBuildOptions } from "./build.ts";
import { changedFiles, headSha } from "./git.ts";
import {
  buildPolishBriefFacts,
  discoverRepoGuidanceFiles,
  runAutoFixStep,
  runPolishCommand,
  shouldRunPolishAgent,
  verifyPostPolishGit,
  type AutoFixStepResult,
  type PostPolishGitResult,
  type RepoCommands,
} from "./polish.ts";
import { composeBrief, type LoadedPrompt } from "./prompts.ts";
import type { ImplementerRuntimeMode } from "./sandbox.ts";

export interface PolishAgentThread {
  threadId: string;
  environment?: string;
}

export interface PolishTarget {
  path: string;
  branch: string;
  baseRef: string;
  isWorktree: boolean;
}

export interface PolishInspectResult {
  instructionFiles: string[];
  ruleConfigFiles: string[];
  files: string[];
  head: string;
}

export interface PolishLoopRuntime {
  // Typed loosely so both T3 ambient globals and lightweight unit-test stubs plug in directly.
  step: (name: string, options: { returns: unknown }, body: unknown) => Iterable<unknown>;
  agent: (name: string, options: Record<string, unknown>) => Iterable<unknown>;
  Effect: {
    sync: <T>(fn: () => T) => unknown;
  };
  Schema: {
    String: unknown;
    Number: unknown;
    Boolean: unknown;
    Struct: (fields: Record<string, unknown>) => unknown;
    Array: (item: unknown) => unknown;
  };
}

export interface PolishLoopOps {
  runAutoFix?: (
    polishFix: string | null,
    worktreePath: string,
    commitMessage: string,
    options?: RepoBuildOptions,
  ) => AutoFixStepResult;
  runVerify?: (
    script: string,
    worktreePath: string,
    options?: RepoBuildOptions,
  ) => BuildResult;
  inspectTarget?: (worktreePath: string, baseRef: string) => PolishInspectResult;
  verifyPostGit?: (
    worktreePath: string,
    expectedBranch: string,
    prePassCommit: string,
  ) => PostPolishGitResult;
}

export interface PolishLoopOptions {
  stepPrefix: string;
  repoPath: string;
  target: PolishTarget;
  commands: RepoCommands;
  maxPolishPasses: number;
  auditConventions: boolean;
  initialConventionsAudited?: boolean;
  taskTitle: string;
  taskSummary: string;
  prompts: {
    implementer: LoadedPrompt;
    polishSkill: LoadedPrompt;
    polishStage: LoadedPrompt;
  };
  runtimeMode: ImplementerRuntimeMode;
  model?: { instanceId: string; model: string };
  environment?: string;
  buildExecOptions?: RepoBuildOptions;
  ops?: PolishLoopOps;
}

export interface PolishLoopResult {
  passed: boolean;
  passes: number;
  autoFixRuns: number;
  commit: string;
  conventionsAudited: boolean;
  lastBuild: BuildResult;
  lastSummary: string;
  failureReason: string;
}

function defaultInspectTarget(worktreePath: string, baseRef: string): PolishInspectResult {
  const guidance = discoverRepoGuidanceFiles(worktreePath, baseRef);
  return {
    instructionFiles: guidance.instructionFiles,
    ruleConfigFiles: guidance.ruleConfigFiles,
    files: changedFiles(worktreePath, baseRef),
    head: headSha(worktreePath),
  };
}

function workspaceOption(target: PolishTarget): Record<string, unknown> {
  if (!target.isWorktree) return {};
  return {
    workspace: {
      type: "existing_worktree",
      worktreePath: target.path,
      branch: target.branch,
    },
  };
}

/**
 * Shared bounded deferred-polish state machine used by both `gungnir-lite` and
 * opt-in `gungnir-factory`.
 *
 * Each pass:
 *   1. Runs deterministic repo-native auto-fix (e.g. `rewrite:run`) and commits
 *      tracked changes cleanly.
 *   2. Runs full verification (e.g. `./mvnw verify`) unless auto-fix failed.
 *   3. Short-circuits immediately when verification passes and no conventions
 *      audit is needed.
 *   4. Otherwise invokes a dedicated polish agent thread, verifies branch/clean
 *      working tree/zero config tampering, and loops up to `maxPolishPasses`.
 *   5. Never runs final auto-fix/verify if a pass broke git state or tampered
 *      with rule/instruction configs.
 */
export function* runDeferredPolishLoop(
  runtime: PolishLoopRuntime,
  options: PolishLoopOptions,
): Generator<unknown, PolishLoopResult, unknown> {
  const { step, agent, Effect, Schema } = runtime;
  const doAutoFix = options.ops?.runAutoFix ?? runAutoFixStep;
  const doVerify = options.ops?.runVerify ?? runPolishCommand;
  const doInspect = options.ops?.inspectTarget ?? defaultInspectTarget;
  const doPostGit = options.ops?.verifyPostGit ?? verifyPostPolishGit;

  const AutoFixSchema = Schema.Struct({
    ran: Schema.Boolean,
    command: Schema.String,
    passed: Schema.Boolean,
    changed: Schema.Boolean,
    commit: Schema.String,
    output: Schema.String,
  });

  const BuildSchema = Schema.Struct({
    command: Schema.String,
    status: Schema.Number,
    output: Schema.String,
    passed: Schema.Boolean,
  });

  const InspectSchema = Schema.Struct({
    instructionFiles: Schema.Array(Schema.String),
    ruleConfigFiles: Schema.Array(Schema.String),
    files: Schema.Array(Schema.String),
    head: Schema.String,
  });

  const PolishAgentSchema = Schema.Struct({
    branch: Schema.String,
    commit: Schema.String,
    changed: Schema.Boolean,
    summary: Schema.String,
  });

  const PostGitSchema = Schema.Struct({
    ok: Schema.Boolean,
    reason: Schema.String,
    commit: Schema.String,
    headChanged: Schema.Boolean,
    tamperedFiles: Schema.Array(Schema.String),
  });

  let passes = 0;
  let autoFixRuns = 0;
  let passed = false;
  let gitStateOk = true;
  let conventionsAudited = options.initialConventionsAudited ?? false;
  let lastCommit = "";
  let lastSummary = "";
  let failureReason = "";
  let lastBuild: BuildResult = { command: "", status: 1, output: "", passed: false };
  let polishThread: PolishAgentThread | undefined;

  for (let pass = 1; pass <= options.maxPolishPasses; pass += 1) {
    passes = pass;

    const autoFix = (yield* step(
      `${options.stepPrefix}-autofix-${pass}`,
      { returns: AutoFixSchema },
      Effect.sync(() =>
        doAutoFix(
          options.commands.polishFix,
          options.target.path,
          `style: apply automated polish (pass ${pass})`,
          options.buildExecOptions,
        ),
      ),
    )) as AutoFixStepResult;
    if (autoFix.ran) autoFixRuns += 1;
    lastCommit = autoFix.commit;

    const verify = autoFix.passed
      ? ((yield* step(
          `${options.stepPrefix}-verify-${pass}`,
          { returns: BuildSchema },
          Effect.sync(() =>
            doVerify(options.commands.polishVerify, options.target.path, options.buildExecOptions),
          ),
        )) as BuildResult)
      : null;

    if (verify) {
      lastBuild = verify;
      failureReason = verify.passed ? "" : verify.output;
    } else {
      lastBuild = {
        command: autoFix.command,
        status: 1,
        output: autoFix.output,
        passed: false,
      };
      failureReason = autoFix.output;
    }

    const inspection = (yield* step(
      `${options.stepPrefix}-inspect-${pass}`,
      { returns: InspectSchema },
      Effect.sync(() => doInspect(options.target.path, options.target.baseRef)),
    )) as PolishInspectResult;
    lastCommit = inspection.head;

    const verifyPassed = verify !== null && verify.passed;
    const needsAgent = shouldRunPolishAgent({
      verifyPassed,
      auditConventions: options.auditConventions,
      conventionsAudited,
      instructionFiles: inspection.instructionFiles,
      changedFilesCount: inspection.files.length,
    });

    if (!needsAgent) {
      passed = true;
      break;
    }

    const isConventionsAudit = verifyPassed;
    const facts = buildPolishBriefFacts({
      taskSummary: options.taskSummary,
      worktreePath: options.target.path,
      branch: options.target.branch,
      baseRef: options.target.baseRef,
      pass,
      maxPasses: options.maxPolishPasses,
      guidance: {
        instructionFiles: [...inspection.instructionFiles],
        ruleConfigFiles: [...inspection.ruleConfigFiles],
      },
      changedFiles: inspection.files,
      autoFixCommand: options.commands.polishFix,
      autoFixPassed: autoFix.passed,
      autoFixChanged: autoFix.changed,
      autoFixOutput: autoFix.output,
      verifyResult: verify,
      conventionsAudit: isConventionsAudit,
    });

    const brief = composeBrief({
      worker: options.prompts.implementer,
      skill: options.prompts.polishSkill,
      stage: options.prompts.polishStage,
      facts,
    });

    const polished = (polishThread
      ? yield* agent(`${options.stepPrefix}-agent-${pass}`, {
          thread: polishThread,
          brief,
          returns: PolishAgentSchema,
          timeout: "1 hour",
        })
      : yield* agent(`${options.stepPrefix}-agent-${pass}`, {
          project: options.repoPath,
          ...workspaceOption(options.target),
          brief,
          returns: PolishAgentSchema,
          timeout: "1 hour",
          runtimeMode: options.runtimeMode,
          title: `polish: ${options.taskTitle}`,
          ...(options.model ? { model: options.model } : {}),
          ...(options.environment ? { environment: options.environment } : {}),
        })) as {
      thread: PolishAgentThread;
      value: { branch: string; commit: string; changed: boolean; summary: string };
    };
    polishThread = polished.thread;
    if (isConventionsAudit) {
      conventionsAudited = true;
    }
    if (polished.value.summary) {
      lastSummary = polished.value.summary;
    }

    const postGit = (yield* step(
      `${options.stepPrefix}-git-${pass}`,
      { returns: PostGitSchema },
      Effect.sync(() =>
        doPostGit(options.target.path, options.target.branch, inspection.head),
      ),
    )) as PostPolishGitResult;

    if (!postGit.ok) {
      gitStateOk = false;
      passed = false;
      failureReason = postGit.reason;
      break;
    }
    lastCommit = postGit.commit;

    // If full verification already passed and the conventions audit made zero edits, we are done.
    if (isConventionsAudit && !polished.value.changed && !postGit.headChanged) {
      passed = true;
      break;
    }
  }

  // Final deterministic verification only if git state is healthy and the last pass edited code.
  if (!passed && gitStateOk) {
    const finalAutoFix = (yield* step(
      `${options.stepPrefix}-autofix-final`,
      { returns: AutoFixSchema },
      Effect.sync(() =>
        doAutoFix(
          options.commands.polishFix,
          options.target.path,
          "style: apply final automated polish",
          options.buildExecOptions,
        ),
      ),
    )) as AutoFixStepResult;
    if (finalAutoFix.ran) autoFixRuns += 1;
    lastCommit = finalAutoFix.commit;

    if (finalAutoFix.passed) {
      const finalVerify = (yield* step(
        `${options.stepPrefix}-verify-final`,
        { returns: BuildSchema },
        Effect.sync(() =>
          doVerify(options.commands.polishVerify, options.target.path, options.buildExecOptions),
        ),
      )) as BuildResult;
      lastBuild = finalVerify;
      passed = finalVerify.passed;
      failureReason = finalVerify.passed ? "" : finalVerify.output;
    } else {
      lastBuild = {
        command: finalAutoFix.command,
        status: 1,
        output: finalAutoFix.output,
        passed: false,
      };
      passed = false;
      failureReason = finalAutoFix.output;
    }
  }

  return {
    passed,
    passes,
    autoFixRuns,
    commit: lastCommit,
    conventionsAudited,
    lastBuild,
    lastSummary,
    failureReason,
  };
}
