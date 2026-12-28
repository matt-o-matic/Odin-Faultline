import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const require = createRequire(import.meta.url);

export interface CommandResult {
  stdout: string;
  stderr: string;
}

export type CommandRunner = typeof runCommand;

export async function runCommand(
  command: string,
  args: string[],
  options: { cwd?: string; timeoutMs?: number; maxBuffer?: number; signal?: AbortSignal; env?: NodeJS.ProcessEnv } = {},
): Promise<CommandResult> {
  const invocation = resolveCommandInvocation(command, args);
  const result = await execFileAsync(invocation.executable, invocation.args, {
    cwd: options.cwd,
    timeout: options.timeoutMs ?? 10 * 60_000,
    maxBuffer: options.maxBuffer ?? 20 * 1024 * 1024,
    windowsHide: true,
    signal: options.signal,
    env: options.env ? { ...process.env, ...options.env } : undefined,
  });
  return { stdout: result.stdout, stderr: result.stderr };
}

export function resolveCommandInvocation(command: string, args: string[]): { executable: string; args: string[] } {
  if (process.platform !== "win32") return { executable: command, args };
  if (command === "pm2") {
    return { executable: process.execPath, args: [require.resolve("pm2/bin/pm2"), ...args] };
  }
  if (command === "npm" || command === "npx") {
    const cliName = command === "npm" ? "npm-cli.js" : "npx-cli.js";
    const cliPath = join(dirname(process.execPath), "node_modules", "npm", "bin", cliName);
    return { executable: process.execPath, args: [cliPath, ...args] };
  }
  if (command === "gh") {
    const candidates = [
      process.env.GH_PATH,
      join(process.env.ProgramFiles ?? "C:\\Program Files", "GitHub CLI", "gh.exe"),
      join(process.env["ProgramFiles(x86)"] ?? "C:\\Program Files (x86)", "GitHub CLI", "gh.exe"),
    ].filter((candidate): candidate is string => Boolean(candidate));
    const executable = candidates.find((candidate) => existsSync(candidate));
    if (executable) return { executable, args };
  }
  return { executable: command, args };
}
