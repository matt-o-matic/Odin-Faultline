import {
  afterEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import type { PlatformCryptoProvider } from "@faultline/platform-crypto";
import {
  requestDeviceSelfDecommission,
} from "./self-decommission.js";
import type { DeviceInstallationRecord } from "./installation-record.js";

afterEach(() => {
  vi.restoreAllMocks();
});

describe("requestDeviceSelfDecommission", () => {
  it("uses only the Device key to request broker-authorized removal", async () => {
    const sign = vi.fn(async () => ({
      keyId: "binding-key",
      algorithm: "ES256" as const,
      signature: "A".repeat(86),
    }));
    const fetcher = vi.fn(async (
      _input: string | URL | Request,
      _init?: RequestInit,
    ) => new Response(JSON.stringify({
      decommission: {
        schemaVersion: 1,
        decommissionRequestId: "dcm_local",
        organizationId: "org_test",
        deviceId: "dvc_test",
        endpointId: "dev_test",
        mode: "force",
        removeWorktrees: false,
        removeMetadata: true,
        state: "requested",
        requestedBy: "device:dvc_test",
        requestedAt: "2026-07-24T12:00:00.000Z",
        updatedAt: "2026-07-24T12:00:00.000Z",
      },
      command: {},
    }), {
      status: 202,
      headers: { "content-type": "application/json" },
    }));

    await expect(requestDeviceSelfDecommission(
      installation(),
      {
        endpointRole: "developer",
        removeWorktrees: false,
        removeMetadata: true,
      },
      {
        fetch: fetcher,
        cryptoFactory: async () => ({ sign } as unknown as PlatformCryptoProvider),
        now: () => new Date("2026-07-24T12:00:00.000Z"),
        nonce: () => "fixed-self-removal-nonce",
      },
    )).resolves.toMatchObject({
      decommissionRequestId: "dcm_local",
      endpointId: "dev_test",
    });

    expect(sign).toHaveBeenCalledWith(
      "binding-key",
      [
        "faultline-device-self-decommission",
        "org_test",
        "dvc_test",
        "dev_test",
        "2026-07-24T12:00:00.000Z",
        "fixed-self-removal-nonce",
        "keep-worktrees",
        "remove-metadata",
      ].join(":"),
    );
    const [url, init] = fetcher.mock.calls[0]!;
    expect(url.toString()).toBe(
      "https://faultline.example/api/device-self-decommission",
    );
    expect(init?.headers).toEqual({ "content-type": "application/json" });
    expect(JSON.parse(init?.body as string)).not.toHaveProperty("accessToken");
  });

  it("requires the enrolled Device identity and an installed endpoint", async () => {
    const record = installation();
    await expect(requestDeviceSelfDecommission(
      { ...record, organizationId: undefined },
      { removeWorktrees: false, removeMetadata: true },
    )).rejects.toThrow(/re-enrollment is required/i);
    await expect(requestDeviceSelfDecommission(
      record,
      {
        endpointRole: "intake",
        removeWorktrees: false,
        removeMetadata: true,
      },
    )).rejects.toThrow(/not installed/i);
  });
});

function installation(): DeviceInstallationRecord {
  return {
    schemaVersion: 1,
    deviceId: "dvc_test",
    organizationId: "org_test",
    releaseVersion: "1.0.0",
    brokerOrigin: "https://faultline.example/",
    bindingKeyId: "binding-key",
    deviceCryptoRoot: "C:\\Faultline\\device-crypto",
    statusPath: "C:\\Faultline\\status.json",
    paths: {} as DeviceInstallationRecord["paths"],
    lifecycleExecutable: "C:\\Faultline\\lifecycle.exe",
    endpoints: [{
      endpointId: "dev_test",
      role: "developer",
      identityPath: "C:\\Faultline\\developer\\identity.json",
      platformCryptoRoot: "C:\\Faultline\\developer\\crypto",
      serviceStatePath: "C:\\Faultline\\developer\\service.json",
      installRoot: "C:\\Faultline\\developer",
    }],
    worktrees: [],
    updatedAt: "2026-07-24T12:00:00.000Z",
  };
}
