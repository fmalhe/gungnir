import { spawnSync } from "node:child_process";

export interface RunResult {
  status: number;
  stdout: string;
  stderr: string;
}

export function run(
  command: string,
  args: string[],
  options: { cwd?: string; env?: NodeJS.ProcessEnv; allowFail?: boolean } = {},
): RunResult {
  const result = spawnSync(command, args, {
    cwd: options.cwd,
    env: options.env ?? process.env,
    encoding: "utf8",
    maxBuffer: 20 * 1024 * 1024,
  });
  const status = result.status ?? 1;
  const stdout = result.stdout ?? "";
  const stderr = result.stderr ?? (result.error ? String(result.error) : "");
  if (!options.allowFail && status !== 0) {
    throw new Error(
      `${command} ${args.join(" ")} failed (${status}): ${stderr || stdout}`.trim(),
    );
  }
  return { status, stdout, stderr };
}

export function runJson<T>(command: string, args: string[], cwd?: string): T {
  const { stdout } = run(command, args, { cwd });
  return JSON.parse(stdout) as T;
}

export function commandExists(command: string): boolean {
  const result = spawnSync("sh", ["-c", `command -v ${command}`], { encoding: "utf8" });
  return (result.status ?? 1) === 0;
}

export function encodeProject(repo: string): string {
  return encodeURIComponent(repo);
}
