import { resolve } from "node:path";
import { detectForge, detectRepo } from "../../../forges/index.ts";
import type { ForgeKind } from "../../../forges/types.ts";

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
  models: Record<string, RoleModel>;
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
}

const ROLES = [
  "implementer",
  "reviewer-correctness",
  "reviewer-security",
  "reviewer-architecture",
  "reviewer-quality",
  "risk-assessor",
] as const;

function envModel(role: string): RoleModel {
  const key = role.replace(/-/g, "_").toUpperCase();
  const model = process.env[`GUNGNIR_MODEL_${key}`];
  const instanceId = process.env[`GUNGNIR_PROVIDER_${key}`];
  const out: RoleModel = {};
  if (model) out.model = model;
  if (instanceId) out.instanceId = instanceId;
  return out;
}

export function resolveConfig(payload: FactoryPayload): FactoryConfig {
  const repoPath = resolve(payload.repoPath || process.env.GUNGNIR_REPO_PATH || process.cwd());
  const factoryRoot = resolve(payload.factoryRoot || process.env.GUNGNIR_FACTORY_ROOT || repoPath);
  const forge = payload.forge || detectForge(repoPath);
  const repo = payload.repo || detectRepo(repoPath);
  const models: Record<string, RoleModel> = {};
  for (const role of ROLES) {
    models[role] = { ...envModel(role), ...(payload.models?.[role] ?? {}) };
  }
  return {
    factoryRoot,
    repoPath,
    repo,
    forge,
    baseBranch: payload.baseBranch || process.env.GUNGNIR_BASE_BRANCH || "main",
    autoMergeLowRisk:
      payload.autoMergeLowRisk === true || process.env.GUNGNIR_AUTO_MERGE_LOW_RISK === "true",
    models,
  };
}

export function agentModel(config: FactoryConfig, role: string): { instanceId: string; model: string } | undefined {
  const override = config.models[role];
  if (!override?.model && !override?.instanceId) return undefined;
  return {
    instanceId: override.instanceId || process.env.GUNGNIR_PROVIDER || "default",
    model: override.model || process.env.GUNGNIR_MODEL || "claude-sonnet-4-6",
  };
}
