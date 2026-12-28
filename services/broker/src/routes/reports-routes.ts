import { z } from "zod";
import type { BrokerRouteContext } from "./route-context.js";

const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine((value) => {
  const time = Date.parse(`${value}T00:00:00.000Z`);
  return Number.isFinite(time) && new Date(time).toISOString().slice(0, 10) === value;
});
const querySchema = z.object({ from: date.optional(), to: date.optional() }).strict()
  .refine((value) => !value.from || !value.to || value.from <= value.to, "Start date must precede end date");

export function registerReportsRoutes(context: Pick<BrokerRouteContext, "app" | "store" | "requirePortalPermission" | "portalOrganization">) {
  const { app, store, requirePortalPermission, portalOrganization } = context;
  app.get("/api/reports", { preHandler: requirePortalPermission("incidents:view") }, async (request, reply) => {
    const parsed = querySchema.safeParse(request.query);
    if (!parsed.success) return reply.code(400).send({ error: "Use valid YYYY-MM-DD date boundaries, with from before to." });
    return store.reports({ organizationId: portalOrganization(request),
      ...(parsed.data.from ? { from: `${parsed.data.from}T00:00:00.000Z` } : {}),
      ...(parsed.data.to ? { to: `${parsed.data.to}T23:59:59.999Z` } : {}),
    });
  });
}
