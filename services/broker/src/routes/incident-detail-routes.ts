import { z } from "zod";
import { JevFeedbackRequestSchema } from "@faultline/contracts";
import { jevMode } from "../jev-mode.js";
import type { BrokerRouteContext } from "./route-context.js";
import { positiveInteger } from "./route-utils.js";

const IncidentRepositoryOverrideRequestSchema = z.object({
  repositorySlug: z.string().regex(/^[\w.-]+\/[\w.-]+$/).nullable(),
}).strict();

export function registerIncidentDetailRoutes(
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

  app.get<{ Params: { id: string } }>("/api/incidents/:id", {
    preHandler: requirePortalPermission("incidents:view"),
  }, async (request, reply) => {
    const detail = await store.getIncidentDetail(
      request.params.id,
      portalOrganization(request),
    );
    if (!detail) return reply.code(404).send({ error: "Incident not found" });
    return detail;
  });

  app.post<{ Params: { id: string } }>("/api/incidents/:id/jev-assessments", {
    preHandler: requirePortalMutation("investigations:manage"),
  }, async (request, reply) => {
    if (jevMode() === "off") return reply.code(409).send({ error: "Jev recommendations are off" });
    const assessment = await store.rerunJevAssessment(
      portalOrganization(request), request.params.id,
    );
    if (!assessment) return reply.code(404).send({ error: "Incident not found" });
    return assessment;
  });

  app.patch<{ Params: { id: string; assessmentId: string } }>(
    "/api/incidents/:id/jev-assessments/:assessmentId/feedback",
    { preHandler: requirePortalMutation("investigations:manage") },
    async (request, reply) => {
      const parsed = JevFeedbackRequestSchema.safeParse(request.body);
      if (!parsed.success) return reply.code(400).send({ error: "Invalid feedback" });
      const assessment = await store.recordJevFeedback(
        portalOrganization(request), request.params.id,
        request.params.assessmentId, parsed.data.verdict,
        parsed.data.note, portalAuthor(request),
      );
      if (!assessment) return reply.code(404).send({ error: "Assessment not found" });
      return assessment;
    },
  );

  for (const relation of ["duplicates", "combined"] as const) app.get<{
    Params: { id: string };
    Querystring: { page?: string; pageSize?: string };
  }>(`/api/incidents/:id/${relation}`, {
    preHandler: requirePortalPermission("incidents:view"),
  }, async (request, reply) => {
    const page = positiveInteger(request.query.page, 1);
    const pageSize = Math.min(
      positiveInteger(request.query.pageSize, 25),
      50,
    );
    const result = await store.listIncidentLinkedDuplicates(
      portalOrganization(request),
      request.params.id,
      page,
      pageSize,
      relation === "combined" ? "combined" : "duplicate",
    );
    if (!result) return reply.code(404).send({ error: "Incident not found" });
    return result;
  });

  // Sibling incidents split from the same email, so an operator can pick
  // several and investigate them in one run from this incident.
  app.get<{ Params: { id: string } }>("/api/incidents/:id/email-siblings", {
    preHandler: requirePortalPermission("incidents:view"),
  }, async (request, reply) => {
    const result = await store.listIncidentEmailSiblings(
      portalOrganization(request),
      request.params.id,
    );
    if (!result) return reply.code(404).send({ error: "Incident not found" });
    return result;
  });

  app.patch<{ Params: { id: string } }>("/api/incidents/:id/repository", {
    preHandler: requirePortalMutation("investigations:manage"),
  }, async (request, reply) => {
    const parsed = IncidentRepositoryOverrideRequestSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({
        error: "Invalid incident repository override",
        issues: parsed.error.issues,
      });
    }
    try {
      const incident = await store.setIncidentRepositoryOverride(
        portalOrganization(request),
        request.params.id,
        parsed.data.repositorySlug ?? undefined,
        portalAuthor(request),
      );
      if (!incident) return reply.code(404).send({ error: "Incident not found" });
      broadcast("incident.updated", incident);
      return incident;
    } catch (error) {
      return reply.code(409).send({
        error: safeError(error, "Incident repository could not be changed"),
      });
    }
  });
}
