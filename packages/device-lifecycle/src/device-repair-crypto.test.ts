import { resolve } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createPlatformCrypto } from "@faultline/platform-crypto";
import { repairCrypto } from "./device-repair-crypto.js";
import type { VerifiedDeviceRelease } from "./release-verifier.js";

vi.mock("@faultline/platform-crypto", () => ({ createPlatformCrypto: vi.fn() }));
beforeEach(() => { vi.mocked(createPlatformCrypto).mockReset(); });

const release = {
  manifest: { platform: "macos" },
  componentPaths: new Map([
    ["native-platform-crypto-user", "/signed/user-crypto.node"],
    ["native-platform-crypto-machine", "/signed/machine-crypto.node"],
  ]),
} as unknown as VerifiedDeviceRelease;

describe("repair crypto selection", () => {
  it.each(["device", "developer", "intake"] as const)(
    "enables native %s keys while retaining the software compatibility provider",
    async (role) => {
      await repairCrypto(release, "/disposable/crypto", role);
      const options = vi.mocked(createPlatformCrypto).mock.calls[0]![0];
      expect(options).toEqual({
        dataRoot: "/disposable/crypto",
        nativeBindingPath: role === "intake" ? "/signed/machine-crypto.node" : "/signed/user-crypto.node",
        machineScope: role === "intake",
        macosTrustedApplications: [resolve(process.execPath)],
      });
      expect(options.forceSoftware).not.toBe(true);
    },
  );

  it("fails when the signed native component is absent", async () => {
    await expect(repairCrypto({ ...release, componentPaths: new Map() }, "/disposable/crypto", "device"))
      .rejects.toThrow("Signed repair release is missing native-platform-crypto-user");
    expect(createPlatformCrypto).not.toHaveBeenCalled();
  });

  it("preserves provider failures instead of silently changing identity protection", async () => {
    vi.mocked(createPlatformCrypto).mockRejectedValue(new Error("native key store unavailable"));
    await expect(repairCrypto(release, "/disposable/crypto", "intake"))
      .rejects.toThrow("native key store unavailable");
    expect(createPlatformCrypto).toHaveBeenCalledOnce();
  });
});
