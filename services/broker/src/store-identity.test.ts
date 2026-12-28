import {
  mkdtemp,
  readFile,
  rm,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  afterEach,
  describe,
  expect,
  it,
} from "vitest";
import { sealToken } from "./sealed-token.js";
import { BrokerStore } from "./store.js";

const temporaryDirectories: string[] = [];
const issuer = "https://identity.example.test";
const verifier = "verifier-value-that-must-not-be-persisted";
const nonce = "nonce-value-that-must-not-be-persisted";
const identityTestSecret =
  "identity-test-secret-that-is-at-least-thirty-two-characters";

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map(
    (directory) => rm(directory, { recursive: true, force: true }),
  ));
});

describe("durable identity store", () => {
  it("consumes authorization state once and erases protected material", async () => {
    const { store, path } = await testStore();
    const protectedPayload = protectedOidcPayload();
    const issued = await store.beginOidcAuthorization({
      issuer,
      clientId: "faultline-browser",
      redirectUri: "https://faultline.example.test/api/auth/oidc/callback",
      returnTo: "/incidents?state=open",
      protectedPayload,
      now: new Date("2026-07-24T10:00:00.000Z"),
    });

    const before = await readFile(path, "utf8");
    expect(before).not.toContain(issued.state);
    expect(before).not.toContain(verifier);
    expect(before).not.toContain(nonce);
    expect(before).toContain(issued.transaction.stateHash);

    const consumed = await store.consumeOidcAuthorization(
      issued.state,
      new Date("2026-07-24T10:01:00.000Z"),
    );
    expect(consumed.protectedPayload).toBe(protectedPayload);
    expect(consumed.transaction).toMatchObject({
      consumedAt: "2026-07-24T10:01:00.000Z",
      protectedPayloadPrunedAt: "2026-07-24T10:01:00.000Z",
    });
    expect(consumed.transaction).not.toHaveProperty("protectedPayload");
    await expect(store.consumeOidcAuthorization(
      issued.state,
      new Date("2026-07-24T10:02:00.000Z"),
    )).rejects.toThrow("invalid or expired");
  });

  it("rejects expired and unsafe authorization state", async () => {
    const { store } = await testStore();
    const issued = await store.beginOidcAuthorization({
      issuer,
      clientId: "faultline-browser",
      redirectUri: "https://faultline.example.test/api/auth/oidc/callback",
      returnTo: "/incidents",
      protectedPayload: protectedOidcPayload(),
      now: new Date("2026-07-24T10:00:00.000Z"),
      lifetimeMilliseconds: 60_000,
    });
    await expect(store.consumeOidcAuthorization(
      issued.state,
      new Date("2026-07-24T10:01:00.000Z"),
    )).rejects.toThrow("invalid or expired");
    await expect(store.beginOidcAuthorization({
      issuer,
      clientId: "faultline-browser",
      redirectUri: "https://faultline.example.test/api/auth/oidc/callback",
      returnTo: "//attacker.example.test",
      protectedPayload: protectedOidcPayload(),
    })).rejects.toThrow();
  });

  it("persists only a session hash and survives restart", async () => {
    const { store, path } = await testStore();
    const membership = await establish(store, "org_alpha", "user-1");
    const createdAt = new Date("2026-07-24T10:00:00.000Z");
    const issued = await store.createPortalSession({
      organizationId: "org_alpha",
      membershipId: membership.membershipId,
      now: createdAt,
      idleTimeoutSeconds: 600,
      absoluteLifetimeSeconds: 3_600,
    });
    expect(await readFile(path, "utf8")).not.toContain(issued.token);

    const authenticated = await store.authenticatePortalSession(
      issued.token,
      new Date("2026-07-24T10:05:00.000Z"),
    );
    expect(authenticated).toMatchObject({
      membership: { membershipId: membership.membershipId },
      session: {
        sessionId: issued.session.sessionId,
        idleExpiresAt: "2026-07-24T10:15:00.000Z",
      },
    });

    const restarted = new BrokerStore(path);
    await restarted.initialize();
    expect(await restarted.authenticatePortalSession(
      issued.token,
      new Date("2026-07-24T10:06:00.000Z"),
    )).toMatchObject({
      session: { sessionId: issued.session.sessionId },
    });
  });

  it("rotates atomically and never extends the absolute lifetime", async () => {
    const { store } = await testStore();
    const membership = await establish(store, "org_alpha", "user-1");
    const issued = await store.createPortalSession({
      organizationId: "org_alpha",
      membershipId: membership.membershipId,
      now: new Date("2026-07-24T10:00:00.000Z"),
      idleTimeoutSeconds: 600,
      absoluteLifetimeSeconds: 3_600,
    });
    const rotations = await Promise.all([
      store.rotatePortalSession(
        issued.token,
        new Date("2026-07-24T10:05:00.000Z"),
      ),
      store.rotatePortalSession(
        issued.token,
        new Date("2026-07-24T10:05:00.000Z"),
      ),
    ]);
    const replacement = rotations.find(Boolean);
    expect(rotations.filter(Boolean)).toHaveLength(1);
    expect(replacement?.session.absoluteExpiresAt)
      .toBe("2026-07-24T11:00:00.000Z");
    expect(await store.authenticatePortalSession(
      issued.token,
      new Date("2026-07-24T10:06:00.000Z"),
    )).toBeUndefined();
    expect(await store.authenticatePortalSession(
      replacement!.token,
      new Date("2026-07-24T10:06:00.000Z"),
    )).toMatchObject({
      session: { sessionId: replacement!.session.sessionId },
    });
  });

  it("renews only refreshable expired sessions and retires old refresh material", async () => {
    const { store } = await testStore();
    const membership = await establish(store, "org_alpha", "user-1");
    const issued = await store.createPortalSession({
      organizationId: "org_alpha",
      membershipId: membership.membershipId,
      now: new Date("2026-07-24T10:00:00.000Z"),
      idleTimeoutSeconds: 60,
      absoluteLifetimeSeconds: 600,
      protectedRefreshToken: `sealed.${"a".repeat(40)}`,
      refreshExpiresAt: "2026-08-23T10:00:00.000Z",
    });

    expect(await store.authenticatePortalSession(
      issued.token,
      new Date("2026-07-24T10:01:00.000Z"),
    )).toBeUndefined();
    expect(await store.findRefreshablePortalSession(
      issued.token,
      new Date("2026-07-24T10:01:01.000Z"),
    )).toMatchObject({
      session: { sessionId: issued.session.sessionId },
      membership: { membershipId: membership.membershipId },
    });

    const renewed = await store.renewPortalSession({
      token: issued.token,
      now: new Date("2026-07-24T10:01:01.000Z"),
      idleTimeoutSeconds: 60,
      absoluteLifetimeSeconds: 600,
      refreshLifetimeSeconds: 30 * 86_400,
      protectedRefreshToken: `sealed.${"b".repeat(40)}`,
    });
    expect(renewed?.session.sessionId).not.toBe(issued.session.sessionId);
    expect(renewed?.session.refreshExpiresAt)
      .toBe("2026-08-23T10:01:01.000Z");
    expect(await store.findRefreshablePortalSession(
      issued.token,
      new Date("2026-07-24T10:01:02.000Z"),
    )).toBeUndefined();
    expect(await store.authenticatePortalSession(
      renewed!.token,
      new Date("2026-07-24T10:01:02.000Z"),
    )).toMatchObject({
      membership: { membershipId: membership.membershipId },
    });
    expect((await store.listPortalSessions("org_alpha"))
      .find((session) => session.sessionId === issued.session.sessionId))
      .not.toHaveProperty("protectedRefreshToken");
  });

  it("applies detailed authorization and high-level identity retention", async () => {
    const { store } = await testStore();
    await store.beginOidcAuthorization({
      issuer,
      clientId: "faultline-browser",
      redirectUri: "https://faultline.example.test/api/auth/oidc/callback",
      returnTo: "/incidents",
      protectedPayload: protectedOidcPayload(),
      now: new Date("2025-01-01T10:00:00.000Z"),
    });
    const active = await establish(store, "org_alpha", "active-user");
    const disabled = await establish(store, "org_beta", "disabled-user");
    await store.createPortalSession({
      organizationId: "org_beta",
      membershipId: disabled.membershipId,
      now: new Date("2025-01-01T10:00:00.000Z"),
    });
    await store.disableTenantMembership(
      "org_beta",
      disabled.membershipId,
      "oidc:beta-admin",
      new Date("2025-01-01T11:00:00.000Z"),
    );

    const result = await store.runRetentionSweep(
      new Date("2026-02-01T12:00:00.000Z"),
    );
    expect(result).toMatchObject({
      detailedRecordsPruned: expect.any(Number),
      highLevelRecordsDeleted: expect.any(Number),
    });
    expect(result.detailedRecordsPruned).toBeGreaterThanOrEqual(1);
    expect(result.highLevelRecordsDeleted).toBeGreaterThanOrEqual(2);
    expect(await store.listTenantMemberships("org_beta")).toEqual([]);
    expect(await store.listTenantMemberships("org_alpha")).toEqual([
      expect.objectContaining({ membershipId: active.membershipId }),
    ]);
  });

  it("keeps broker role overrides until provider roles are restored", async () => {
    const { store } = await testStore();
    const membership = await establish(
      store,
      "org_alpha",
      "operator-user",
      ["operator"],
    );

    expect(await store.setTenantMembershipRoles(
      "org_alpha",
      membership.membershipId,
      ["viewer"],
      "oidc:admin",
      new Date("2026-07-24T10:00:00.000Z"),
    )).toMatchObject({
      roles: ["viewer"],
      providerRoles: ["operator"],
      roleSource: "broker",
    });

    await store.establishTenantMembership({
      organizationId: "org_alpha",
      issuer,
      subject: "operator-user",
      displayName: "Updated provider name",
      email: "updated@example.test",
      providerRoles: ["approver"],
      now: new Date("2026-07-24T10:01:00.000Z"),
    });
    expect((await store.listTenantMemberships("org_alpha"))[0])
      .toMatchObject({
        roles: ["viewer"],
        providerRoles: ["approver"],
        roleSource: "broker",
      });

    expect(await store.restoreTenantMembershipProviderRoles(
      "org_alpha",
      membership.membershipId,
      "oidc:admin",
      new Date("2026-07-24T10:02:00.000Z"),
    )).toMatchObject({
      roles: ["approver"],
      providerRoles: ["approver"],
      roleSource: "provider",
    });
  });

  it("revokes sessions immediately and protects the last tenant administrator", async () => {
    const { store } = await testStore();
    const firstAdmin = await establish(
      store,
      "org_alpha",
      "first-admin",
      ["tenant-admin"],
    );
    const member = await establish(
      store,
      "org_alpha",
      "member",
      ["operator"],
    );
    const issued = await store.createPortalSession({
      organizationId: "org_alpha",
      membershipId: member.membershipId,
      now: new Date("2026-07-24T10:00:00.000Z"),
    });

    await expect(store.disableTenantMembership(
      "org_alpha",
      firstAdmin.membershipId,
      "oidc:first-admin",
    )).rejects.toThrow("retain at least one active administrator");
    await expect(store.setTenantMembershipRoles(
      "org_alpha",
      firstAdmin.membershipId,
      ["operator"],
      "oidc:first-admin",
    )).rejects.toThrow("retain at least one active administrator");

    await store.disableTenantMembership(
      "org_alpha",
      member.membershipId,
      "oidc:first-admin",
      new Date("2026-07-24T10:01:00.000Z"),
    );
    expect(await store.authenticatePortalSession(
      issued.token,
      new Date("2026-07-24T10:01:01.000Z"),
    )).toBeUndefined();
    expect((await store.listPortalSessions(
      "org_alpha",
      member.membershipId,
    ))[0]).toMatchObject({
      revocationReason: "membership-disabled",
      revokedBy: "oidc:first-admin",
    });

    await store.enableTenantMembership(
      "org_alpha",
      member.membershipId,
      "oidc:first-admin",
      new Date("2026-07-24T10:02:00.000Z"),
    );
    expect(await store.authenticatePortalSession(
      issued.token,
      new Date("2026-07-24T10:02:01.000Z"),
    )).toBeUndefined();

    const secondAdmin = await establish(
      store,
      "org_alpha",
      "second-admin",
      ["tenant-admin"],
    );
    expect(await store.disableTenantMembership(
      "org_alpha",
      firstAdmin.membershipId,
      "oidc:second-admin",
    )).toMatchObject({ status: "disabled" });
    expect(secondAdmin.status).toBe("active");
  });

  it("does not address memberships or sessions across tenants", async () => {
    const { store } = await testStore();
    const alpha = await establish(
      store,
      "org_alpha",
      "alpha-admin",
      ["tenant-admin"],
    );
    const beta = await establish(store, "org_beta", "beta-user");
    const session = await store.createPortalSession({
      organizationId: "org_alpha",
      membershipId: alpha.membershipId,
    });

    expect(await store.listTenantMemberships("org_alpha")).toEqual([
      expect.objectContaining({ membershipId: alpha.membershipId }),
    ]);
    expect(await store.listTenantMemberships("org_beta")).toEqual([
      expect.objectContaining({ membershipId: beta.membershipId }),
    ]);
    expect(await store.setTenantMembershipRoles(
      "org_beta",
      alpha.membershipId,
      ["viewer"],
      "oidc:beta-admin",
    )).toBeUndefined();
    expect(await store.disableTenantMembership(
      "org_beta",
      alpha.membershipId,
      "oidc:beta-admin",
    )).toBeUndefined();
    expect(await store.revokePortalSession(
      "org_beta",
      session.session.sessionId,
      "oidc:beta-admin",
    )).toBe(false);
    expect(await store.listPortalSessions("org_beta")).toEqual([]);
  });
});

async function testStore(): Promise<{
  store: BrokerStore;
  path: string;
}> {
  const directory = await mkdtemp(
    join(tmpdir(), "faultline-identity-store-"),
  );
  temporaryDirectories.push(directory);
  const path = join(directory, "broker.json");
  const store = new BrokerStore(path);
  await store.initialize();
  return { store, path };
}

async function establish(
  store: BrokerStore,
  organizationId: string,
  subject: string,
  providerRoles: Array<
    "tenant-admin" | "operator" | "approver" | "viewer"
  > = ["viewer"],
) {
  return store.establishTenantMembership({
    organizationId,
    issuer,
    subject,
    displayName: `User ${subject}`,
    email: `${subject}@example.test`,
    providerRoles,
    now: new Date("2026-07-24T09:59:00.000Z"),
  });
}

function protectedOidcPayload(): string {
  return sealToken(
    { codeVerifier: verifier, nonce },
    identityTestSecret,
  );
}
