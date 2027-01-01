import { existsSync } from "node:fs";
import { join } from "node:path";
import { run } from "../../../forges/exec.ts";
import { loadSkill, splitFrontmatter } from "./prompts.ts";
import { readFileSync } from "node:fs";

export interface BuildResult {
  command: string;
  status: number;
  output: string;
  passed: boolean;
}

function commandsFromSkill(factoryRoot: string, worktree: string): string[] {
  const skillPath = join(factoryRoot, "skills", "repo-build", "SKILL.md");
  const text = existsSync(skillPath) ? readFileSync(skillPath, "utf8") : loadSkill(factoryRoot).body;
  const { body } = splitFrontmatter(text);
  const blocks = [...body.matchAll(/```sh\n([\s\S]*?)```/g)].map((match) => match[1].trim());
  if (blocks.length === 0) {
    throw new Error("skills/repo-build/SKILL.md has no ```sh command block");
  }

  const has = (file: string) => existsSync(join(worktree, file));
  if (has("scripts/validate-factory.py") && has("factory.yaml")) {
    return blocks[0].split("\n").map((line) => line.trim()).filter(Boolean);
  }
  if (has("Cargo.toml")) {
    const rust = blocks.find((block) => block.includes("cargo test"));
    if (rust) return rust.split("\n").map((line) => line.trim()).filter(Boolean);
  }
  if (has("mvnw")) {
    return ["./mvnw verify"];
  }
  if (has("gradlew")) {
    return ["./gradlew check"];
  }
  return blocks[blocks.length - 1].split("\n").map((line) => line.trim()).filter(Boolean);
}

export function runRepoBuild(factoryRoot: string, worktree: string): BuildResult {
  const commands = commandsFromSkill(factoryRoot, worktree);
  const outputs: string[] = [];
  for (const command of commands) {
    const result = run("bash", ["-lc", command], { cwd: worktree, allowFail: true });
    outputs.push(`$ ${command}\n${result.stdout}${result.stderr}`.trim());
    if (result.status !== 0) {
      return {
        command: commands.join(" && "),
        status: result.status,
        output: outputs.join("\n\n"),
        passed: false,
      };
    }
  }
  return {
    command: commands.join(" && "),
    status: 0,
    output: outputs.join("\n\n"),
    passed: true,
  };
}

const PROTECTED =
  /^(factory\.yaml|imports\/|workers\/|stages\/|automations\/|skills\/|scorers\/|runners\/|webhooks\/|benchmarks\/|hooks\/|forges\/|runtimes\/|\.factory\/|\.github\/|\.gitlab-ci\.yml|scripts\/)/;

export function touchesProtectedPaths(files: string[]): boolean {
  return files.some((file) => PROTECTED.test(file));
}
