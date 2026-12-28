import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { DeploymentProfile } from "./deployment-profile.js";

const executeFile = promisify(execFile);
const fullCommitPattern = /^[a-f0-9]{40}$/u;

export interface DeploymentRequest {
  host: string;
  domain: string;
  ref: string;
}

export interface CommandResult {
  stdout: string;
  stderr: string;
}

export interface LocalCommandRunner {
  run(command: string, arguments_: readonly string[]): Promise<CommandResult>;
}

export interface PreparedDeployment {
  profileId: string;
  target: string;
  domain: string;
  publicOrigin: string;
  commit: string;
  releaseId: string;
  database: {
    name: string;
    role: string;
  };
  remote: {
    applicationRoot: string;
    releaseRoot: string;
    stagingRoot: string;
    dataRoot: string;
    configurationRoot: string;
    backupRoot: string;
  };
  ssh: {
    command: "ssh";
    arguments: readonly string[];
  };
}

export async function prepareDeployment(
  profile: DeploymentProfile,
  request: DeploymentRequest,
  runner: LocalCommandRunner = new GitCommandRunner(),
): Promise<PreparedDeployment> {
  assertRequestMatchesProfile(profile, request);
  const commit = normalizedCommit(request.ref);
  const status = await runner.run(
    "git",
    ["status", "--porcelain=v1", "--untracked-files=normal"],
  );
  if (status.stdout.trim()) {
    throw new Error("Deployment requires a clean source worktree.");
  }
  const head = normalizedCommit((await runner.run(
    "git",
    ["rev-parse", "--verify", "HEAD^{commit}"],
  )).stdout.trim());
  if (head !== commit) {
    throw new Error("The selected immutable commit must equal the checked-out HEAD.");
  }
  const selected = normalizedCommit((await runner.run(
    "git",
    ["rev-parse", "--verify", `${commit}^{commit}`],
  )).stdout.trim());
  if (selected !== commit) {
    throw new Error("Git resolved the selected commit to an unexpected object.");
  }
  return {
    profileId: profile.id,
    target: profile.ssh.target,
    domain: profile.domain,
    publicOrigin: profile.publicOrigin,
    commit,
    releaseId: commit,
    database: { ...profile.database },
    remote: {
      applicationRoot: profile.paths.applicationRoot,
      releaseRoot: profile.paths.releaseRoot,
      stagingRoot: profile.paths.stagingRoot,
      dataRoot: profile.paths.dataRoot,
      configurationRoot: profile.paths.configurationRoot,
      backupRoot: profile.paths.backupRoot,
    },
    ssh: fixedSshInvocation(profile, commit),
  };
}

export function assertRequestMatchesProfile(
  profile: DeploymentProfile,
  request: DeploymentRequest,
): void {
  if (request.host !== profile.ssh.target) {
    throw new Error("The requested SSH target is not approved by the profile.");
  }
  if (request.domain !== profile.domain) {
    throw new Error("The requested public domain is not approved by the profile.");
  }
  normalizedCommit(request.ref);
}

export function fixedSshInvocation(
  profile: DeploymentProfile,
  releaseId: string,
): PreparedDeployment["ssh"] {
  const safeRelease = normalizedCommit(releaseId);
  return {
    command: "ssh",
    arguments: [
      "-o", "BatchMode=yes",
      "-o", "StrictHostKeyChecking=yes",
      "-o", "PasswordAuthentication=no",
      "-o", "KbdInteractiveAuthentication=no",
      "--",
      profile.ssh.target,
      "sudo",
      "--non-interactive",
      profile.paths.remoteUpdater,
      "--release-id",
      safeRelease,
    ],
  };
}

export class GitCommandRunner implements LocalCommandRunner {
  async run(
    command: string,
    arguments_: readonly string[],
  ): Promise<CommandResult> {
    if (command !== "git") {
      throw new Error("Deployment preflight permits only local Git inspection.");
    }
    const result = await executeFile(command, [...arguments_], {
      cwd: process.cwd(),
      env: {
        PATH: process.env.PATH,
        Path: process.env.Path,
        PATHEXT: process.env.PATHEXT,
        SystemRoot: process.env.SystemRoot,
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_TERMINAL_PROMPT: "0",
      },
      timeout: 15_000,
      maxBuffer: 1024 * 1024,
      windowsHide: true,
    });
    return { stdout: result.stdout, stderr: result.stderr };
  }
}

function normalizedCommit(value: string): string {
  const commit = value.trim().toLowerCase();
  if (!fullCommitPattern.test(commit)) {
    throw new Error("Deployment ref must be a full immutable 40-character commit.");
  }
  return commit;
}
