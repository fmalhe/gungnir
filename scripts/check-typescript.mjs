#!/usr/bin/env node
/**
 * Syntax-check Gungnir TypeScript with Node's type stripper.
 * T3 workflow files use injected globals, so we only parse them; helper modules
 * are imported to catch load errors.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { stripTypeScriptTypes } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
process.chdir(repoRoot);

const roots = ["forges", "runtimes/t3"];

function walk(dir, acc = []) {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) walk(path, acc);
    else if (path.endsWith(".ts") && !path.endsWith(".d.ts")) acc.push(path);
  }
  return acc;
}

const files = roots.flatMap((root) => walk(root));
let failed = 0;

for (const file of files) {
  const source = readFileSync(file, "utf8");
  try {
    stripTypeScriptTypes(source, { mode: "strip" });
  } catch (error) {
    failed += 1;
    console.error(`SYNTAX ${file}: ${error instanceof Error ? error.message : error}`);
  }
}

const helpers = [
  "forges/index.ts",
  "runtimes/t3/lib/prompts.ts",
  "runtimes/t3/lib/config.ts",
  "runtimes/t3/lib/git.ts",
  "runtimes/t3/lib/build.ts",
];

for (const file of helpers) {
  try {
    await import(pathToFileURL(join(process.cwd(), file)).href);
  } catch (error) {
    failed += 1;
    console.error(`IMPORT ${file}: ${error instanceof Error ? error.message : error}`);
  }
}

if (failed) {
  console.error(`${failed} TypeScript check(s) failed`);
  process.exit(1);
}
console.log(`Checked ${files.length} TypeScript files.`);
