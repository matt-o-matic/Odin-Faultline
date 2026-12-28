import Fastify from "fastify";
import { expect, it, vi } from "vitest";
import { registerReportsRoutes } from "./reports-routes.js";
import type { BrokerStore } from "../store.js";

it("authenticates reports, scopes the tenant, and validates inclusive UTC dates", async () => {
  const app = Fastify();
  const reports = vi.fn().mockResolvedValue({ incidents: [], runs: [] });
  registerReportsRoutes({ app, store: { reports } as unknown as BrokerStore,
    requirePortalPermission: (...permissions) => async (request, reply) => {
      expect(permissions).toEqual(["incidents:view"]);
      if (request.headers["x-test-auth"] !== "yes") return reply.code(403).send({ error: "Forbidden" });
    }, portalOrganization: () => "org_authenticated" });
  try {
    expect((await app.inject({ url: "/api/reports" })).statusCode).toBe(403);
    expect(reports).not.toHaveBeenCalled();
    const valid = await app.inject({ url: "/api/reports?from=2026-09-01&to=2026-09-28", headers: { "x-test-auth": "yes" } });
    expect(valid.statusCode).toBe(200);
    expect(reports).toHaveBeenCalledWith({ organizationId: "org_authenticated", from: "2026-09-01T00:00:00.000Z", to: "2026-09-28T23:59:59.999Z" });
    for (const query of ["from=2026-02-30", "from=2026-10-01&to=2026-09-01", "organizationId=org_other"]) {
      expect((await app.inject({ url: `/api/reports?${query}`, headers: { "x-test-auth": "yes" } })).statusCode).toBe(400);
    }
    expect(reports).toHaveBeenCalledTimes(1);
  } finally { await app.close(); }
});
