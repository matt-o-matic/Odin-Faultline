import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import type { DeploymentProfile } from "./deployment-profile.js";
import type { PreparedDeployment } from "./deploy-preflight.js";
import {
  bootstrapArchiveArguments,
  bootstrapControlArguments,
  existingHubArguments,
  gitArchiveArguments,
  releaseInstallArguments,
  remoteClosedInput,
  safeRemoteFailureReason,
  stagePrivateHub,
  type PrivateStageRunner,
  type StageCommandResult,
} from "./private-hub-stage.js";

const releaseId = "d".repeat(40);
const profile = {
  id: "odin-production",
  ssh: { target: "ubuntu@hub.example.com" },
  domain: "faultline.example.com",
} as DeploymentProfile;
const deployment = {
  profileId: profile.id,
  target: profile.ssh.target,
  domain: profile.domain,
  commit: releaseId,
  releaseId,
} as PreparedDeployment;

describe("private Hub staging", () => {
  it("prepares the private host before streaming the immutable release", async () => {
    const runner = new RecordingRunner();
    const result = await stagePrivateHub(profile, deployment, runner);
    expect(result).toEqual({
      releaseId,
      prepared: true,
      releaseInstalled: true,
    });
    expect(runner.archives).toEqual([
      { commit: releaseId, paths: ["deploy/ubuntu"] },
      { commit: releaseId, paths: [] },
    ]);
    expect(runner.calls.map((call) => call.arguments_.slice(-1)[0])).toEqual([
      expect.stringContaining("faultline-existing-hub-v1:prepared"),
      "--initialize",
      "--delay-directory-restore",
      "--apply",
      releaseId,
    ]);
    expect(runner.calls.every((call) =>
      call.arguments_.includes("StrictHostKeyChecking=yes"))).toBe(true);
    expect(runner.calls.every((call) =>
      call.arguments_.includes("--non-interactive"))).toBe(true);
    expect(runner.calls.flatMap((call) => call.arguments_)).not.toContain("apache2ctl");
    expect(runner.calls.flatMap((call) => call.arguments_)).not.toContain("pm2");
  });

  it("attempts exact bootstrap cleanup after a transfer failure", async () => {
    const runner = new RecordingRunner(3);
    await expect(stagePrivateHub(profile, deployment, runner)).rejects.toThrow(
      "Private Hub bootstrap transfer failed. Exit code 9.",
    );
    expect(runner.calls.at(-1)?.arguments_.at(-1)).toBe("--cleanup");
    expect(runner.archives).toHaveLength(1);
  });

  it("skips host provisioning when the managed Hub is already prepared", async () => {
    const runner = new RecordingRunner(undefined, true);
    await expect(stagePrivateHub(profile, deployment, runner)).resolves.toEqual({
      releaseId,
      prepared: true,
      releaseInstalled: true,
    });
    expect(runner.archives).toEqual([
      { commit: releaseId, paths: [] },
    ]);
    expect(runner.calls).toHaveLength(2);
    expect(runner.calls[0]?.arguments_).toEqual(existingHubArguments(profile));
    expect(runner.calls[1]?.arguments_.at(-1)).toBe(releaseId);
  });

  it("rejects profile drift before any archive or SSH call", async () => {
    const runner = new RecordingRunner();
    await expect(stagePrivateHub(
      profile,
      { ...deployment, target: "ubuntu@other.example" },
      runner,
    )).rejects.toThrow("does not match the selected profile");
    expect(runner.archives).toHaveLength(0);
    expect(runner.calls).toHaveLength(0);
  });

  it("keeps every remote command fixed and narrowly scoped", () => {
    expect(bootstrapControlArguments(profile, "--apply")).toEqual([
      "-o", "BatchMode=yes",
      "-o", "StrictHostKeyChecking=yes",
      "-o", "PasswordAuthentication=no",
      "-o", "KbdInteractiveAuthentication=no",
      "--",
      "ubuntu@hub.example.com",
      "sudo", "--non-interactive", "bash", "-s", "--", "--apply",
    ]);
    expect(bootstrapArchiveArguments(profile)).toContain(
      "/tmp/faultline-bootstrap-odin-production",
    );
    expect(existingHubArguments(profile)).toContain(
      "ubuntu@hub.example.com",
    );
    expect(releaseInstallArguments(profile, releaseId).slice(-4)).toEqual([
      "--profile", "odin-production", "--release-id", releaseId,
    ]);
    expect(() => releaseInstallArguments(profile, "main")).toThrow(
      "full lowercase Git commit",
    );
    expect(gitArchiveArguments(releaseId, ["deploy/ubuntu"])).toEqual([
      "-c",
      "core.autocrlf=false",
      "archive",
      "--format=tar",
      releaseId,
      "--",
      "deploy/ubuntu",
    ]);
  });

  it("surfaces only allowlisted remote failure categories", () => {
    expect(safeRemoteFailureReason({
      exitCode: 1,
      stdout: "",
      stderr: "Faultline bootstrap refused: the Ubuntu package manager is busy\nsecret=hidden",
    })).toBe("Faultline bootstrap refused: the Ubuntu package manager is busy");
    expect(safeRemoteFailureReason({
      exitCode: 2,
      stdout: "",
      stderr: "/tmp/script: syntax error near token\nsecret=hidden",
    })).toBe("The versioned remote shell script could not be parsed.");
    expect(safeRemoteFailureReason({
      exitCode: 2,
      stdout: "",
      stderr: "utility: invalid option -- x\nsecret=hidden",
    })).toBe("A remote host command rejected a required option.");
    expect(safeRemoteFailureReason({
      exitCode: 9,
      stdout: "",
      stderr: "secret=hidden",
    })).toBeUndefined();
  });

  it("lets the remote exit status decide expected early stdin closure", () => {
    expect(remoteClosedInput(Object.assign(
      new Error("write EOF"),
      { code: "EOF" },
    ))).toBe(true);
    expect(remoteClosedInput(Object.assign(
      new Error("broken pipe"),
      { code: "EPIPE" },
    ))).toBe(true);
    expect(remoteClosedInput(Object.assign(
      new Error("connection reset"),
      { code: "ECONNRESET" },
    ))).toBe(false);
  });

  it("uses a fixed marked remote bootstrap target with exact cleanup", async () => {
    const script = await readFile(
      "deploy/ubuntu/remote-bootstrap-target.sh",
      "utf8",
    );
    expect(script).toContain(
      'readonly TARGET="/tmp/faultline-bootstrap-odin-production"',
    );
    expect(script).toContain('readonly MARKER="${TARGET}/.faultline-bootstrap"');
    expect(script).toContain('rm -rf --one-file-system -- "${TARGET}"');
    expect(script).toContain(
      'bash "${bootstrap}" --prepare-private --profile "${PROFILE_ID}"',
    );
    expect(script).toContain("lib/host-preflight.sh");
    expect(script).toContain("lib/packages.sh");
    expect(script).not.toContain("find \"${TARGET}/deploy/ubuntu\" -type f");
    expect(script).not.toContain("apache2ctl");
    expect(script).not.toMatch(/\bpm2\b/u);
  });
});

class RecordingRunner implements PrivateStageRunner {
  readonly archives: Array<{ commit: string; paths: readonly string[] }> = [];
  readonly calls: Array<{
    arguments_: readonly string[];
    input: Buffer;
    timeoutMs: number;
  }> = [];

  constructor(
    private readonly failureCall?: number,
    private readonly existingHub = false,
  ) {}

  async gitArchive(commit: string, paths: readonly string[]): Promise<Buffer> {
    this.archives.push({ commit, paths: [...paths] });
    return Buffer.from(paths.length ? "bootstrap-archive" : "release-archive");
  }

  async ssh(
    arguments_: readonly string[],
    input: Buffer,
    timeoutMs: number,
  ): Promise<StageCommandResult> {
    this.calls.push({ arguments_: [...arguments_], input, timeoutMs });
    if (this.calls.length === this.failureCall) {
      return { exitCode: 9, stdout: "", stderr: "sensitive remote detail" };
    }
    const last = arguments_.at(-1);
    if (typeof last === "string"
      && last.includes("faultline-existing-hub-v1:prepared")) {
      return this.existingHub
        ? marker("faultline-existing-hub-v1:prepared")
        : { exitCode: 1, stdout: "", stderr: "" };
    }
    if (last === "--initialize") {
      return marker("faultline-bootstrap-target-v1:initialized");
    }
    if (last === "--apply") {
      return marker("faultline-bootstrap-target-v1:prepared");
    }
    if (last === "--cleanup") {
      return marker("faultline-bootstrap-target-v1:clean");
    }
    if (last === releaseId) {
      return marker(`Faultline release ${releaseId} installed.`);
    }
    return marker("");
  }
}

function marker(stdout: string): StageCommandResult {
  return { exitCode: 0, stdout, stderr: "" };
}
