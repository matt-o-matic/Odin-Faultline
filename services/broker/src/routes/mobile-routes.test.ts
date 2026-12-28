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
import type { PortalSession } from "../auth.js";
import { BrokerStore } from "../store.js";
import { registerMobileRoutes } from "./mobile-routes.js";
import type { BrokerRouteContext } from "./route-context.js";

const applications: FastifyInstance[] = [];
const directories: string[] = [];

afterEach(async () => {
  await Promise.all(applications.splice(0).map((app) => app.close()));
  await Promise.all(directories.splice(0).map(
    (directory) => rm(directory, { recursive: true, force: true }),
  ));
});

describe("mobile registration routes", () => {
  it("classifies every route and never returns push tokens", async () => {
    const { app, permissions } = await harness();
    const created = await app.inject({
      method: "POST",
      url: "/api/mobile/devices",
      payload: registration(
        "mdi_00000000-0000-4000-8000-000000000010",
        "ExponentPushToken[route-token-value]",
      ),
    });

    expect(created.statusCode).toBe(201);
    expect(created.json()).toMatchObject({
      installationId:
        "mdi_00000000-0000-4000-8000-000000000010",
      platform: "ios",
    });
    expect(created.body).not.toContain("route-token-value");
    const listed = await app.inject({
      method: "GET",
      url: "/api/mobile/devices",
    });
    expect(listed.statusCode).toBe(200);
    expect(listed.body).not.toContain("route-token-value");
    expect(permissions).toEqual([
      ["read", "notifications:manage"],
      ["mutation", "notifications:manage"],
      ["mutation", "notifications:manage"],
    ]);
  });

  it("rejects a tenant collision without leaking its owner", async () => {
    const { app, store } = await harness();
    const input = registration(
      "mdi_00000000-0000-4000-8000-000000000012",
      "ExponentPushToken[cross-tenant-route-token]",
    );
    await store.registerMobileDevice(
      "org_beta",
      "oidc:beta",
      input,
      "oidc:beta",
    );

    const response = await app.inject({
      method: "POST",
      url: "/api/mobile/devices",
      payload: input,
    });
    expect(response.statusCode).toBe(409);
    expect(response.json()).toEqual({
      error:
        "Mobile installation is already registered to another tenant identity",
    });
    expect(response.body).not.toContain("org_beta");
    expect(response.body).not.toContain("oidc:beta");
  });
});

async function harness(): Promise<{
  app: FastifyInstance;
  store: BrokerStore;
  permissions: string[][];
}> {
  const directory = await mkdtemp(
    join(tmpdir(), "faultline-mobile-routes-"),
  );
  directories.push(directory);
  const store = new BrokerStore(join(directory, "broker.json"));
  await store.initialize();
  const app = Fastify({ logger: false });
  applications.push(app);
  const permissions: string[][] = [];
  const session: PortalSession = {
    userId: "oidc:alpha",
    displayName: "Alpha Admin",
    organizationId: "org_alpha",
    roles: ["tenant-admin"],
    authMethod: "oidc",
    expiresAt: Date.now() + 60_000,
  };
  const context = {
    app,
    store,
    portalAuth: { session: () => session },
    requirePortalPermission: (...values: string[]) => {
      permissions.push(["read", ...values]);
      return async () => undefined;
    },
    requirePortalMutation: (...values: string[]) => {
      permissions.push(["mutation", ...values]);
      return async () => undefined;
    },
  } as unknown as BrokerRouteContext;
  registerMobileRoutes(context);
  return { app, store, permissions };
}

function registration(
  installationId: string,
  pushToken: string,
) {
  return {
    installationId,
    platform: "ios" as const,
    pushToken,
  };
}
