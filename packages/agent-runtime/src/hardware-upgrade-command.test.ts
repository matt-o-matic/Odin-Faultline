import { describe, expect, it, vi } from "vitest";
import { AgentInventorySchema } from "@faultline/contracts";
import { enableEndpointHardware } from "./hardware-upgrade-command.js";

const input = { operationId: "hwu_fixture", deviceId: "dvc_fixture" };
function fixture(os = "macos") {
  const events: string[] = [];
  const runtime = {
    inventory: () => AgentInventorySchema.parse({
      id: "dev_fixture", organizationId: "org_fixture", deviceId: "dvc_fixture",
      type: "developer", displayName: "Fixture Mac", status: "active",
      platform: { os, architecture: "arm64", version: "fixture" },
      enrolledAt: new Date().toISOString(), capabilities: [],
    }),
    upgradeHardwareKey: vi.fn(async () => { events.push("upgraded"); return true; }),
    credentialProtection: () => ({ kind: "macos-secure-enclave" as const, degraded: false, detail: "Fixture hardware key" }),
  };
  const publish = vi.fn(async () => { events.push("published"); });
  return { runtime, publish, events };
}

describe("endpoint hardware command", () => {
  it("publishes the actual key protection before reporting success", async () => {
    const value = fixture();
    expect(await enableEndpointHardware(value.runtime, input, value.publish)).toMatchObject({
      state: "succeeded", result: { ...input, hardwareBacked: true, provider: "macos_secure_enclave" },
    });
    expect(value.events).toEqual(["upgraded", "published"]);
  });

  it.each([
    { os: "linux", deviceId: input.deviceId },
    { os: "windows", deviceId: input.deviceId },
    { os: "macos", deviceId: "dvc_other" },
  ])("rejects a $os command for $deviceId before rotating any key", async ({ os, deviceId }) => {
    const value = fixture(os);
    expect((await enableEndpointHardware(value.runtime, { ...input, deviceId }, value.publish)).state).toBe("rejected");
    expect(value.runtime.upgradeHardwareKey).not.toHaveBeenCalled();
    expect(value.publish).not.toHaveBeenCalled();
  });

  it("does not report success when the latest status cannot be published", async () => {
    const value = fixture();
    value.publish.mockRejectedValue(new Error("Fixture publication failure"));
    await expect(enableEndpointHardware(value.runtime, input, value.publish)).rejects.toThrow("publication failure");
  });

  it("rejects a provider that still reports software protection", async () => {
    const value = fixture();
    await expect(enableEndpointHardware({
      ...value.runtime,
      credentialProtection: () => ({ kind: "restricted-file", degraded: true, detail: "Fixture software key" }),
    }, input, value.publish)).rejects.toThrow("not protected");
    expect(value.publish).not.toHaveBeenCalled();
  });
});
