import { spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import type { DeploymentProfile } from "./deployment-profile.js";
import type { PreparedDeployment } from "./deploy-preflight.js";

const maximumArchiveBytes = 256 * 1024 * 1024;
const maximumOutputBytes = 2 * 1024 * 1024;

export interface PrivateStageRunner {
  gitArchive(
    commit: string,
    paths: readonly string[],
  ): Promise<Buffer>;
  ssh(
    arguments_: readonly string[],
    input: Buffer,
    timeoutMs: number,
  ): Promise<StageCommandResult>;
}

export interface StageCommandResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export interface PrivateStageResult {
  releaseId: string;
  prepared: true;
  releaseInstalled: true;
}

export async function stagePrivateHub(
  profile: DeploymentProfile,
  deployment: PreparedDeployment,
  runner: PrivateStageRunner = new GitSshPrivateStageRunner(),
): Promise<PrivateStageResult> {
  assertPreparedProfile(profile, deployment);
  const existingHost = await runner.ssh(
    existingHubArguments(profile),
    Buffer.alloc(0),
    0,
  );
  if (
    existingHost.exitCode !== 0
    || !existingHost.stdout.includes("faultline-existing-hub-v1:prepared")
  ) {
    const targetScript = await readFile(
      "deploy/ubuntu/remote-bootstrap-target.sh",
    );
    const bootstrapArchive = await runner.gitArchive(
      deployment.commit,
      ["deploy/ubuntu"],
    );

    await requireRemoteMarker(
      runner,
      bootstrapControlArguments(profile, "--initialize"),
      targetScript,
      0,
      "faultline-bootstrap-target-v1:initialized",
      "Private Hub bootstrap initialization failed.",
    );
    try {
      await requireRemoteSuccess(
        runner,
        bootstrapArchiveArguments(profile),
        bootstrapArchive,
        60_000,
        "Private Hub bootstrap transfer failed.",
      );
      await requireRemoteMarker(
        runner,
        bootstrapControlArguments(profile, "--apply"),
        targetScript,
        15 * 60_000,
        "faultline-bootstrap-target-v1:prepared",
        "Private Hub preparation failed.",
      );
    } catch (error) {
      await bestEffortBootstrapCleanup(profile, runner, targetScript);
      throw error;
    }
  }

  const releaseArchive = await runner.gitArchive(deployment.commit, []);
  const release = await requireRemoteSuccess(
    runner,
    releaseInstallArguments(profile, deployment.releaseId),
    releaseArchive,
    10 * 60_000,
    "Private Hub release installation failed.",
  );
  const installed = `Faultline release ${deployment.releaseId} installed.`;
  const existing = `Faultline release ${deployment.releaseId} is already installed.`;
  if (!release.stdout.includes(installed) && !release.stdout.includes(existing)) {
    throw new Error("Private Hub release installation returned incomplete output.");
  }
  return {
    releaseId: deployment.releaseId,
    prepared: true,
    releaseInstalled: true,
  };
}

export function existingHubArguments(
  profile: DeploymentProfile,
): readonly string[] {
  return [
    ...strictSshPrefix(profile),
    "sudo",
    "--non-interactive",
    "bash",
    "-c",
    [
      "set -euo pipefail",
      "test -f /etc/faultline/runtime.active",
      "test ! -L /etc/faultline/runtime.active",
      "grep -Eq '^faultline-runtime-v1:[a-f0-9]{40}$' /etc/faultline/runtime.active",
      "test -x /opt/faultline/bin/install-release.sh",
      "test -x /opt/faultline/bin/configure-and-start.sh",
      "printf 'faultline-existing-hub-v1:prepared\\n'",
    ].join("; "),
  ];
}

export function bootstrapControlArguments(
  profile: DeploymentProfile,
  operation: "--initialize" | "--apply" | "--cleanup",
): readonly string[] {
  return [
    ...strictSshPrefix(profile),
    "sudo",
    "--non-interactive",
    "bash",
    "-s",
    "--",
    operation,
  ];
}

export function bootstrapArchiveArguments(
  profile: DeploymentProfile,
): readonly string[] {
  return [
    ...strictSshPrefix(profile),
    "sudo",
    "--non-interactive",
    "tar",
    "--extract",
    "--file",
    "-",
    "--directory",
    "/tmp/faultline-bootstrap-odin-production",
    "--no-same-owner",
    "--no-same-permissions",
    "--delay-directory-restore",
  ];
}

export function releaseInstallArguments(
  profile: DeploymentProfile,
  releaseId: string,
): readonly string[] {
  assertReleaseId(releaseId);
  return [
    ...strictSshPrefix(profile),
    "sudo",
    "--non-interactive",
    "/opt/faultline/bin/install-release.sh",
    "--profile",
    "odin-production",
    "--release-id",
    releaseId,
  ];
}

export function gitArchiveArguments(
  commit: string,
  paths: readonly string[],
): readonly string[] {
  assertReleaseId(commit);
  const arguments_ = [
    "-c",
    "core.autocrlf=false",
    "archive",
    "--format=tar",
    commit,
  ];
  if (paths.length) arguments_.push("--", ...paths);
  return arguments_;
}

function strictSshPrefix(profile: DeploymentProfile): readonly string[] {
  return [
    "-o", "BatchMode=yes",
    "-o", "StrictHostKeyChecking=yes",
    "-o", "PasswordAuthentication=no",
    "-o", "KbdInteractiveAuthentication=no",
    "--",
    profile.ssh.target,
  ];
}

async function requireRemoteMarker(
  runner: PrivateStageRunner,
  arguments_: readonly string[],
  input: Buffer,
  timeoutMs: number,
  marker: string,
  failure: string,
): Promise<void> {
  const result = await requireRemoteSuccess(
    runner,
    arguments_,
    input,
    timeoutMs,
    failure,
  );
  if (!result.stdout.includes(marker)) {
    throw new Error(`${failure} The remote response was incomplete.`);
  }
}

async function requireRemoteSuccess(
  runner: PrivateStageRunner,
  arguments_: readonly string[],
  input: Buffer,
  timeoutMs: number,
  failure: string,
): Promise<StageCommandResult> {
  const result = await runner.ssh(arguments_, input, timeoutMs);
  if (result.exitCode !== 0) {
    const reason = safeRemoteFailureReason(result);
    throw new Error(
      `${failure} Exit code ${result.exitCode}.${reason ? ` ${reason}` : ""}`,
    );
  }
  return result;
}

export function safeRemoteFailureReason(
  result: StageCommandResult,
): string | undefined {
  const lines = `${result.stdout}\n${result.stderr}`.split(/\r?\n/u);
  for (const line of lines) {
    const match = /^(Faultline (?:remote bootstrap|bootstrap|release installation) refused: [A-Za-z0-9 .():/-]{1,180})$/u
      .exec(line.trim());
    if (match?.[1]) return match[1];
  }
  const combined = lines.join("\n").toLowerCase();
  if (combined.includes("syntax error")
    || combined.includes("conditional binary operator expected")) {
    return "The versioned remote shell script could not be parsed.";
  }
  if (combined.includes("invalid option")
    || combined.includes("unrecognized option")
    || combined.includes("unknown option")) {
    return "A remote host command rejected a required option.";
  }
  if (combined.includes("sudo:")) {
    return "Noninteractive remote privilege execution failed.";
  }
  if (combined.includes("e: ") || combined.includes("apt-get")) {
    return "The Ubuntu package operation failed.";
  }
  return undefined;
}

async function bestEffortBootstrapCleanup(
  profile: DeploymentProfile,
  runner: PrivateStageRunner,
  targetScript: Buffer,
): Promise<void> {
  try {
    await runner.ssh(
      bootstrapControlArguments(profile, "--cleanup"),
      targetScript,
      0,
    );
  } catch {
    // A marked, fixed-path remainder is safe and a later initialize retries cleanup.
  }
}

function assertPreparedProfile(
  profile: DeploymentProfile,
  deployment: PreparedDeployment,
): void {
  if (
    deployment.profileId !== profile.id
    || deployment.target !== profile.ssh.target
    || deployment.domain !== profile.domain
  ) {
    throw new Error("The prepared deployment does not match the selected profile.");
  }
  assertReleaseId(deployment.commit);
  assertReleaseId(deployment.releaseId);
  if (deployment.commit !== deployment.releaseId) {
    throw new Error("The private release must equal the prepared immutable commit.");
  }
}

function assertReleaseId(value: string): void {
  if (!/^[a-f0-9]{40}$/u.test(value)) {
    throw new Error("Private Hub staging requires a full lowercase Git commit.");
  }
}

class GitSshPrivateStageRunner implements PrivateStageRunner {
  async gitArchive(
    commit: string,
    paths: readonly string[],
  ): Promise<Buffer> {
    const result = await runBinary(
      "git",
      gitArchiveArguments(commit, paths),
      undefined,
      60_000,
      maximumArchiveBytes,
    );
    if (result.exitCode !== 0) {
      throw new Error("The immutable local Git archive could not be created.");
    }
    return result.stdout;
  }

  async ssh(
    arguments_: readonly string[],
    input: Buffer,
    timeoutMs: number,
  ): Promise<StageCommandResult> {
    const result = await runBinary(
      "ssh",
      arguments_,
      input,
      timeoutMs,
      maximumOutputBytes,
    );
    return {
      exitCode: result.exitCode,
      stdout: result.stdout.toString("utf8"),
      stderr: result.stderr.toString("utf8"),
    };
  }
}

interface BinaryResult {
  exitCode: number;
  stdout: Buffer;
  stderr: Buffer;
}

function runBinary(
  command: "git" | "ssh",
  arguments_: readonly string[],
  input: Buffer | undefined,
  timeoutMs: number,
  maximumBytes: number,
): Promise<BinaryResult> {
  return new Promise((resolveRun, rejectRun) => {
    const child = spawn(command, [...arguments_], {
      cwd: process.cwd(),
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    let outputBytes = 0;
    const timeout = timeoutMs === 0 ? undefined : setTimeout(() => {
      child.kill();
      rejectRun(new Error(`${command} timed out during private Hub staging.`));
    }, timeoutMs);
    const append = (target: Buffer[], chunk: Buffer): void => {
      outputBytes += chunk.length;
      if (outputBytes > maximumBytes) {
        child.kill();
        clearTimeout(timeout);
        rejectRun(new Error(`${command} exceeded the private staging output limit.`));
        return;
      }
      target.push(chunk);
    };
    child.stdout.on("data", (chunk: Buffer) => append(stdout, chunk));
    child.stderr.on("data", (chunk: Buffer) => append(stderr, chunk));
    child.stdin.on("error", (error: NodeJS.ErrnoException) => {
      if (remoteClosedInput(error)) return;
      clearTimeout(timeout);
      rejectRun(error);
    });
    child.once("error", (error) => {
      clearTimeout(timeout);
      rejectRun(error);
    });
    child.once("exit", (code) => {
      clearTimeout(timeout);
      resolveRun({
        exitCode: code ?? 1,
        stdout: Buffer.concat(stdout),
        stderr: Buffer.concat(stderr),
      });
    });
    child.stdin.end(input);
  });
}

export function remoteClosedInput(
  error: NodeJS.ErrnoException,
): boolean {
  return error.code === "EPIPE" || error.code === "EOF";
}
