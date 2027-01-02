#!/usr/bin/env node
/**
 * Syntax-check Gungnir TypeScript with Node's type stripper and load-test every
 * helper module plus runtimes/t3/gungnir-factory.ts (with lightweight T3 stubs).
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { stripTypeScriptTypes } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";

const [major, minor] = process.versions.node.split(".").map(Number);
if (major < 22 || (major === 22 && minor < 18)) {
  console.error(
    `Node >= 22.18.0 is required for native TypeScript stripping and ESM import (got ${process.versions.node}).`,
  );
  process.exit(1);
}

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
  "runtimes/t3/lib/sandbox.ts",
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

// Load-test runtimes/t3/gungnir-factory.ts with lightweight T3 ambient stubs so broken
// relative imports or top-level initialization errors fail CI immediately.
let registeredWorkflow = "";
globalThis.Schema = {
  String: {},
  Number: {},
  Boolean: {},
  Struct: (shape) => shape,
  Array: (item) => ({ item }),
  Record: (k, v) => ({ k, v }),
  Literals: (values) => ({ values }),
  optional: (inner) => ({ optional: inner }),
};
globalThis.Effect = {
  fn: (fn) => fn,
  gen: (fn) => fn,
  sync: (fn) => fn,
  all: (xs) => xs,
};
globalThis.Option = {
  isNone: (v) => v == null,
  isSome: (v) => v != null,
};
globalThis.T3 = {
  workflow: (name) => {
    registeredWorkflow = name;
  },
  step: () => {},
  agent: () => {},
  ask: () => {},
  stop: () => {},
  title: () => {},
  within: () => {},
  store: {
    entry: () => ({ get: () => null, set: () => {}, delete: () => {} }),
  },
};

try {
  await import(pathToFileURL(join(process.cwd(), "runtimes/t3/gungnir-factory.ts")).href);
  if (registeredWorkflow !== "gungnir-factory") {
    failed += 1;
    console.error(`WORKFLOW runtimes/t3/gungnir-factory.ts did not register 'gungnir-factory'`);
  }
} catch (error) {
  failed += 1;
  console.error(`IMPORT runtimes/t3/gungnir-factory.ts: ${error instanceof Error ? error.message : error}`);
}

if (failed) {
  console.error(`${failed} TypeScript check(s) failed`);
  process.exit(1);
}
console.log(`Checked ${files.length} TypeScript files (including gungnir-factory.ts module load).`);
