import { describe, expect, it, vi } from "vitest";
import { loadDeploymentProfile } from "./deployment-profile.js";
import {
  fixedSshInvocation,
  prepareDeployment,
  type LocalCommandRunner,
} from "./deploy-preflight.js";

const commit = "a".repeat(40);

describe("deployment preflight", () => {
  it("rejects request injection before invoking even the local Git runner", async () => {
    const profile = await loadDeploymentProfile("odin-production");
    const runner = fakeRunner([]);
    await expect(prepareDeployment(profile, {
      host: "ubuntu@hub.example.com;whoami",
      domain: profile.domain,
      ref: commit,
    }, runner)).rejects.toThrow(/SSH target is not approved/i);
    await expect(prepareDeployment(profile, {
      host: profile.ssh.target,
      domain: "faultline.example.com.evil.example",
      ref: commit,
    }, runner)).rejects.toThrow(/domain is not approved/i);
    await expect(prepareDeployment(profile, {
      host: profile.ssh.target,
      domain: profile.domain,
      ref: "main",
    }, runner)).rejects.toThrow(/full immutable/i);
    expect(runner.run).not.toHaveBeenCalled();
  });

  it("rejects dirty and mismatched source state", async () => {
    const profile = await loadDeploymentProfile("odin-production");
    await expect(prepareDeployment(profile, request(profile), fakeRunner([
      { stdout: " M package.json\n", stderr: "" },
    ]))).rejects.toThrow(/clean source worktree/i);
    await expect(prepareDeployment(profile, request(profile), fakeRunner([
      { stdout: "", stderr: "" },
      { stdout: `${"b".repeat(40)}\n`, stderr: "" },
    ]))).rejects.toThrow(/equal the checked-out HEAD/i);
  });

  it("produces one fixed host-key-validating SSH plan after clean commit proof", async () => {
    const profile = await loadDeploymentProfile("odin-production");
    const runner = fakeRunner([
      { stdout: "", stderr: "" },
      { stdout: `${commit}\n`, stderr: "" },
      { stdout: `${commit}\n`, stderr: "" },
    ]);
    const prepared = await prepareDeployment(profile, request(profile), runner);
    expect(prepared).toMatchObject({
      profileId: "odin-production",
      target: "ubuntu@hub.example.com",
      domain: "faultline.example.com",
      commit,
      database: { name: "faultline", role: "faultline" },
    });
    expect(prepared.ssh).toEqual({
      command: "ssh",
      arguments: [
        "-o", "BatchMode=yes",
        "-o", "StrictHostKeyChecking=yes",
        "-o", "PasswordAuthentication=no",
        "-o", "KbdInteractiveAuthentication=no",
        "--",
        "ubuntu@hub.example.com",
        "sudo",
        "--non-interactive",
        "/opt/faultline/bin/update.sh",
        "--release-id",
        commit,
      ],
    });
    expect(runner.run).toHaveBeenCalledTimes(3);
  });

  it("never accepts a caller-controlled release argument", async () => {
    const profile = await loadDeploymentProfile("odin-production");
    expect(() => fixedSshInvocation(profile, `${commit};shutdown`))
      .toThrow(/full immutable/i);
  });
});

function request(profile: Awaited<ReturnType<typeof loadDeploymentProfile>>) {
  return {
    host: profile.ssh.target,
    domain: profile.domain,
    ref: commit,
  };
}

function fakeRunner(results: { stdout: string; stderr: string }[]) {
  const run = vi.fn(async () => {
    const result = results.shift();
    if (!result) throw new Error("Unexpected command.");
    return result;
  });
  return { run } satisfies LocalCommandRunner;
}
