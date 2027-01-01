#!/usr/bin/env node
/**
 * Unit and regression tests for Gungnir forge adapters and T3 runtime helpers.
 * Run with: node --test scripts/test-runtime.mjs
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { redactSensitive, run } from "../forges/exec.ts";
import { detectForgeFromRemote, parseRemote } from "../forges/index.ts";
import { evaluateGitHubCiStatus } from "../forges/github.ts";
import { evaluateGitLabCiStatus, gitlabAuthHeader, normalizeGitLabHost } from "../forges/gitlab.ts";
import { resolveConfig, agentModel } from "../runtimes/t3/lib/config.ts";
import {
  changedFiles,
  diffStats,
  ensureWorktree,
  isWorktreeRegistered,
  parseDiffNumstat,
  removeWorktree,
} from "../runtimes/t3/lib/git.ts";
import { sanitizedBuildEnv, selectBuildScript, touchesProtectedPaths } from "../runtimes/t3/lib/build.ts";
import { splitFrontmatter } from "../runtimes/t3/lib/prompts.ts";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

test("isWorktreeRegistered prevents issue-1 vs issue-12 prefix collision", () => {
  const porcelain = [
    "worktree /tmp/repo",
    "HEAD abc",
    "branch refs/heads/main",
    "",
    "worktree /tmp/repo/.gungnir/worktrees/issue-12",
    "HEAD def",
    "branch refs/heads/factory/issue-12",
  ].join("\n");

  assert.equal(isWorktreeRegistered(porcelain, "/tmp/repo/.gungnir/worktrees/issue-1"), false);
  assert.equal(isWorktreeRegistered(porcelain, "/tmp/repo/.gungnir/worktrees/issue-12"), true);
});

test("ensureWorktree creates issue-1 even when issue-12 already exists", () => {
  const dir = mkdtempSync(join(tmpdir(), "gungnir-wt-"));
  try {
    run("git", ["init", "-q", "-b", "main"], { cwd: dir });
    run("git", ["config", "user.email", "test@example.test"], { cwd: dir });
    run("git", ["config", "user.name", "Test"], { cwd: dir });
    writeFileSync(join(dir, "README.md"), "hello\n");
    run("git", ["add", "README.md"], { cwd: dir });
    run("git", ["commit", "-q", "-m", "init"], { cwd: dir });

    const wt12 = ensureWorktree(dir, 12, "main");
    const wt1 = ensureWorktree(dir, 1, "main");
    assert.notEqual(wt12.path, wt1.path);
    assert.equal(wt1.branch, "factory/issue-1");

    // Verify wt1 actually exists on disk by running git rev-parse inside it.
    const sha = run("git", ["rev-parse", "HEAD"], { cwd: wt1.path }).stdout.trim();
    assert.match(sha, /^[0-9a-f]{40}$/);

    removeWorktree(dir, 12);
    removeWorktree(dir, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("resolveConfig honors explicit payload autoMergeLowRisk: false over env true", () => {
  const cfg = resolveConfig(
    {
      issue: 7,
      repoPath: REPO_ROOT,
      factoryRoot: REPO_ROOT,
      forge: "github",
      repo: "fmalhe/gungnir",
      autoMergeLowRisk: false,
      models: { implementer: { model: "claude-opus-4-6" } },
    },
    {
      GUNGNIR_AUTO_MERGE_LOW_RISK: "true",
      GUNGNIR_PROVIDER: "anthropic",
      GUNGNIR_MODEL: "claude-sonnet-4-6",
    },
  );
  assert.equal(cfg.autoMergeLowRisk, false);
  assert.equal(cfg.defaultProvider, "anthropic");
  assert.deepEqual(agentModel(cfg, "implementer"), {
    instanceId: "anthropic",
    model: "claude-opus-4-6",
  });
});

test("detectForgeFromRemote inspects hostname, not repo path", () => {
  assert.equal(detectForgeFromRemote("https://github.com/org/gitlab-tools.git"), "github");
  assert.equal(detectForgeFromRemote("git@github.com:org/gitlab-migrator.git"), "github");
  assert.equal(detectForgeFromRemote("https://gitlab.com/group/github-mirror.git"), "gitlab");
  assert.equal(detectForgeFromRemote("git@gitlab.corp.internal:team/sub/app.git"), "gitlab");
  assert.equal(detectForgeFromRemote("https://git.corp.internal/team/app.git"), undefined);
});

test("parseRemote handles trailing slashes, custom SSH users, and GitLab subgroups", () => {
  assert.equal(parseRemote("https://github.com/fmalhe/gungnir/"), "fmalhe/gungnir");
  assert.equal(parseRemote("deploy@gitlab.example.com:/group/sub/project.git"), "group/sub/project");
});

test("evaluateGitHubCiStatus aggregates check-runs and never fails open", () => {
  // Legacy status succeeds while GitHub Actions check-run fails -> must FAIL
  assert.equal(
    evaluateGitHubCiStatus(
      { state: "success", statuses: [{ context: "codecov", state: "success" }] },
      [{ name: "factory-change-approval", status: "completed", conclusion: "failure" }],
    ),
    "failing",
  );
  // Actions-only repo (legacy /status is pending with empty statuses) -> must PASS
  assert.equal(
    evaluateGitHubCiStatus(
      { state: "pending", statuses: [] },
      [
        { name: "checks", status: "completed", conclusion: "success" },
        { name: "factory-change-approval", status: "completed", conclusion: "success" },
      ],
    ),
    "passing",
  );
  // Queued check-run -> pending
  assert.equal(
    evaluateGitHubCiStatus(
      { state: "pending", statuses: [] },
      [{ name: "checks", status: "in_progress", conclusion: null }],
    ),
    "pending",
  );
  // Neither statuses nor check-runs -> none
  assert.equal(evaluateGitHubCiStatus({ state: "pending", statuses: [] }, []), "none");
});

test("GitLab helpers normalize host, choose JOB-TOKEN for CI_JOB_TOKEN, and evaluate CI fail-closed", () => {
  assert.equal(normalizeGitLabHost("https://gitlab.example.com/"), "gitlab.example.com");
  assert.equal(normalizeGitLabHost(""), "gitlab.com");

  assert.deepEqual(gitlabAuthHeader({ CI_JOB_TOKEN: "job123" }), {
    header: "JOB-TOKEN",
    token: "job123",
  });
  assert.deepEqual(gitlabAuthHeader({ GITLAB_TOKEN: "pat123", CI_JOB_TOKEN: "job123" }), {
    header: "PRIVATE-TOKEN",
    token: "pat123",
  });

  assert.equal(
    evaluateGitLabCiStatus([{ status: "skipped", source: "merge_request_event" }], []),
    "failing",
  );
  assert.equal(
    evaluateGitLabCiStatus(
      [
        { status: "success", source: "push" },
        { status: "failed", source: "merge_request_event" },
      ],
      [],
    ),
    "failing",
  );
  assert.equal(
    evaluateGitLabCiStatus([{ status: "success", source: "merge_request_event" }], [{ status: "success" }]),
    "passing",
  );
});

test("redactSensitive and run() scrub tokens from thrown errors", () => {
  assert.equal(
    redactSensitive("curl -H 'PRIVATE-TOKEN: glpat-secret123' failed"),
    "curl -H 'PRIVATE-TOKEN: [REDACTED]' failed",
  );
  assert.equal(redactSensitive("JOB-TOKEN: tok_abc"), "JOB-TOKEN: [REDACTED]");
  assert.throws(
    () => run("sh", ["-c", 'echo "PRIVATE-TOKEN: glpat-xyz987" >&2; exit 1']),
    (err) => {
      assert.ok(err instanceof Error);
      assert.doesNotMatch(err.message, /glpat-xyz987/);
      assert.match(err.message, /\[REDACTED\]/);
      return true;
    },
  );
});

test("parseDiffNumstat and diffStats detect binary files and non-ASCII/renamed paths", () => {
  assert.deepEqual(parseDiffNumstat("10\t2\tsrc/a.ts\n-\t-\tassets/logo.png\n"), {
    lines: 12,
    hasBinary: true,
  });

  const dir = mkdtempSync(join(tmpdir(), "gungnir-diff-"));
  try {
    run("git", ["init", "-q", "-b", "main"], { cwd: dir });
    run("git", ["config", "user.email", "test@example.test"], { cwd: dir });
    run("git", ["config", "user.name", "Test"], { cwd: dir });
    mkdirSync(join(dir, "hooks", "cursor"), { recursive: true });
    writeFileSync(join(dir, "hooks", "cursor", "hooks.json"), "{}\n");
    run("git", ["add", "."], { cwd: dir });
    run("git", ["commit", "-q", "-m", "base"], { cwd: dir });
    const base = run("git", ["rev-parse", "HEAD"], { cwd: dir }).stdout.trim();

    mkdirSync(join(dir, "docs"), { recursive: true });
    run("git", ["mv", "hooks/cursor/hooks.json", "docs/hooks.json"], { cwd: dir });
    mkdirSync(join(dir, ".github", "workflows"), { recursive: true });
    writeFileSync(join(dir, ".github", "workflows", "ci-é.yml"), "name: x\n");
    writeFileSync(join(dir, "bin.dat"), Buffer.from([0, 1, 2, 3, 255]));
    run("git", ["add", "."], { cwd: dir });
    run("git", ["commit", "-q", "-m", "changes"], { cwd: dir });

    const files = changedFiles(dir, base);
    assert.ok(files.includes("hooks/cursor/hooks.json"), `expected old path in ${files}`);
    assert.ok(files.includes(".github/workflows/ci-é.yml"), `expected unquoted UTF-8 path in ${files}`);
    assert.equal(touchesProtectedPaths(files, REPO_ROOT), true);

    const stats = diffStats(dir, base);
    assert.equal(stats.hasBinary, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("touchesProtectedPaths uses scripts/protected-paths.txt", () => {
  assert.equal(touchesProtectedPaths(["schemas/open-factory-spec/factory.schema.json"], REPO_ROOT), true);
  assert.equal(touchesProtectedPaths(["CLAUDE.md"], REPO_ROOT), true);
  assert.equal(touchesProtectedPaths(["src/index.ts"], REPO_ROOT), false);
});

test("sanitizedBuildEnv strips tokens and selectBuildScript fails loudly on unknown repos", () => {
  const env = sanitizedBuildEnv({
    PATH: "/usr/bin",
    GH_TOKEN: "ghp_123",
    GITLAB_TOKEN: "glpat-123",
    CI_JOB_TOKEN: "job123",
    AWS_SECRET_ACCESS_KEY: "aws123",
    GOOGLE_API_KEY: "gcp123",
  });
  assert.equal(env.PATH, "/usr/bin");
  assert.equal(env.GH_TOKEN, undefined);
  assert.equal(env.GITLAB_TOKEN, undefined);
  assert.equal(env.CI_JOB_TOKEN, undefined);
  assert.equal(env.AWS_SECRET_ACCESS_KEY, undefined);
  assert.equal(env.GOOGLE_API_KEY, undefined);

  const emptyDir = mkdtempSync(join(tmpdir(), "gungnir-empty-"));
  try {
    assert.throws(
      () => selectBuildScript("---\nname: repo-build\n---\n```sh\n./gradlew check\n```\n", emptyDir, {}),
      /No supported build marker matched/,
    );
    assert.equal(
      selectBuildScript("---\nname: repo-build\n---\n```sh\n./gradlew check\n```\n", emptyDir, {
        GUNGNIR_BUILD_CMD: "npm test",
      }),
      "npm test",
    );
  } finally {
    rmSync(emptyDir, { recursive: true, force: true });
  }
});

test("splitFrontmatter requires standalone --- closing line", () => {
  const md = "---\ndesc: |\n  ----not a fence\n  ---also-not\n---\nBody text\n";
  const parsed = splitFrontmatter(md);
  assert.match(parsed.frontmatter, /----not a fence/);
  assert.equal(parsed.body, "Body text");
});

test("resolveConfig defaults provider instanceId to T3 claudeAgent", () => {
  const cfg = resolveConfig(
    {
      issue: 9,
      repoPath: REPO_ROOT,
      factoryRoot: REPO_ROOT,
      forge: "github",
      repo: "fmalhe/gungnir",
      models: { implementer: { model: "claude-sonnet-4-6" } },
    },
    {},
  );
  assert.equal(cfg.defaultProvider, "claudeAgent");
  assert.deepEqual(agentModel(cfg, "implementer"), {
    instanceId: "claudeAgent",
    model: "claude-sonnet-4-6",
  });
});

test("gungnir-factory.ts uses registered project + existing_worktree and durable T3.store", async () => {
  const { readFileSync } = await import("node:fs");
  const source = readFileSync(join(REPO_ROOT, "runtimes", "t3", "gungnir-factory.ts"), "utf8");
  assert.doesNotMatch(source, /project:\s*(worktree\.path|reviewWorktree|riskWorktree)\b/);
  assert.match(source, /type:\s*"existing_worktree"/);
  assert.match(source, /store\.entry\(/);
  assert.doesNotMatch(source, /ownedWorktrees\s*=\s*new Set/);
});

