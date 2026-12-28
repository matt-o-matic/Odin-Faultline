import { randomUUID } from "node:crypto";
import { CommandEnvelopeSchema, CONTRACT_VERSION, ProviderObjectReferenceSchema } from "@faultline/contracts";
import type { BrokerRouteContext } from "./route-context.js";

export function registerPullRequestRefreshRoutes(context: BrokerRouteContext): void {
  const { app, store, requirePortalMutation, requirePortalPermission, portalOrganization,
    portalAuthor, authenticatedDeveloper, broadcast, safeError } = context;

  app.post<{ Params: { id: string } }>("/api/incidents/:id/pull-request/refresh", {
    preHandler: requirePortalMutation("investigations:manage"),
  }, async (request, reply) => {
    const organizationId = portalOrganization(request);
    const detail = await store.getIncidentDetail(request.params.id, organizationId);
    if (!detail) return reply.code(404).send({ error: "Incident not found" });
    const job = detail.investigation;
    const references = job?.providerReferences.filter((reference) => reference.kind === "pull-request") ?? [];
    const reference = detail.incident.pullRequestUrl
      ? references.find((candidate) => candidate.url === detail.incident.pullRequestUrl)
      : references.length === 1 ? references[0] : undefined;
    const ownerId = job?.claimedBy ?? job?.engineWorkspace?.stationId;
    if (!job || job.archivedAt || !ownerId || !reference) {
      return reply.code(409).send({ error: "This incident has no recorded PR on a run owned by a Developer." });
    }
    const agent = (await store.listAgents(organizationId)).find((candidate) => candidate.id === ownerId);
    if (!agent || agent.type !== "developer" || agent.status !== "active") {
      return reply.code(409).send({ error: "The owning Developer is unavailable." });
    }
    if (!agent.capabilities.some((capability) => capability.id === "developer.investigation.refresh-pr" && capability.version >= 1)) {
      return reply.code(409).send({ error: "Update the owning Developer to enable manual PR checks." });
    }
    try {
      const command = await store.createCommand(CommandEnvelopeSchema.parse({
        schemaVersion: CONTRACT_VERSION, organizationId, commandId: `cmd_${randomUUID()}`,
        target: { kind: "agent", agentId: agent.id },
        type: "developer.investigation.refresh-pr",
        payload: { type: "developer.investigation.refresh-pr", data: {
          runId: job.id, incidentId: detail.incident.id, referenceUrl: reference.url,
        } },
        requestedBy: portalAuthor(request), requestedAt: new Date().toISOString(),
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
        idempotencyKey: `refresh-pr-${job.id}-${randomUUID()}`,
        correlationId: job.correlationId, traceId: `trace_${randomUUID()}`, approvalIds: [],
      }));
      return reply.code(202).send({ commandId: command.envelope.commandId });
    } catch (error) {
      return reply.code(409).send({ error: safeError(error, "The PR check could not be requested") });
    }
  });

  app.get<{ Params: { id: string; commandId: string } }>("/api/incidents/:id/pull-request/refresh/:commandId", {
    preHandler: requirePortalPermission("incidents:view"),
  }, async (request, reply) => {
    const command = await store.getCommand(portalOrganization(request), request.params.commandId);
    if (!command || command.envelope.payload.type !== "developer.investigation.refresh-pr"
      || command.envelope.payload.data.incidentId !== request.params.id) {
      return reply.code(404).send({ error: "PR check not found" });
    }
    return { state: command.state, message: command.message };
  });

  app.patch<{ Params: { id: string } }>("/api/agent/jobs/:id/pull-request", async (request, reply) => {
    const agent = await authenticatedDeveloper(request, reply);
    if (!agent) return;
    const parsed = ProviderObjectReferenceSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: "Invalid PR status" });
    try {
      const job = await store.setPullRequestStatus(agent, request.params.id, parsed.data);
      if (!job) return reply.code(404).send({ error: "Investigation owner not found" });
      broadcast("job.updated", job);
      const incident = await store.getIncident(job.incidentId, agent.organizationId);
      if (incident) broadcast("incident.updated", incident);
      return { status: job.providerReferences.find((reference) => reference.url === parsed.data.url)?.status };
    } catch (error) {
      return reply.code(409).send({ error: safeError(error, "PR status could not be saved") });
    }
  });
}
