import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

export interface LoadedPrompt {
  name: string;
  path: string;
  frontmatter: string;
  body: string;
}

export interface FactoryPrompts {
  skill: LoadedPrompt;
  polishSkill?: LoadedPrompt;
  implementer: LoadedPrompt;
  implementStage: LoadedPrompt;
  polishStage?: LoadedPrompt;
  reviewStage: LoadedPrompt;
  riskAssessor: LoadedPrompt;
  riskStage: LoadedPrompt;
  reviewers: Record<string, LoadedPrompt>;
}

export interface LitePrompts {
  skill: LoadedPrompt;
  polishSkill: LoadedPrompt;
  implementer: LoadedPrompt;
  implementStage: LoadedPrompt;
  polishStage: LoadedPrompt;
}

export function splitFrontmatter(text: string): { frontmatter: string; body: string } {
  const normalized = text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  if (!normalized.startsWith("---\n")) {
    return { frontmatter: "", body: normalized.trim() };
  }
  const rest = normalized.slice(4);
  const match = rest.match(/^([\s\S]*?)\n---(?:\n|$)/);
  if (!match) {
    return { frontmatter: "", body: normalized.trim() };
  }
  const frontmatter = match[1].trim();
  const body = rest.slice(match[0].length).trim();
  return { frontmatter, body };
}

export function loadMarkdown(path: string, name: string): LoadedPrompt {
  const text = readFileSync(path, "utf8");
  const { frontmatter, body } = splitFrontmatter(text);
  if (!body) {
    throw new Error(`Prompt body is empty: ${path}`);
  }
  return { name, path, frontmatter, body };
}

export function loadWorkerPrompt(factoryRoot: string, worker: string): LoadedPrompt {
  return loadMarkdown(join(factoryRoot, "workers", worker, "worker.md"), worker);
}

export function loadSkill(factoryRoot: string, skill = "repo-build"): LoadedPrompt {
  return loadMarkdown(join(factoryRoot, "skills", skill, "SKILL.md"), skill);
}

export function loadStagePrompt(factoryRoot: string, stage: string): LoadedPrompt {
  return loadMarkdown(join(factoryRoot, "stages", `${stage}.md`), stage);
}

export function listWorkers(factoryRoot: string): string[] {
  return readdirSync(join(factoryRoot, "workers"), { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
}

export function loadLitePrompts(factoryRoot: string): LitePrompts {
  return {
    skill: loadSkill(factoryRoot, "repo-build"),
    polishSkill: loadSkill(factoryRoot, "repo-polish"),
    implementer: loadWorkerPrompt(factoryRoot, "implementer"),
    implementStage: loadStagePrompt(factoryRoot, "implement"),
    polishStage: loadStagePrompt(factoryRoot, "polish"),
  };
}

export function loadFactoryPrompts(factoryRoot: string, requirePolish = false): FactoryPrompts {
  const reviewers: Record<string, LoadedPrompt> = {};
  for (const role of [
    "reviewer-correctness",
    "reviewer-security",
    "reviewer-architecture",
    "reviewer-quality",
  ]) {
    reviewers[role] = loadWorkerPrompt(factoryRoot, role);
  }
  const polishSkillPath = join(factoryRoot, "skills", "repo-polish", "SKILL.md");
  const polishStagePath = join(factoryRoot, "stages", "polish.md");
  const hasPolishSkill = existsSync(polishSkillPath);
  const hasPolishStage = existsSync(polishStagePath);
  if (requirePolish && (!hasPolishSkill || !hasPolishStage)) {
    throw new Error(
      `Deferred polish requires skills/repo-polish/SKILL.md and stages/polish.md under ${factoryRoot}.`,
    );
  }
  return {
    skill: loadSkill(factoryRoot),
    ...(hasPolishSkill ? { polishSkill: loadSkill(factoryRoot, "repo-polish") } : {}),
    implementer: loadWorkerPrompt(factoryRoot, "implementer"),
    implementStage: loadStagePrompt(factoryRoot, "implement"),
    ...(hasPolishStage ? { polishStage: loadStagePrompt(factoryRoot, "polish") } : {}),
    reviewStage: loadStagePrompt(factoryRoot, "review"),
    riskAssessor: loadWorkerPrompt(factoryRoot, "risk-assessor"),
    riskStage: loadStagePrompt(factoryRoot, "risk"),
    reviewers,
  };
}

/** Compose the brief an agent sees: worker prompt from disk, plus the task facts. */
export function composeBrief(parts: {
  worker: LoadedPrompt;
  skill?: LoadedPrompt;
  stage?: LoadedPrompt;
  facts: string;
}): string {
  const blocks = [
    `# Worker instructions (${parts.worker.name})`,
    parts.worker.body,
  ];
  if (parts.skill) {
    blocks.push(`# Skill (${parts.skill.name})`, parts.skill.body);
  }
  if (parts.stage) {
    blocks.push(`# Stage (${parts.stage.name})`, parts.stage.body);
  }
  blocks.push("# Task", parts.facts.trim());
  return blocks.join("\n\n");
}
