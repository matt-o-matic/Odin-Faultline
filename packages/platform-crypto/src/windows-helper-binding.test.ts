import { describe, expect, it, vi } from "vitest";
import { WindowsHelperCryptoBinding } from "./windows-helper-binding.js";

describe("WindowsHelperCryptoBinding", () => {
  it("uses stdin-bound helper operations and validates hardware identity responses", async () => {
    const run = vi.fn(async (operation: string, request: Record<string, unknown>) => {
      if (operation === "probe") {
        return {
          available: true,
          assuranceLevel: "hardware_bound",
          provider: "windows_tpm",
          hardwareBacked: true,
          detail: "hardware provider",
        };
      }
      if (operation === "create-key") {
        return {
          keyId: "faultline-device-0123456789abcdef0123456789abcdef",
          scope: request.scope,
          label: request.label,
          algorithm: "ES256",
          publicJwk: { kty: "EC", crv: "P-256", x: "AQ", y: "Ag" },
          assuranceLevel: "hardware_bound",
          assuranceEvidence: {
            provider: "windows_tpm",
            hardwareBacked: true,
            platformDetail: "hardware provider",
          },
          createdAt: "2026-07-23T00:00:00.000Z",
        };
      }
      if (operation === "sign") {
        return {
          keyId: request.keyId,
          algorithm: "ES256",
          signature: "MEQC_TEST",
        };
      }
      return { deleted: true };
    });
    const binding = new WindowsHelperCryptoBinding(
      "fixtures/Faultline.WindowsCryptoHelper.exe",
      run,
    );

    expect(await binding.probe("ignored")).toMatchObject({
      available: true,
      provider: "windows_tpm",
      hardwareBacked: true,
    });
    const key = await binding.createKey("ignored", "device", "Device binding");
    expect(key.publicJwk).toEqual({ kty: "EC", crv: "P-256", x: "AQ", y: "Ag" });
    expect(await binding.sign("ignored", key.keyId, "challenge")).toMatchObject({
      keyId: key.keyId,
      algorithm: "ES256",
    });
    await binding.deleteKey("ignored", key.keyId);
    expect(run.mock.calls).toEqual([
      ["probe", {}],
      ["create-key", { scope: "device", label: "Device binding" }],
      ["sign", { keyId: key.keyId, challenge: "challenge" }],
      ["delete-key", { keyId: key.keyId }],
    ]);
  });

  it("rejects an unowned key handle returned by the helper", async () => {
    const binding = new WindowsHelperCryptoBinding(
      "fixtures/Faultline.WindowsCryptoHelper.exe",
      async () => ({
        keyId: "foreign-key",
        scope: "device",
        label: "Device binding",
        algorithm: "ES256",
        publicJwk: { kty: "EC", crv: "P-256", x: "AQ", y: "Ag" },
        assuranceLevel: "hardware_bound",
        assuranceEvidence: {
          provider: "windows_tpm",
          hardwareBacked: true,
          platformDetail: "hardware provider",
        },
        createdAt: "2026-07-23T00:00:00.000Z",
      }),
    );
    await expect(binding.createKey("ignored", "device", "Device binding"))
      .rejects.toThrow(/invalid key handle/i);
  });
});
