import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { BrokerStore } from "./store.js";

const directories: string[] = [];

afterEach(async () => {
  await Promise.all(directories.splice(0).map(
    (directory) => rm(directory, { recursive: true, force: true }),
  ));
});

describe("mobile registration ownership", () => {
  it("allows refresh by the owner and rejects reassignment to another user", async () => {
    const directory = await mkdtemp(join(tmpdir(), "faultline-mobile-"));
    directories.push(directory);
    const store = new BrokerStore(join(directory, "store.json"));
    await store.initialize();
    const registration = {
      installationId: "mdi_00000000-0000-4000-8000-000000000001",
      platform: "ios" as const,
      pushToken: "ExponentPushToken[tenant-owned-device]",
      preferences: {
        incidents: true,
        runs: true,
        approvals: true,
        agentHealth: true,
      },
    };
    const created = await store.registerMobileDevice(
      "org_test",
      "oidc:owner",
      registration,
      "oidc:owner",
    );
    const refreshed = await store.registerMobileDevice(
      "org_test",
      "oidc:owner",
      registration,
      "oidc:owner",
    );

    expect(refreshed.id).toBe(created.id);
    expect(refreshed.installationId).toBe(registration.installationId);
    await expect(store.registerMobileDevice(
      "org_test",
      "oidc:other",
      {
        ...registration,
        pushToken: "ExponentPushToken[another-owned-device]",
      },
      "oidc:other",
    )).rejects.toThrow(/another tenant identity/i);
    expect(await store.listMobileDevices("org_test", "oidc:other"))
      .toEqual([]);
  });

  it("rotates a token by stable installation and rejects cross-tenant reuse", async () => {
    const directory = await mkdtemp(join(tmpdir(), "faultline-mobile-"));
    directories.push(directory);
    const store = new BrokerStore(join(directory, "store.json"));
    await store.initialize();
    const installationId =
      "mdi_00000000-0000-4000-8000-000000000002";
    const original = await store.registerMobileDevice(
      "org_alpha",
      "oidc:owner",
      {
        installationId,
        platform: "android",
        pushToken: "ExponentPushToken[original-token-value]",
      },
      "oidc:owner",
    );
    const rotated = await store.registerMobileDevice(
      "org_alpha",
      "oidc:owner",
      {
        installationId,
        platform: "android",
        pushToken: "ExponentPushToken[rotated-token-value]",
      },
      "oidc:owner",
    );

    expect(rotated.id).toBe(original.id);
    expect((await store.listMobileDevices("org_alpha"))).toHaveLength(1);
    await expect(store.registerMobileDevice(
      "org_beta",
      "oidc:beta",
      {
        installationId:
          "mdi_00000000-0000-4000-8000-000000000003",
        platform: "android",
        pushToken: "ExponentPushToken[rotated-token-value]",
      },
      "oidc:beta",
    )).rejects.toThrow(/another tenant identity/i);
    expect(await store.listMobileDevices("org_beta")).toEqual([]);
  });
});
