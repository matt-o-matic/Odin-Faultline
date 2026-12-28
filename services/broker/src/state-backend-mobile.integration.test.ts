import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PostgresStateBackend } from "./state-backend.js";
import { brokerStore } from "./state-backend-test-fixtures.js";

const databaseUrl = process.env.FAULTLINE_TEST_DATABASE_URL;
const integration = describe.runIf(Boolean(databaseUrl));
let backend: PostgresStateBackend;

integration("PostgreSQL mobile registration state", () => {
  beforeAll(async () => {
    backend = new PostgresStateBackend(databaseUrl!);
    await backend.initialize({});
  });

  afterAll(async () => backend?.close());

  it("persists stable installations, token rotation, and membership revocation across brokers", async () => {
    const store = brokerStore(backend);
    const organizationId = `org_mobile_${randomUUID()}`;
    const membership = await store.establishTenantMembership({
      organizationId,
      issuer: "https://identity.example.test",
      subject: "mobile-user",
      displayName: "Mobile User",
      providerRoles: ["viewer"],
    });
    const userId = `oidc:${membership.membershipId}`;
    const installationId = `mdi_${randomUUID()}`;
    const original = await store.registerMobileDevice(
      organizationId,
      userId,
      {
        installationId,
        platform: "android",
        pushToken: "ExpoPushToken[postgres-original-token]",
      },
      userId,
    );

    let peerBackend = new PostgresStateBackend(databaseUrl!);
    let peerStore = brokerStore(peerBackend);
    await peerStore.initialize();
    try {
      expect(await peerStore.listMobileDevices(
        organizationId,
        userId,
      )).toEqual([
        expect.objectContaining({
          id: original.id,
          installationId,
          pushToken: "ExpoPushToken[postgres-original-token]",
          enabled: true,
        }),
      ]);

      const rotated = await peerStore.registerMobileDevice(
        organizationId,
        userId,
        {
          installationId,
          platform: "android",
          pushToken: "ExpoPushToken[postgres-rotated-token]",
        },
        userId,
      );
      expect(rotated.id).toBe(original.id);
      expect(await store.listMobileDevices(
        organizationId,
        userId,
      )).toEqual([
        expect.objectContaining({
          id: original.id,
          pushToken: "ExpoPushToken[postgres-rotated-token]",
        }),
      ]);
      await expect(peerStore.registerMobileDevice(
        `org_mobile_other_${randomUUID()}`,
        "oidc:other-user",
        {
          installationId: `mdi_${randomUUID()}`,
          platform: "android",
          pushToken: "ExpoPushToken[postgres-rotated-token]",
        },
        "oidc:other-user",
      )).rejects.toThrow(/another tenant identity/i);

      await store.disableTenantMembership(
        organizationId,
        membership.membershipId,
        "oidc:tenant-admin",
      );
      await peerBackend.close();
      peerBackend = new PostgresStateBackend(databaseUrl!);
      peerStore = brokerStore(peerBackend);
      await peerStore.initialize();
      expect(await peerStore.listMobileDevices(
        organizationId,
        userId,
      )).toEqual([
        expect.objectContaining({
          id: original.id,
          enabled: false,
        }),
      ]);
    } finally {
      await peerBackend.close();
    }
  });
});
