import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { run } from "../../../forges/exec.ts";
import { splitFrontmatter } from "./prompts.ts";

export interface BuildResult {
  command: string;
  status: number;
  output: string;
  passed: boolean;
}

const DEFAULT_FACTORY_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");

const SENSITIVE_EXACT_ENV = new Set([
  "GH_TOKEN",
  "GITHUB_TOKEN",
  "GITLAB_TOKEN",
  "GLAB_TOKEN",
  "CI_JOB_TOKEN",
  "FACTORY_PR_TOKEN",
  "ANTHROPIC_API_KEY",
  "OPENAI_API_KEY",
  "GEMINI_API_KEY",
]);

export function sanitizedBuildEnv(baseEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    if (value === undefined) continue;
    if (SENSITIVE_EXACT_ENV.has(key)) continue;
    if (key.startsWith("AWS_") || key.startsWith("GOOGLE_")) continue;
    out[key] = value;
  }
  return out;
}

function readTrustedSkill(factoryRoot: string, baseRef?: string): string {
  const root = resolve(factoryRoot);
  if (baseRef) {
    const fromBase = run("git", ["show", `${baseRef}:skills/repo-build/SKILL.md`], {
      cwd: root,
      allowFail: true,
    });
    if (fromBase.status === 0 && fromBase.stdout.trim()) {
      return fromBase.stdout;
    }
  }
  const skillPath = join(root, "skills", "repo-build", "SKILL.md");
  if (!existsSync(skillPath)) {
    throw new Error(`Build skill not found at ${skillPath}`);
  }
  return readFileSync(skillPath, "utf8");
}

export function selectBuildScript(
  skillText: string,
  worktree: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  if (env.GUNGNIR_BUILD_CMD?.trim()) {
    return env.GUNGNIR_BUILD_CMD.trim();
  }
  const { body } = splitFrontmatter(skillText);
  const blocks = [...body.matchAll(/```(?:sh|bash|shell)[ \t]*\n([\s\S]*?)```/g)]
    .map((match) => match[1].trim())
    .filter(Boolean);
  if (blocks.length === 0) {
    throw new Error("skills/repo-build/SKILL.md has no shell command block");
  }

  const has = (file: string) => existsSync(join(worktree, file));
  if (has("scripts/validate-factory.py") && has("factory.yaml")) {
    return blocks[0];
  }
  if (has("Cargo.toml")) {
    const rust = blocks.find((block) => block.includes("cargo test"));
    if (rust) return rust;
  }
  if (has("mvnw")) {
    const maven = blocks.find((block) => block.includes("./mvnw"));
    return maven ?? "./mvnw verify";
  }
  if (has("gradlew")) {
    const gradle = blocks.find((block) => block.includes("./gradlew"));
    return gradle ?? "./gradlew check";
  }
  throw new Error(
    `No supported build marker matched in ${worktree}. Add build commands to skills/repo-build/SKILL.md or set GUNGNIR_BUILD_CMD.`,
  );
}

export function runRepoBuild(
  factoryRoot: string,
  worktree: string,
  baseRef?: string,
): BuildResult {
  const skillText = readTrustedSkill(factoryRoot, baseRef);
  const script = selectBuildScript(skillText, worktree);
  const result = run("bash", ["-euo", "pipefail", "-c", script], {
    cwd: worktree,
    env: sanitizedBuildEnv(),
    allowFail: true,
  });
  const display = script
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .join(" && ");
  return {
    command: display,
    status: result.status,
    output: `$ ${display}\n${result.stdout}${result.stderr}`.trim(),
    passed: result.status === 0,
  };
}

export function loadProtectedPaths(factoryRoot: string = DEFAULT_FACTORY_ROOT): string[] {
  const manifestPath = join(resolve(factoryRoot), "scripts", "protected-paths.txt");
  if (!existsSync(manifestPath)) {
    throw new Error(`Protected paths manifest not found: ${manifestPath}`);
  }
  const entries = readFileSync(manifestPath, "utf8")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith("#"));
  if (entries.length === 0) {
    throw new Error(`Protected paths manifest is empty: ${manifestPath}`);
  }
  return entries;
}

export function isProtectedPath(file: string, entries: string[]): boolean {
  return entries.some((entry) => (entry.endsWith("/") ? file.startsWith(entry) : file === entry));
}

export function touchesProtectedPaths(
  files: string[],
  factoryRoot: string = DEFAULT_FACTORY_ROOT,
): boolean {
  const entries = loadProtectedPaths(factoryRoot);
  return files.some((file) => isProtectedPath(file, entries));
}
