import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { detectForge, detectRepo } from "../../../forges/index.ts";
import type { ForgeKind } from "../../../forges/types.ts";
import {
  DEFAULT_MAX_POLISH_PASSES,
  resolveMaxPolishPasses,
} from "./polish.ts";
import {
  parseRuntimeMode,
  resolveSandboxExecution,
  type ImplementerRuntimeMode,
  type SandboxMode,
} from "./sandbox.ts";

const DEFAULT_FACTORY_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");

export type LiteMode = "prompt" | "issue" | "polish";

export interface RoleModel {
  instanceId?: string;
  model?: string;
}

export interface FrozenBuildEnv {
  buildCommand?: string;
  fastBuildCommand?: string;
  polishFixCommand?: string;
  polishVerifyCommand?: string;
}

export interface FactoryConfig {
  factoryRoot: string;
  repoPath: string;
  repo: string;
  forge: ForgeKind;
  baseBranch: string;
  autoMergeLowRisk: boolean;
  defaultProvider: string;
  defaultModel: string;
  models: Record<string, RoleModel>;
  sandboxMode: SandboxMode;
  sandboxName: string;
  environment: string;
  implementerRuntimeMode: ImplementerRuntimeMode;
  deferredPolish: boolean;
  maxPolishPasses: number;
  auditConventions: boolean;
  buildCommand?: string;
  fastBuildCommand?: string;
  polishFixCommand?: string;
  polishVerifyCommand?: string;
}

export interface FactoryPayload {
  issue: number;
  repoPath?: string;
  factoryRoot?: string;
  forge?: ForgeKind;
  repo?: string;
  baseBranch?: string;
  autoMergeLowRisk?: boolean;
  models?: Record<string, RoleModel>;
  sandbox?: string;
  environment?: string;
  implementerRuntimeMode?: ImplementerRuntimeMode;
  deferredPolish?: boolean;
  maxPolishPasses?: number;
  auditConventions?: boolean;
}

export interface LitePayload {
  mode?: LiteMode;
  prompt?: string;
  issue?: number;
  branch?: string;
  repoPath?: string;
  factoryRoot?: string;
  forge?: ForgeKind;
  repo?: string;
  baseBranch?: string;
  maxBuildFailures?: number;
  maxPolishPasses?: number;
  auditConventions?: boolean;
  push?: boolean;
  openPr?: boolean;
  models?: Record<string, RoleModel>;
  sandbox?: string;
  environment?: string;
  implementerRuntimeMode?: ImplementerRuntimeMode;
}

export interface LiteConfig {
  mode: LiteMode;
  factoryRoot: string;
  repoPath: string;
  baseBranch: string;
  forge?: ForgeKind;
  repo?: string;
  maxBuildFailures: number;
  maxPolishPasses: number;
  auditConventions: boolean;
  push: boolean;
  openPr: boolean;
  defaultProvider: string;
  defaultModel: string;
  models: Record<string, RoleModel>;
  sandboxMode: SandboxMode;
  sandboxName: string;
  environment: string;
  implementerRuntimeMode: ImplementerRuntimeMode;
  buildCommand?: string;
  fastBuildCommand?: string;
  polishFixCommand?: string;
  polishVerifyCommand?: string;
}

const ROLES = [
  "implementer",
  "polisher",
  "reviewer-correctness",
  "reviewer-security",
  "reviewer-architecture",
  "reviewer-quality",
  "risk-assessor",
] as const;

const DEFAULT_MAX_BUILD_FAILURES = 3;

function envModel(role: string, env: NodeJS.ProcessEnv): RoleModel {
  const key = role.replace(/-/g, "_").toUpperCase();
  const model = env[`GUNGNIR_MODEL_${key}`];
  const instanceId = env[`GUNGNIR_PROVIDER_${key}`];
  const out: RoleModel = {};
  if (model) out.model = model;
  if (instanceId) out.instanceId = instanceId;
  return out;
}

function nonEmpty(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

export function resolveRoleModels(
  payloadModels: Record<string, RoleModel> | undefined,
  env: NodeJS.ProcessEnv = process.env,
): Record<string, RoleModel> {
  const models: Record<string, RoleModel> = {};
  for (const role of ROLES) {
    models[role] = { ...envModel(role, env), ...(payloadModels?.[role] ?? {}) };
  }
  return models;
}

export function resolveFactoryRoot(
  payloadFactoryRoot: string | undefined,
  repoPath: string,
  env: NodeJS.ProcessEnv = process.env,
  pathExists: (path: string) => boolean = existsSync,
): string {
  if (payloadFactoryRoot) return resolve(payloadFactoryRoot);
  if (env.GUNGNIR_FACTORY_ROOT) return resolve(env.GUNGNIR_FACTORY_ROOT);
  const absRepo = resolve(repoPath);
  if (pathExists(join(absRepo, "factory.yaml")) && pathExists(join(absRepo, "workers"))) {
    return absRepo;
  }
  return DEFAULT_FACTORY_ROOT;
}

function resolveRuntimeMode(
  requested: ImplementerRuntimeMode | undefined,
  sandboxMode: SandboxMode,
  environment: string,
  env: NodeJS.ProcessEnv,
): ImplementerRuntimeMode {
  const raw =
    requested ||
    env.GUNGNIR_IMPLEMENTER_RUNTIME_MODE ||
    (sandboxMode === "in-sandbox" || Boolean(environment)
      ? "full-access"
      : "auto-accept-edits");
  const mode = parseRuntimeMode(raw);
  if (
    mode === "full-access" &&
    requested === "full-access" &&
    sandboxMode !== "in-sandbox" &&
    !environment &&
    env.GUNGNIR_ALLOW_HOST_FULL_ACCESS !== "true"
  ) {
    throw new Error(
      "Refusing payload implementerRuntimeMode='full-access' on bare host without a sandbox or linked environment. Set GUNGNIR_ALLOW_HOST_FULL_ACCESS=true or run inside a sandbox.",
    );
  }
  return mode;
}

function resolveFrozenBuildEnv(env: NodeJS.ProcessEnv): FrozenBuildEnv {
  const out: FrozenBuildEnv = {};
  const buildCommand = nonEmpty(env.GUNGNIR_BUILD_CMD);
  const fastBuildCommand = nonEmpty(env.GUNGNIR_FAST_BUILD_CMD);
  const polishFixCommand = nonEmpty(env.GUNGNIR_POLISH_FIX_CMD);
  const polishVerifyCommand = nonEmpty(env.GUNGNIR_POLISH_VERIFY_CMD);
  if (buildCommand !== undefined) out.buildCommand = buildCommand;
  if (fastBuildCommand !== undefined) out.fastBuildCommand = fastBuildCommand;
  if (polishFixCommand !== undefined) out.polishFixCommand = polishFixCommand;
  if (polishVerifyCommand !== undefined) out.polishVerifyCommand = polishVerifyCommand;
  return out;
}

export function resolveLiteMode(payload: LitePayload): LiteMode {
  if (payload.mode) {
    if (payload.mode === "prompt" && !payload.prompt?.trim()) {
      throw new Error("mode 'prompt' requires a non-empty prompt.");
    }
    if (payload.mode === "issue" && (!Number.isInteger(payload.issue) || (payload.issue ?? 0) <= 0)) {
      throw new Error(`mode 'issue' requires a positive integer issue, got: ${payload.issue}`);
    }
    return payload.mode;
  }
  if (payload.issue !== undefined) {
    if (!Number.isInteger(payload.issue) || payload.issue <= 0) {
      throw new Error(`issue must be a positive integer, got: ${payload.issue}`);
    }
    return "issue";
  }
  if (payload.prompt?.trim()) {
    return "prompt";
  }
  throw new Error(
    "Specify 'prompt' (for prompt mode), 'issue' (for issue mode), or 'mode: \"polish\"' (for polish-only mode).",
  );
}

export function resolveLiteConfig(
  payload: LitePayload,
  env: NodeJS.ProcessEnv = process.env,
  pathExists: (path: string) => boolean = existsSync,
): LiteConfig {
  const mode = resolveLiteMode(payload);
  const repoPath = resolve(payload.repoPath || env.GUNGNIR_REPO_PATH || process.cwd());
  const factoryRoot = resolveFactoryRoot(payload.factoryRoot, repoPath, env, pathExists);
  const baseBranch = payload.baseBranch || env.GUNGNIR_BASE_BRANCH || "main";
  const openPr = payload.openPr ?? (mode === "issue");
  if (openPr && payload.push === false) {
    throw new Error("Invalid configuration: openPr=true cannot be combined with push=false.");
  }
  const push = payload.push ?? openPr;
  const needsForge = mode === "issue" || openPr;
  const forge = payload.forge ?? (needsForge ? detectForge(repoPath) : undefined);
  const repo = payload.repo ?? (needsForge ? detectRepo(repoPath) : undefined);
  const maxBuildFailures = payload.maxBuildFailures ?? DEFAULT_MAX_BUILD_FAILURES;
  if (!Number.isInteger(maxBuildFailures) || maxBuildFailures < 1 || maxBuildFailures > 10) {
    throw new Error(`Invalid maxBuildFailures '${maxBuildFailures}': expected integer 1..10.`);
  }
  const maxPolishPasses = resolveMaxPolishPasses(
    payload.maxPolishPasses,
    env.GUNGNIR_MAX_POLISH_PASSES,
    DEFAULT_MAX_POLISH_PASSES,
  );
  const auditConventions =
    payload.auditConventions ?? (env.GUNGNIR_AUDIT_CONVENTIONS !== "false");
  const sandbox = resolveSandboxExecution(
    { sandbox: payload.sandbox, environment: payload.environment },
    env,
    pathExists,
  );
  const implementerRuntimeMode = resolveRuntimeMode(
    payload.implementerRuntimeMode,
    sandbox.mode,
    sandbox.environment,
    env,
  );

  return {
    mode,
    factoryRoot,
    repoPath,
    baseBranch,
    ...(forge ? { forge } : {}),
    ...(repo ? { repo } : {}),
    maxBuildFailures,
    maxPolishPasses,
    auditConventions,
    push,
    openPr,
    defaultProvider: env.GUNGNIR_PROVIDER || "claudeAgent",
    defaultModel: env.GUNGNIR_MODEL || "claude-sonnet-4-6",
    models: resolveRoleModels(payload.models, env),
    sandboxMode: sandbox.mode,
    sandboxName: sandbox.sandboxName,
    environment: sandbox.environment,
    implementerRuntimeMode,
    ...resolveFrozenBuildEnv(env),
  };
}

export function resolveConfig(
  payload: FactoryPayload,
  env: NodeJS.ProcessEnv = process.env,
  pathExists: (path: string) => boolean = existsSync,
): FactoryConfig {
  const repoPath = resolve(payload.repoPath || env.GUNGNIR_REPO_PATH || process.cwd());
  const factoryRoot = resolveFactoryRoot(payload.factoryRoot, repoPath, env, pathExists);
  const forge = payload.forge || detectForge(repoPath);
  const repo = payload.repo || detectRepo(repoPath);
  const models = resolveRoleModels(payload.models, env);
  const sandbox = resolveSandboxExecution(
    { sandbox: payload.sandbox, environment: payload.environment },
    env,
    pathExists,
  );
  const implementerRuntimeMode = resolveRuntimeMode(
    payload.implementerRuntimeMode,
    sandbox.mode,
    sandbox.environment,
    env,
  );
  const deferredPolish =
    payload.deferredPolish ?? (env.GUNGNIR_DEFERRED_POLISH === "true");
  const maxPolishPasses = resolveMaxPolishPasses(
    payload.maxPolishPasses,
    env.GUNGNIR_MAX_POLISH_PASSES,
    DEFAULT_MAX_POLISH_PASSES,
  );
  const auditConventions =
    payload.auditConventions ?? (env.GUNGNIR_AUDIT_CONVENTIONS !== "false");

  return {
    factoryRoot,
    repoPath,
    repo,
    forge,
    baseBranch: payload.baseBranch || env.GUNGNIR_BASE_BRANCH || "main",
    autoMergeLowRisk:
      payload.autoMergeLowRisk ?? (env.GUNGNIR_AUTO_MERGE_LOW_RISK === "true"),
    defaultProvider: env.GUNGNIR_PROVIDER || "claudeAgent",
    defaultModel: env.GUNGNIR_MODEL || "claude-sonnet-4-6",
    models,
    sandboxMode: sandbox.mode,
    sandboxName: sandbox.sandboxName,
    environment: sandbox.environment,
    implementerRuntimeMode,
    deferredPolish,
    maxPolishPasses,
    auditConventions,
    ...resolveFrozenBuildEnv(env),
  };
}

export function agentModel(
  config: Pick<FactoryConfig, "defaultProvider" | "defaultModel" | "models">,
  role: string,
): { instanceId: string; model: string } | undefined {
  const override = config.models[role];
  if (!override?.model && !override?.instanceId) return undefined;
  return {
    instanceId: override.instanceId || config.defaultProvider,
    model: override.model || config.defaultModel,
  };
}
