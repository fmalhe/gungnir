import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { detectForge, detectRepo } from "../../../forges/index.ts";
import type { ForgeKind } from "../../../forges/types.ts";
import {
  parseRuntimeMode,
  resolveSandboxExecution,
  type ImplementerRuntimeMode,
  type SandboxMode,
} from "./sandbox.ts";

const DEFAULT_FACTORY_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");

export interface RoleModel {
  instanceId?: string;
  model?: string;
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
}

const ROLES = [
  "implementer",
  "reviewer-correctness",
  "reviewer-security",
  "reviewer-architecture",
  "reviewer-quality",
  "risk-assessor",
] as const;

function envModel(role: string, env: NodeJS.ProcessEnv): RoleModel {
  const key = role.replace(/-/g, "_").toUpperCase();
  const model = env[`GUNGNIR_MODEL_${key}`];
  const instanceId = env[`GUNGNIR_PROVIDER_${key}`];
  const out: RoleModel = {};
  if (model) out.model = model;
  if (instanceId) out.instanceId = instanceId;
  return out;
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

export function resolveConfig(
  payload: FactoryPayload,
  env: NodeJS.ProcessEnv = process.env,
  pathExists: (path: string) => boolean = existsSync,
): FactoryConfig {
  const repoPath = resolve(payload.repoPath || env.GUNGNIR_REPO_PATH || process.cwd());
  const factoryRoot = resolveFactoryRoot(payload.factoryRoot, repoPath, env, pathExists);
  const forge = payload.forge || detectForge(repoPath);
  const repo = payload.repo || detectRepo(repoPath);
  const models: Record<string, RoleModel> = {};
  for (const role of ROLES) {
    models[role] = { ...envModel(role, env), ...(payload.models?.[role] ?? {}) };
  }
  const sandbox = resolveSandboxExecution(
    { sandbox: payload.sandbox, environment: payload.environment },
    env,
    pathExists,
  );
  const rawRuntimeMode =
    payload.implementerRuntimeMode ||
    env.GUNGNIR_IMPLEMENTER_RUNTIME_MODE ||
    (sandbox.mode === "in-sandbox" || Boolean(sandbox.environment)
      ? "full-access"
      : "auto-accept-edits");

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
    implementerRuntimeMode: parseRuntimeMode(rawRuntimeMode),
  };
}

export function agentModel(
  config: FactoryConfig,
  role: string,
): { instanceId: string; model: string } | undefined {
  const override = config.models[role];
  if (!override?.model && !override?.instanceId) return undefined;
  return {
    instanceId: override.instanceId || config.defaultProvider,
    model: override.model || config.defaultModel,
  };
}
