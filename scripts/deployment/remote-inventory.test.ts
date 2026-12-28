import { describe, expect, it, vi } from "vitest";
import { loadDeploymentProfile } from "./deployment-profile.js";
import {
  inventoryRemoteHub,
  inventorySshArguments,
  type RemoteInventoryRunner,
} from "./remote-inventory.js";

describe("read-only remote Hub inventory", () => {
  it("rejects a different target before invoking a remote runner", async () => {
    const runner: RemoteInventoryRunner = { run: vi.fn() };
    const profile = await loadDeploymentProfile("odin-production");
    await expect(inventoryRemoteHub(profile, {
      host: "root@hub.example.com",
      domain: profile.domain,
    }, runner)).rejects.toThrow("SSH target is not approved");
    expect(runner.run).not.toHaveBeenCalled();
  });

  it("uses strict SSH and streams only the versioned inventory", async () => {
    const profile = await loadDeploymentProfile("odin-production");
    const runner: RemoteInventoryRunner = {
      run: vi.fn(async (_command, _arguments, input) => ({
        exitCode: 0,
        stdout: [
          "faultline-inventory-v1:begin",
          "profile=odin-production",
          "faultline-inventory-v1:end",
          "",
        ].join("\n"),
        stderr: "",
        input,
      })),
    };
    await expect(inventoryRemoteHub(profile, {
      host: profile.ssh.target,
      domain: profile.domain,
    }, runner)).resolves.toContain("profile=odin-production");
    expect(runner.run).toHaveBeenCalledWith(
      "ssh",
      inventorySshArguments(profile),
      expect.stringContaining("section=pm2-processes"),
    );
    expect(inventorySshArguments(profile)).toContain("StrictHostKeyChecking=yes");
    expect(inventorySshArguments(profile)).not.toContain("bash -c");
  });

  it("rejects truncated output", async () => {
    const profile = await loadDeploymentProfile("odin-production");
    const runner: RemoteInventoryRunner = {
      run: async () => ({
        exitCode: 0,
        stdout: "faultline-inventory-v1:begin\n",
        stderr: "",
      }),
    };
    await expect(inventoryRemoteHub(profile, {
      host: profile.ssh.target,
      domain: profile.domain,
    }, runner)).rejects.toThrow("incomplete report");
  });
});
