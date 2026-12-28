import { IncidentBulkUpdateRequestSchema } from "@faultline/contracts";
import type { BrokerRouteContext } from "./routes/route-context.js";

export function registerIncidentBulkRoutes(context: BrokerRouteContext): void {
  const {
    app,
    store,
    broadcast,
    requirePortalMutation,
    portalAuthor,
    portalOrganization,
  } = context;
  app.post("/api/incidents/bulk-update", {
    preHandler: requirePortalMutation("incidents:acknowledge"),
  }, async (request, reply) => {
    const parsed = IncidentBulkUpdateRequestSchema.safeParse(request.body ?? {});
    if (!parsed.success) {
      return reply.code(400).send({
        error: "Invalid incident bulk update",
        issues: parsed.error.issues,
      });
    }
    const result = await store.bulkUpdateIncidents(
      portalOrganization(request),
      parsed.data,
      portalAuthor(request),
    );
    for (const incident of result.updated) {
      broadcast("incident.updated", incident);
    }
    return result;
  });
}
