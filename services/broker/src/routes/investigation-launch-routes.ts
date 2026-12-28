import { InvestigationLaunchRequestSchema } from "@faultline/contracts";
import type { InvestigationLaunchSelection } from "../investigation-launch-options.js";
import { isTenantQuotaExceededError } from "../tenant-limits.js";
import type { BrokerRouteContext } from "./route-context.js";

export function registerInvestigationLaunchRoutes(
  context: BrokerRouteContext,
): void {
  const {
    app,
    store,
    broadcast,
    requirePortalPermission,
    requirePortalMutation,
    portalAuthor,
    portalOrganization,
    safeError,
  } = context;

  app.get<{ Params: { id: string } }>(
    "/api/incidents/:id/investigation-launch-options",
    { preHandler: requirePortalPermission("investigations:view") },
    async (request, reply) => {
      const { jobId } = request.query as { jobId?: string };
      const options = await store.getInvestigationLaunchOptions(
        request.params.id,
        portalOrganization(request),
        jobId,
      );
      if (!options) return reply.code(404).send({ error: "Incident not found" });
      return options;
    },
  );

  app.post<{ Params: { id: string } }>(
    "/api/incidents/:id/jobs",
    { preHandler: requirePortalMutation("investigations:manage") },
    async (request, reply) => {
      const parsed = InvestigationLaunchRequestSchema.safeParse(
        request.body ?? {},
      );
      if (!parsed.success) {
        return reply.code(400).send({
          error: "Invalid investigation launch request",
          issues: parsed.error.issues,
        });
      }
      const organizationId = portalOrganization(request);
      const detail = await store.getIncidentDetail(
        request.params.id,
        organizationId,
      );
      if (!detail) return reply.code(404).send({ error: "Incident not found" });
      if (
        !detail.manualStart.allowed
        && !(detail.manualStart.code === "repository-unmapped"
          && parsed.data.repositorySlug)
      ) {
        return reply.code(409).send({
          error: detail.manualStart.reason,
          code: detail.manualStart.code,
          investigationId: detail.investigation?.id,
        });
      }
      const restartable = detail.investigation
        && detail.investigation.incidentId === request.params.id
        && ["blocked", "cancelled", "duplicate", "failed"].includes(
          detail.investigation.state,
        );
      const selection = launchSelection(parsed.data, portalAuthor(request));
      try {
        const job = restartable
          ? await store.retryJob(
              organizationId,
              detail.investigation!.id,
              portalAuthor(request),
              parsed.data.preSteeringInstructions?.trim() || undefined,
              selection,
            )
          : await store.createJob(
              request.params.id,
              organizationId,
              parsed.data.preSteeringInstructions?.trim() || undefined,
              selection,
            );
        if (!job) {
          return reply.code(409).send({
            error: "The incident could not be queued. Refresh and try again.",
          });
        }
        broadcast("job.queued", job);
        return reply.code(202).send(job);
      } catch (error) {
        if (isTenantQuotaExceededError(error)) throw error;
        return reply.code(409).send({
          error: safeError(error, "The incident could not be queued"),
        });
      }
    },
  );

  app.post<{ Params: { id: string } }>(
    "/api/jobs/:id/retry",
    { preHandler: requirePortalMutation("investigations:manage") },
    async (request, reply) => {
      const parsed = InvestigationLaunchRequestSchema.safeParse(
        request.body ?? {},
      );
      if (!parsed.success) {
        return reply.code(400).send({
          error: "Invalid investigation launch request",
          issues: parsed.error.issues,
        });
      }
      try {
        const job = await store.retryJob(
          portalOrganization(request),
          request.params.id,
          portalAuthor(request),
          parsed.data.preSteeringInstructions?.trim() || undefined,
          launchSelection(parsed.data, portalAuthor(request)),
        );
        if (!job) {
          return reply.code(409).send({
            error:
              "Only blocked, cancelled, duplicate, or failed investigations can be retried",
          });
        }
        broadcast("job.queued", job);
        return reply.code(202).send(job);
      } catch (error) {
        if (isTenantQuotaExceededError(error)) throw error;
        return reply.code(409).send({
          error: safeError(error, "The investigation could not be retried"),
        });
      }
    },
  );
}

function launchSelection(
  input: {
    combinedIncidentIds?: string[];
    autoBabysitPr?: boolean;
    repositorySlug?: string;
    engineRouteOverride?: { adapterId: string; modelId: string } | null;
  },
  actor: string,
): InvestigationLaunchSelection | undefined {
  if (!input.combinedIncidentIds?.length && !input.repositorySlug && !Object.hasOwn(input, "engineRouteOverride")
    && input.autoBabysitPr === undefined) {
    return undefined;
  }
  return {
    actor,
    ...(input.combinedIncidentIds?.length ? { combinedIncidentIds: input.combinedIncidentIds } : {}),
    ...(input.autoBabysitPr !== undefined ? { autoBabysitPr: input.autoBabysitPr } : {}),
    ...(input.repositorySlug
      ? { repositorySlug: input.repositorySlug }
      : {}),
    ...(Object.hasOwn(input, "engineRouteOverride")
      ? {
          engineRouteOverride: input.engineRouteOverride,
          engineRouteOverrideSpecified: true,
        }
      : {}),
  };
}
