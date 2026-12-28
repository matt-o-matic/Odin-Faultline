import Fastify from "fastify";
import {
  afterEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import type { BrokerRouteContext } from "./route-context.js";
import { registerDeviceRoutes } from "./device-routes.js";

const applications: Array<ReturnType<typeof Fastify>> = [];

afterEach(async () => {
  await Promise.all(applications.splice(0).map((app) => app.close()));
});

describe("Device routes", () => {
  it("turns an authorized Device-signed local removal into a targeted command", async () => {
    const app = Fastify({ logger: false });
    applications.push(app);
    const request = {
      organizationId: "org_test",
      deviceId: "dvc_test",
      endpointId: "dev_developer",
      timestamp: new Date().toISOString(),
      nonce: "local-removal-proof-nonce",
      removeWorktrees: false,
      removeMetadata: true,
      signature: "A".repeat(86),
    };
    const authorizeSelfDecommission = vi.fn(async () => request);
    const createDecommission = vi.fn(async (
      organizationId,
      deviceId,
      input,
      actor,
    ) => ({
      schemaVersion: 1,
      decommissionRequestId: "dcm_test",
      organizationId,
      deviceId,
      ...input,
      state: "requested",
      requestedBy: actor,
      requestedAt: request.timestamp,
      updatedAt: request.timestamp,
    }));
    const createCommand = vi.fn(async (command) => command);
    registerDeviceRoutes({
      app,
      store: {
        authorizeSelfDecommission,
        createDecommission,
        getDevice: async () => ({
          endpoints: [{ endpointId: request.endpointId, role: "developer" }],
        }),
        createCommand,
      },
      portalAuth: {},
      requirePortalPermission: () => async () => undefined,
      requirePortalMutation: () => async () => undefined,
      portalAuthor: () => "oidc:test",
      portalOrganization: () => "org_test",
      requestCorrelation: () => "correlation_test",
      safeError: (error: unknown) =>
        error instanceof Error ? error.message : "safe error",
      broadcast: () => undefined,
      activeAgentSockets: new Map(),
      authenticatedAgent: async () => undefined,
    } as unknown as BrokerRouteContext);

    const response = await app.inject({
      method: "POST",
      url: "/api/device-self-decommission",
      payload: request,
    });

    expect(response.statusCode).toBe(202);
    expect(authorizeSelfDecommission).toHaveBeenCalledWith(request);
    expect(createDecommission).toHaveBeenCalledWith(
      request.organizationId,
      request.deviceId,
      {
        endpointId: request.endpointId,
        mode: "force",
        removeWorktrees: false,
        removeMetadata: true,
      },
      `device:${request.deviceId}`,
    );
    expect(createCommand).toHaveBeenCalledWith(expect.objectContaining({
      organizationId: request.organizationId,
      target: {
        kind: "device",
        deviceId: request.deviceId,
        endpointId: request.endpointId,
      },
      type: "device.decommission",
      idempotencyKey: `local-${request.nonce}`,
    }));
  });

  it("does not queue removal when the Device proof is rejected", async () => {
    const app = Fastify({ logger: false });
    applications.push(app);
    const createDecommission = vi.fn();
    registerDeviceRoutes({
      app,
      store: {
        authorizeSelfDecommission: async () => {
          throw new Error("The local decommission Device proof is invalid.");
        },
        createDecommission,
      },
      portalAuth: {},
      requirePortalPermission: () => async () => undefined,
      requirePortalMutation: () => async () => undefined,
      portalAuthor: () => "oidc:test",
      portalOrganization: () => "org_test",
      requestCorrelation: () => "correlation_test",
      safeError: (error: unknown) =>
        error instanceof Error ? error.message : "safe error",
      broadcast: () => undefined,
      activeAgentSockets: new Map(),
      authenticatedAgent: async () => undefined,
    } as unknown as BrokerRouteContext);

    const response = await app.inject({
      method: "POST",
      url: "/api/device-self-decommission",
      payload: {
        organizationId: "org_test",
        deviceId: "dvc_test",
        timestamp: new Date().toISOString(),
        nonce: "local-removal-proof-nonce",
        removeWorktrees: false,
        removeMetadata: true,
        signature: "A".repeat(86),
      },
    });

    expect(response.statusCode).toBe(409);
    expect(response.json()).toEqual({
      error: "The local decommission Device proof is invalid.",
    });
    expect(createDecommission).not.toHaveBeenCalled();
  });
});
