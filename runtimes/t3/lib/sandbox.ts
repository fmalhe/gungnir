import { existsSync } from "node:fs";
import { run, type RunResult } from "../../../forges/exec.ts";

export type SandboxMode = "in-sandbox" | "sbx-exec" | "host";

export type ImplementerRuntimeMode =
  | "full-access"
  | "auto"
  | "auto-accept-edits"
  | "approval-required";

export interface SandboxResolution {
  mode: SandboxMode;
  sandboxName: string;
  environment: string;
  insideSandbox: boolean;
}

const VALID_SANDBOX_NAME = /^[A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?(\.[A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?)*$/;

const VALID_RUNTIME_MODES = new Set<ImplementerRuntimeMode>([
  "full-access",
  "auto",
  "auto-accept-edits",
  "approval-required",
]);

export function validateSandboxName(name: string): string {
  const trimmed = name.trim();
  if (
    trimmed.length < 2 ||
    trimmed.length > 63 ||
    trimmed === "default" ||
    !VALID_SANDBOX_NAME.test(trimmed)
  ) {
    throw new Error(
      `Invalid sandbox name '${name}': expected 2-63 ASCII letters, digits, hyphens, or periods (not 'default').`,
    );
  }
  return trimmed;
}

export function parseRuntimeMode(value: string): ImplementerRuntimeMode {
  if (VALID_RUNTIME_MODES.has(value as ImplementerRuntimeMode)) {
    return value as ImplementerRuntimeMode;
  }
  throw new Error(
    `Invalid implementerRuntimeMode '${value}': expected one of full-access, auto, auto-accept-edits, approval-required.`,
  );
}

/**
 * Detect whether the current process is already running inside a Docker Sandbox microVM.
 * Explicit GUNGNIR_SANDBOX=0|false overrides filesystem heuristics (useful in tests).
 */
export function isInsideSandbox(
  env: NodeJS.ProcessEnv = process.env,
  pathExists: (path: string) => boolean = existsSync,
): boolean {
  const explicit = env.GUNGNIR_SANDBOX?.trim().toLowerCase();
  if (explicit === "0" || explicit === "false") return false;
  if (explicit === "1" || explicit === "true") return true;
  if (env.SBX_SANDBOX_ID || env.DOCKER_SANDBOX_ID) return true;
  return pathExists("/etc/sandbox-persistent.sh");
}

export function resolveSandboxExecution(
  options: { sandbox?: string; environment?: string } = {},
  env: NodeJS.ProcessEnv = process.env,
  pathExists: (path: string) => boolean = existsSync,
): SandboxResolution {
  const insideSandbox = isInsideSandbox(env, pathExists);
  const rawName = (options.sandbox ?? env.GUNGNIR_SANDBOX_NAME ?? "").trim();
  const sandboxName = rawName ? validateSandboxName(rawName) : "";
  const environment = (options.environment ?? env.GUNGNIR_T3_ENVIRONMENT ?? "").trim();

  let mode: SandboxMode = "host";
  if (insideSandbox) {
    mode = "in-sandbox";
  } else if (sandboxName) {
    mode = "sbx-exec";
  }
  return { mode, sandboxName, environment, insideSandbox };
}

export function buildSbxExecArgs(
  sandboxName: string,
  command: string,
  args: string[],
  options: { cwd?: string; env?: Record<string, string> } = {},
): string[] {
  const safeName = validateSandboxName(sandboxName);
  const out = ["exec"];
  if (options.cwd) {
    out.push("--workdir", options.cwd);
  }
  if (options.env) {
    for (const [key, value] of Object.entries(options.env)) {
      out.push("-e", `${key}=${value}`);
    }
  }
  out.push(safeName, "--", command, ...args);
  return out;
}

export function runInSandbox(
  sandboxName: string,
  command: string,
  args: string[],
  options: {
    cwd?: string;
    env?: Record<string, string>;
    allowFail?: boolean;
    sbxBin?: string;
    hostEnv?: NodeJS.ProcessEnv;
  } = {},
): RunResult {
  const sbxBin = options.sbxBin || options.hostEnv?.SBX_BIN || process.env.SBX_BIN || "sbx";
  const sbxArgs = buildSbxExecArgs(sandboxName, command, args, {
    cwd: options.cwd,
    env: options.env,
  });
  return run(sbxBin, sbxArgs, {
    env: options.hostEnv ?? process.env,
    allowFail: options.allowFail,
  });
}
