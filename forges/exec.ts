import { spawnSync } from "node:child_process";

export interface RunResult {
  status: number;
  stdout: string;
  stderr: string;
}

export function redactSensitive(text: string): string {
  return text
    .replace(/(PRIVATE-TOKEN|JOB-TOKEN|Authorization)\s*:\s*[^\s"']+/gi, "$1: [REDACTED]")
    .replace(/(Bearer\s+)[A-Za-z0-9._\-+/=]+/gi, "$1[REDACTED]")
    .replace(/\b(glpat-[A-Za-z0-9_\-]+|ghp_[A-Za-z0-9]+|github_pat_[A-Za-z0-9_]+|ghs_[A-Za-z0-9]+)\b/g, "[REDACTED]");
}

export function run(
  command: string,
  args: string[],
  options: { cwd?: string; env?: NodeJS.ProcessEnv; allowFail?: boolean; input?: string } = {},
): RunResult {
  const result = spawnSync(command, args, {
    cwd: options.cwd,
    env: options.env ?? process.env,
    input: options.input,
    encoding: "utf8",
    maxBuffer: 20 * 1024 * 1024,
  });
  const status = result.status ?? 1;
  const stdout = result.stdout ?? "";
  const stderr = result.stderr ?? (result.error ? String(result.error) : "");
  if (!options.allowFail && status !== 0) {
    const safeArgs = args.map((arg) => redactSensitive(arg)).join(" ");
    const safeDetail = redactSensitive(stderr || stdout);
    throw new Error(`${command} ${safeArgs} failed (${status}): ${safeDetail}`.trim());
  }
  return { status, stdout, stderr };
}

export function runJson<T>(command: string, args: string[], cwd?: string): T {
  const { stdout } = run(command, args, { cwd });
  return JSON.parse(stdout) as T;
}

export function commandExists(command: string): boolean {
  const result = spawnSync("sh", ["-c", 'command -v "$1" >/dev/null 2>&1', "--", command], {
    encoding: "utf8",
  });
  return (result.status ?? 1) === 0;
}

export function encodeProject(repo: string): string {
  return encodeURIComponent(repo);
}
