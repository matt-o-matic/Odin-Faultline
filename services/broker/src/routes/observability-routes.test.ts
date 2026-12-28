import Fastify from "fastify";
import { afterEach, describe, expect, it, vi } from "vitest";
import { operationalMetricsSnapshot } from "../observability.js";
import type { BrokerStore } from "../store.js";
import { emptyData } from "../store-data.js";
import { registerObservabilityRoutes } from "./observability-routes.js";

const applications: Array<ReturnType<typeof Fastify>> = [];

afterEach(async () => {
  await Promise.all(applications.splice(0).map((app) => app.close()));
});

describe("observability routes", () => {
  it("scopes incident history to the authorized incident and rejects foreign or malformed IDs", async () => {
    const app = Fastify();
    applications.push(app);
    const getIncident = vi.fn(async (id, organizationId) =>
      id === "inc_local" && organizationId === "org_route-test" ? { id } : undefined);
    const listAuditPage = vi.fn(async () => ({ items: [], total: 0, page: 1, pageSize: 20 }));
    registerObservabilityRoutes({ app,
      store: { getIncident, listAuditPage } as unknown as BrokerStore,
      requireInternal: async () => undefined,
      requirePortalPermission: () => async () => undefined,
      portalOrganization: () => "org_route-test",
    });
    expect((await app.inject({ url: "/api/incidents/inc_local/activity?pageSize=20" })).statusCode).toBe(200);
    expect(listAuditPage).toHaveBeenCalledWith("org_route-test", expect.objectContaining({ incidentId: "inc_local", pageSize: 20 }));
    expect((await app.inject({ url: "/api/incidents/inc_foreign/activity" })).statusCode).toBe(404);
    expect((await app.inject({ url: "/api/incidents/invalid/activity" })).statusCode).toBe(400);
    expect(listAuditPage).toHaveBeenCalledTimes(1);
  });

  it("rejects unknown or over-broad audit query fields", async () => {
    const app = Fastify();
    applications.push(app);
    const listAuditPage = vi.fn();
    registerObservabilityRoutes({
      app,
      store: { listAuditPage } as unknown as BrokerStore,
      requireInternal: async () => undefined,
      requirePortalPermission: () => async () => undefined,
      portalOrganization: () => "org_route-test",
    });

    const response = await app.inject({
      method: "GET",
      url: "/api/system/audit?pageSize=500&credential=secret",
    });

    expect(response.statusCode).toBe(400);
    expect(listAuditPage).not.toHaveBeenCalled();
  });

  it("requires internal authentication for aggregate Prometheus metrics", async () => {
    const app = Fastify();
    applications.push(app);
    const metricsSnapshot = vi.fn(async (organizationId?: string) =>
      operationalMetricsSnapshot(
        emptyData(),
        organizationId,
        new Date("2026-07-24T12:00:00.000Z"),
      ));
    registerObservabilityRoutes({
      app,
      store: { metricsSnapshot } as unknown as BrokerStore,
      requireInternal: async (request, reply) => {
        if (request.headers.authorization !== "Bearer internal-test") {
          return reply.code(401).send({
            error: "Internal service authentication required",
          });
        }
      },
      requirePortalPermission: () => async () => undefined,
      portalOrganization: () => "org_route-test",
    });

    const denied = await app.inject({ method: "GET", url: "/metrics" });
    expect(denied.statusCode).toBe(401);
    expect(metricsSnapshot).not.toHaveBeenCalled();

    const allowed = await app.inject({
      method: "GET",
      url: "/metrics",
      headers: { authorization: "Bearer internal-test" },
    });
    expect(allowed.statusCode).toBe(200);
    expect(allowed.headers["content-type"]).toContain("text/plain");
    expect(allowed.body).toContain("faultline_connected_agents 0");
    expect(metricsSnapshot).toHaveBeenCalledWith();

    const tenant = await app.inject({
      method: "GET",
      url: "/api/system/metrics",
    });
    expect(tenant.statusCode).toBe(200);
    expect(metricsSnapshot).toHaveBeenLastCalledWith("org_route-test");
  });
});
