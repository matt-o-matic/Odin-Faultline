import Fastify from "fastify";
import { afterEach, expect, it, vi } from "vitest";
import { registerIncidentAttentionRoutes } from "./incident-attention-routes.js";
import type { BrokerRouteContext } from "./route-context.js";
import { IncidentAttentionSummary } from "../incident-attention-summary.js";

const applications: ReturnType<typeof Fastify>[] = [];
afterEach(async () => {
  await Promise.all(applications.splice(0).map(app => app.close()));
  vi.restoreAllMocks();
});

function harness() {
  const app = Fastify();
  applications.push(app);
  const listIncidents = vi.fn(async (options: { organizationId: string; operatorHoldOnly?: boolean }) => ({
    total: options.organizationId === "org_other" ? 8 : options.operatorHoldOnly ? 1 : 3,
  }));
  const summary = new IncidentAttentionSummary({ listIncidents } as unknown as BrokerRouteContext["store"]);
  app.addHook("onClose", async () => summary.close());
  registerIncidentAttentionRoutes({
    app,
    store: { listIncidents },
    attentionSummary: summary,
    requirePortalPermission: () => async (request: import("fastify").FastifyRequest, reply: import("fastify").FastifyReply) => {
      if (request.headers["x-denied"]) return reply.code(403).send({ error: "Permission denied" });
    },
    portalOrganization: (request: import("fastify").FastifyRequest) => String(request.headers["x-organization"] ?? "org_one"),
  } as unknown as BrokerRouteContext);
  return { app, listIncidents, summary };
}

it("coalesces concurrent counts, caches zero results, and refreshes after expiry", async () => {
  const { app, listIncidents, summary } = harness();
  const now = vi.spyOn(Date, "now").mockReturnValue(10_000);
  const pending: Array<(value: { total: number }) => void> = [];
  listIncidents.mockImplementation(() => new Promise(resolve => { pending.push(resolve); }));
  await app.ready();
  const responses = Array.from({ length: 20 }, () => app.inject({ url: "/api/incidents/attention" }));
  const completed = Promise.all(responses);
  await vi.waitFor(() => expect(listIncidents).toHaveBeenCalledTimes(2));
  now.mockReturnValue(20_000);
  const whilePending = app.inject({ url: "/api/incidents/attention" });
  await new Promise(resolve => setImmediate(resolve));
  expect(listIncidents).toHaveBeenCalledTimes(2);
  pending.forEach(resolve => resolve({ total: 0 }));
  for (const response of [...await completed, await whilePending]) {
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ total: 0, operatorHolds: 0 });
  }
  now.mockReturnValue(24_999);
  summary.invalidate("incident.updated", "org_one");
  expect((await app.inject({ url: "/api/incidents/attention" })).json()).toEqual({ total: 0, operatorHolds: 0 });
  expect(listIncidents).toHaveBeenCalledTimes(2);
  now.mockReturnValue(25_000);
  listIncidents.mockResolvedValue({ total: 2 });
  expect((await app.inject({ url: "/api/incidents/attention" })).json()).toEqual({ total: 2, operatorHolds: 2 });
  expect(listIncidents).toHaveBeenCalledTimes(4);
});

it("keeps cached counts tenant scoped and still checks permissions", async () => {
  const { app, listIncidents } = harness();
  expect((await app.inject({ url: "/api/incidents/attention" })).json()).toEqual({ total: 3, operatorHolds: 1 });
  expect((await app.inject({ url: "/api/incidents/attention", headers: { "x-organization": "org_other" } })).json()).toEqual({ total: 8, operatorHolds: 8 });
  expect((await app.inject({ url: "/api/incidents/attention", headers: { "x-denied": "yes" } })).statusCode).toBe(403);
  expect(listIncidents).toHaveBeenCalledTimes(4);
});

it("does not retain a failed count", async () => {
  const { app, listIncidents } = harness();
  listIncidents.mockRejectedValueOnce(new Error("Database unavailable"));
  expect((await app.inject({ url: "/api/incidents/attention" })).statusCode).toBe(500);
  expect((await app.inject({ url: "/api/incidents/attention" })).json()).toEqual({ total: 3, operatorHolds: 1 });
  expect(listIncidents).toHaveBeenCalledTimes(4);
});
