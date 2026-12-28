import { stripVTControlCharacters } from "node:util";
import { copyFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  MAX_INVESTIGATION_FEEDBACK_BYTES,
  redactCredentials,
  truncateUtf8Bytes,
  type RepositoryPolicy,
  type VerificationCommand,
  type VerificationCommandResult,
  type VerificationResult,
  type WorktreeFile,
  type WorktreeManifest,
} from "@faultline/contracts";
import { runCommand } from "./process.js";

export class VerificationFailure extends Error {
  constructor(message: string, readonly result: VerificationResult) {
    super(message);
    this.name = "VerificationFailure";
  }
}

export async function captureWorktreeManifest(
  workingDirectory: string,
  baselineRevision = "HEAD",
  preexistingFiles: WorktreeFile[] = [],
): Promise<WorktreeManifest> {
  const [tracked, untracked, summary] = await Promise.all([
    runCommand("git", [
      "diff",
      "--name-status",
      "-z",
      baselineRevision,
    ], { cwd: workingDirectory }),
    runCommand("git", ["ls-files", "--others", "--exclude-standard", "-z"], { cwd: workingDirectory }),
    runCommand("git", ["diff", "--stat", baselineRevision], {
      cwd: workingDirectory,
    }),
  ]);
  const files = parseNameStatus(tracked.stdout);
  for (const path of untracked.stdout.split("\0").filter(Boolean)) {
    if (!files.some((file) => file.path === path)) files.push({ path, state: "untracked" });
  }
  files.sort((left, right) => left.path.localeCompare(right.path));
  return {
    capturedAt: new Date().toISOString(),
    files,
    preexistingFiles,
    diffSummary: summary.stdout.trim() || `${files.length} untracked file${files.length === 1 ? "" : "s"}`,
  };
}

export async function captureWorktreePatch(
  workingDirectory: string,
  baselineRevision: string,
  manifest: WorktreeManifest,
): Promise<string> {
  const untracked = manifest.files
    .filter((file) => file.state === "untracked")
    .map((file) => file.path);
  const temporaryRoot = untracked.length
    ? await mkdtemp(join(tmpdir(), "faultline-patch-index-"))
    : undefined;
  try {
    const env = temporaryRoot
      ? { GIT_INDEX_FILE: join(temporaryRoot, "index") }
      : undefined;
    if (env) {
      const index = await runCommand("git", ["rev-parse", "--git-path", "index"], {
        cwd: workingDirectory,
      });
      await copyFile(resolve(workingDirectory, index.stdout.trim()), env.GIT_INDEX_FILE);
      // Include new files without changing the manifest on approval resume.
      for (let offset = 0; offset < untracked.length; offset += 100) {
        await runCommand("git", ["add", "-N", "--", ...untracked.slice(offset, offset + 100)], {
          cwd: workingDirectory,
          env,
        });
      }
    }
    return (await runCommand("git", ["diff", "--binary", baselineRevision], {
      cwd: workingDirectory,
      maxBuffer: 10 * 1024 * 1024,
      env,
    })).stdout;
  } finally {
    if (temporaryRoot) await rm(temporaryRoot, { recursive: true, force: true });
  }
}

export async function verifyChange(
  policy: RepositoryPolicy,
  manifest: WorktreeManifest,
  workingDirectory: string,
  signal?: AbortSignal,
): Promise<VerificationResult> {
  const selection = selectVerification(policy, manifest.files.map((file) => file.path));
  const reportedCommands = selection.commands.map(safeCommand);
  const startedAt = new Date().toISOString();
  const commandResults: VerificationCommandResult[] = [];
  for (const selectedCommand of selection.commands) {
    const [command, ...args] = selectedCommand;
    signal?.throwIfAborted();
    const commandStartedAt = new Date().toISOString();
    try {
      const output = await runCommand(command!, args, {
        cwd: workingDirectory,
        timeoutMs: 20 * 60_000,
        signal,
      });
      commandResults.push({
        command: safeCommand(selectedCommand),
        startedAt: commandStartedAt,
        completedAt: new Date().toISOString(),
        passed: true,
        stdout: safeOutput(output.stdout),
        stderr: safeOutput(output.stderr),
      });
    } catch (error) {
      const failure = safeCommandFailure(error);
      commandResults.push({
        command: safeCommand(selectedCommand),
        startedAt: commandStartedAt,
        completedAt: new Date().toISOString(),
        passed: false,
        stdout: safeErrorOutput(error, "stdout"),
        stderr: safeErrorOutput(error, "stderr"),
        failure,
      });
      const result: VerificationResult = {
        tier: selection.tier,
        commands: reportedCommands,
        commandResults,
        startedAt,
        completedAt: new Date().toISOString(),
        passed: false,
        summary: truncateUtf8Bytes(
          `${selection.tier} verification failed at command ${commandResults.length} of ${selection.commands.length}: ${failure}`,
          MAX_INVESTIGATION_FEEDBACK_BYTES,
        ),
      };
      throw new VerificationFailure(result.summary, result);
    }
  }
  return {
    tier: selection.tier,
    commands: reportedCommands,
    commandResults,
    startedAt,
    completedAt: new Date().toISOString(),
    passed: true,
    summary: commandResults.length
      ? `${selection.tier} verification passed: ${commandResults.map(
          (result) => displayCommand(result.command),
        ).join("; ")}`
      : "No independent verification commands are configured; continuing with the model's reported verification.",
  };
}

export function selectVerification(
  policy: RepositoryPolicy,
  changedPaths: string[],
): { tier: VerificationResult["tier"]; commands: VerificationCommand[] } {
  const legacyFullSuite = policy.verification.fullSuite.length ? policy.verification.fullSuite : policy.testCommands;
  const focused = policy.verification.focused
    .filter((mapping) => changedPaths.some((path) =>
      mapping.paths.some((pattern) => globMatches(pattern, path))))
    .flatMap((mapping) => mapping.commands);
  if (focused.length) {
    return { tier: "focused", commands: uniqueCommands(focused) };
  }
  if (legacyFullSuite.length) {
    return {
      tier: "full-suite",
      commands: uniqueCommands(legacyFullSuite),
    };
  }
  return { tier: "configured", commands: [] };
}

export function parseNameStatus(value: string): WorktreeFile[] {
  const parts = value.split("\0").filter(Boolean);
  const files: WorktreeFile[] = [];
  for (let index = 0; index < parts.length;) {
    const code = parts[index++]!;
    const firstPath = parts[index++];
    if (!firstPath) break;
    if (code.startsWith("R") || code.startsWith("C")) {
      const destination = parts[index++];
      if (destination) files.push({ path: destination, state: "renamed" });
      continue;
    }
    files.push({ path: firstPath, state: fileState(code) });
  }
  return files;
}

function fileState(code: string): WorktreeFile["state"] {
  if (code.includes("A")) return "added";
  if (code.includes("D")) return "deleted";
  return "modified";
}

function globMatches(pattern: string, path: string): boolean {
  const escaped = pattern.replace(/\\/g, "/").replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*\*/g, "\u0000").replace(/\*/g, "[^/]*").replace(/\?/g, "[^/]").replace(/\u0000/g, ".*");
  return new RegExp(`^${escaped}$`, process.platform === "win32" ? "i" : "").test(path.replace(/\\/g, "/"));
}

function uniqueCommands(commands: VerificationCommand[]): VerificationCommand[] {
  const unique = new Map<string, VerificationCommand>();
  for (const command of commands) unique.set(JSON.stringify(command), command);
  return [...unique.values()];
}

function safeCommandFailure(error: unknown): string {
  if (!(error instanceof Error)) return "Verification command failed.";
  return truncateUtf8Bytes(
    redactCredentials(stripVTControlCharacters(error.message)),
    MAX_INVESTIGATION_FEEDBACK_BYTES,
  );
}

function safeErrorOutput(
  error: unknown,
  property: "stdout" | "stderr",
): string {
  if (typeof error !== "object" || error === null) return "";
  return safeOutput((error as Record<string, unknown>)[property]);
}

function safeOutput(value: unknown): string {
  const text = Buffer.isBuffer(value)
    ? value.toString("utf8")
    : typeof value === "string"
      ? value
      : "";
  return redactCredentials(stripVTControlCharacters(text))
    .replace(/\0/g, "\uFFFD")
    .slice(0, 100_000);
}

function displayCommand(command: VerificationCommand): string {
  return redactCredentials(JSON.stringify(command)).slice(0, 2_000);
}

function safeCommand(command: VerificationCommand): VerificationCommand {
  return command.map((part) => redactCredentials(part).slice(0, 4_096)) as
    VerificationCommand;
}
