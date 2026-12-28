import Fastify from "fastify";
import { afterEach, expect, it, vi } from "vitest";
import { registerWorkRoutes } from "./work-routes.js";
import type { BrokerRouteContext } from "./route-context.js";

const apps: Array<ReturnType<typeof Fastify>> = [];
afterEach(async () => { await Promise.all(apps.splice(0).map((app) => app.close())); });

it("keeps transcript scope bound to the authenticated organization and path despite query overrides", async () => {
  const app = Fastify(); apps.push(app);
  const listRunActivity = vi.fn().mockResolvedValue({ items: [], liveCursor: "cursor", hasMore: false });
  const requirePortalPermission = vi.fn(() => async () => undefined);
  registerWorkRoutes({ app, store: { listRunActivity }, requirePortalPermission,
    requirePortalMutation: () => async () => undefined,
    portalOrganization: () => "org_authenticated", safeError: () => "error",
  } as unknown as BrokerRouteContext);
  const response = await app.inject({ method: "GET", url: "/api/jobs/job_allowed/activity?organizationId=org_foreign&jobId=job_foreign&threadId=thread_selected" });
  expect(response.statusCode).toBe(200);
  expect(listRunActivity).toHaveBeenCalledWith({ organizationId: "org_authenticated", jobId: "job_allowed", threadId: "thread_selected",
    before: undefined, after: undefined, limit: 100 });
  expect(requirePortalPermission).toHaveBeenCalledWith("investigations:view");
  expect((await app.inject({ method: "GET", url: "/api/jobs/job_allowed/activity?limit=101" })).statusCode).toBe(400);
  expect(listRunActivity).toHaveBeenCalledTimes(1);
});
