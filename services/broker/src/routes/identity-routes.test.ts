import {
  mkdtemp,
  rm,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Fastify, { type FastifyInstance } from "fastify";
import {
  afterEach,
  describe,
  expect,
  it,
} from "vitest";
import { BrokerStore } from "../store.js";
import { registerIdentityRoutes } from "./identity-routes.js";
import type { BrokerRouteContext } from "./route-context.js";

const applications: FastifyInstance[] = [];
const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(applications.splice(0).map((app) => app.close()));
  await Promise.all(temporaryDirectories.splice(0).map(
    (directory) => rm(directory, { recursive: true, force: true }),
  ));
});

describe("tenant membership administration routes", () => {
  it("classifies every route with the membership-management permission", async () => {
    const { app, permissions } = await harness();

    expect(permissions).toEqual([
      ["read", "memberships:manage"],
      ["mutation", "memberships:manage"],
      ["mutation", "memberships:manage"],
      ["mutation", "memberships:manage"],
      ["mutation", "memberships:manage"],
      ["read", "memberships:manage"],
      ["mutation", "memberships:manage"],
    ]);
    expect((await app.inject({
      method: "GET",
      url: "/api/memberships",
    })).statusCode).toBe(200);
  });

  it("manages only the authenticated tenant and never exposes session hashes", async () => {
    const { app, store } = await harness();
    const admin = await membership(
      store,
      "org_alpha",
      "admin",
      ["tenant-admin"],
    );
    const member = await membership(
      store,
      "org_alpha",
      "operator",
      ["operator"],
    );
    const beta = await membership(
      store,
      "org_beta",
      "beta",
      ["tenant-admin"],
    );
    const issued = await store.createPortalSession({
      organizationId: "org_alpha",
      membershipId: member.membershipId,
      protectedRefreshToken: `sealed.${"a".repeat(40)}`,
      refreshExpiresAt: new Date(
        Date.now() + 86_400_000,
      ).toISOString(),
    });

    const listed = await app.inject({
      method: "GET",
      url: "/api/memberships",
    });
    expect(listed.statusCode).toBe(200);
    expect(listed.json()).toEqual(expect.arrayContaining([
      expect.objectContaining({ membershipId: admin.membershipId }),
      expect.objectContaining({ membershipId: member.membershipId }),
    ]));
    expect(JSON.stringify(listed.json())).not.toContain(beta.membershipId);

    const injectedTenant = await app.inject({
      method: "PATCH",
      url: `/api/memberships/${member.membershipId}/roles`,
      payload: {
        organizationId: "org_beta",
        roles: ["viewer"],
      },
    });
    expect(injectedTenant.statusCode).toBe(400);

    const overridden = await app.inject({
      method: "PATCH",
      url: `/api/memberships/${member.membershipId}/roles`,
      payload: { roles: ["viewer"] },
    });
    expect(overridden.statusCode).toBe(200);
    expect(overridden.json()).toMatchObject({
      roles: ["viewer"],
      providerRoles: ["operator"],
      roleSource: "broker",
    });

    const restored = await app.inject({
      method: "POST",
      url: `/api/memberships/${member.membershipId}/roles/restore`,
    });
    expect(restored.statusCode).toBe(200);
    expect(restored.json()).toMatchObject({
      roles: ["operator"],
      roleSource: "provider",
    });

    const sessions = await app.inject({
      method: "GET",
      url: `/api/memberships/${member.membershipId}/sessions`,
    });
    expect(sessions.statusCode).toBe(200);
    expect(sessions.json()).toEqual([
      expect.objectContaining({
        sessionId: issued.session.sessionId,
      }),
    ]);
    expect(sessions.body).not.toContain("tokenHash");
    expect(sessions.body).not.toContain("protectedRefreshToken");
    expect(sessions.body).not.toContain(`sealed.${"a".repeat(40)}`);

    expect((await app.inject({
      method: "POST",
      url: `/api/sessions/${issued.session.sessionId}/revoke`,
    })).statusCode).toBe(204);
    expect(await store.authenticatePortalSession(issued.token))
      .toBeUndefined();

    expect((await app.inject({
      method: "POST",
      url: `/api/memberships/${beta.membershipId}/disable`,
    })).statusCode).toBe(404);
  });

  it("disables and restores access while retaining an active administrator", async () => {
    const { app, store } = await harness();
    const admin = await membership(
      store,
      "org_alpha",
      "admin",
      ["tenant-admin"],
    );
    const member = await membership(
      store,
      "org_alpha",
      "member",
      ["viewer"],
    );
    const mobile = await store.registerMobileDevice(
      "org_alpha",
      `oidc:${member.membershipId}`,
      {
        installationId:
          "mdi_00000000-0000-4000-8000-000000000013",
        platform: "ios",
        pushToken: "ExponentPushToken[disabled-member-token]",
      },
      `oidc:${member.membershipId}`,
    );

    const disabled = await app.inject({
      method: "POST",
      url: `/api/memberships/${member.membershipId}/disable`,
    });
    expect(disabled.statusCode).toBe(200);
    expect(disabled.json()).toMatchObject({ status: "disabled" });
    expect((await store.listMobileDevices("org_alpha"))
      .find((device) => device.id === mobile.id)?.enabled).toBe(false);

    const enabled = await app.inject({
      method: "POST",
      url: `/api/memberships/${member.membershipId}/enable`,
    });
    expect(enabled.statusCode).toBe(200);
    expect(enabled.json()).toMatchObject({ status: "active" });

    const lastAdmin = await app.inject({
      method: "POST",
      url: `/api/memberships/${admin.membershipId}/disable`,
    });
    expect(lastAdmin.statusCode).toBe(409);
    expect(lastAdmin.json().error).toContain(
      "retain at least one active administrator",
    );
  });
});

async function harness(): Promise<{
  app: FastifyInstance;
  store: BrokerStore;
  permissions: string[][];
}> {
  const directory = await mkdtemp(
    join(tmpdir(), "faultline-identity-routes-"),
  );
  temporaryDirectories.push(directory);
  const store = new BrokerStore(join(directory, "broker.json"));
  await store.initialize();
  const app = Fastify({ logger: false });
  applications.push(app);
  const permissions: string[][] = [];
  const context = {
    app,
    store,
    requirePortalPermission: (...values: string[]) => {
      permissions.push(["read", ...values]);
      return async () => undefined;
    },
    requirePortalMutation: (...values: string[]) => {
      permissions.push(["mutation", ...values]);
      return async () => undefined;
    },
    portalAuthor: () => "oidc:mem_alpha-admin",
    portalOrganization: () => "org_alpha",
    safeError: (error: unknown, fallback: string) =>
      error instanceof Error ? error.message : fallback,
  } as unknown as BrokerRouteContext;
  registerIdentityRoutes(context);
  return { app, store, permissions };
}

function membership(
  store: BrokerStore,
  organizationId: string,
  subject: string,
  providerRoles: Array<
    "tenant-admin" | "operator" | "approver" | "viewer"
  >,
) {
  return store.establishTenantMembership({
    organizationId,
    issuer: "https://identity.example.test",
    subject,
    displayName: subject,
    email: `${subject}@example.test`,
    providerRoles,
  });
}
