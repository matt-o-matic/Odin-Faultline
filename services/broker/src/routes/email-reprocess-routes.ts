import { EmailReprocessRequestSchema } from "@faultline/contracts";
import type { BrokerRouteContext } from "./route-context.js";

export function registerEmailReprocessRoutes(context: BrokerRouteContext): void {
  const { app, store, requirePortalPermission, requirePortalMutation, portalAuthor, portalOrganization, safeError } = context;

  app.post(
    "/api/email-ingestion/reprocess",
    { preHandler: requirePortalMutation("email-intake:manage") },
    async (request, reply) => {
      const parsed = EmailReprocessRequestSchema.safeParse(request.body);
      if (!parsed.success)
        return reply.code(400).send({ error: "A valid reprocess request is required", issues: parsed.error.issues });
      if (!context.startEmailReprocess)
        return reply.code(503).send({ error: "Email reprocessing is unavailable" });
      try {
        return await context.startEmailReprocess({ organizationId: portalOrganization(request), actor: portalAuthor(request), request: parsed.data });
      } catch (error) {
        return reply.code(409).send({ error: safeError(error, "Email reprocessing could not start") });
      }
    },
  );

  app.get<{ Params: { jobId: string } }>(
    "/api/email-ingestion/reprocess/:jobId",
    { preHandler: requirePortalPermission("email-intake:manage") },
    async (request, reply) => {
      const job = await store.getEmailReprocessJob(portalOrganization(request), request.params.jobId);
      return job ?? reply.code(404).send({ error: "Email reprocess job not found" });
    },
  );
}
