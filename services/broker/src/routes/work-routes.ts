import {
  randomUUID,
} from "node:crypto";
import { z } from "zod";
import {
  IncidentStateSchema,
  IncidentAttentionSchema,
  IncidentStatusSchema,
  IncidentClosureRequestSchema,
  ClaimedJobUpdateSchema,
  InvestigationCancellationAcceptanceSchema,
  InvestigationCommentPublicationSchema,
  InvestigationSessionCleanupUpdateSchema,
  InvestigationLeaseRenewalRequestSchema,
  EngineWorkspaceUpdateRequestSchema,
  JobQueueCleanupRequestSchema,
  JobStateSchema,
  RunModeSchema,
  JobUpdateSchema,
  ApprovalDecisionSchema,
  ApprovalTypeSchema,
  CommandEnvelopeSchema,
  CommandPayloadSchema,
  CONTRACT_VERSION,
  DuplicateResolutionDecisionSchema,
  ObservedErrorSchema,
  PORTS,
  partitionErrorEventBatch,
  TriageTaskUpdateSchema,
  T3SyncUpdateSchema,
  ProviderObjectReferenceSchema,
  type IncidentState,
  type IncidentStatus,
  type JobState,
} from "@faultline/contracts";
import { evaluateDeveloperAssignment } from "../developer-assignment.js";
import { agentConfigurationIsCurrent } from "../agent-configuration-relevance.js";
import type { BrokerRouteContext } from "./route-context.js";
import { JOB_LEASE_SECONDS } from "../job-state.js";
import { INCIDENT_SORTS, parseListSort, RUN_SORTS } from "../list-sort.js";
import { firstHeader, parseDateBoundary, positiveInteger } from "./route-utils.js";
import { registerRunConversationRoutes } from "./run-conversation-routes.js";
import { registerIncidentBulkRoutes } from "../incident-bulk-routes.js";
import { registerIncidentDetailRoutes } from "./incident-detail-routes.js";
import { registerPullRequestRefreshRoutes } from "./pull-request-refresh-routes.js";
import { registerPrBabysittingRoutes } from "./pr-babysitting-routes.js";
import { registerInvestigationLaunchRoutes } from "./investigation-launch-routes.js";
import { registerIncidentAttentionRoutes } from "./incident-attention-routes.js";
import { RunActivityRequestError } from "../run-activity-history.js";
import { registerReportsRoutes } from "./reports-routes.js";
import { registerOperatorRoutes } from "./operator-routes.js";
import { OneTimeT3SyncLimiter, requestOneTimeT3Sync } from "../t3-sync-once.js";

export function registerWorkRoutes(context: BrokerRouteContext): void {
  registerReportsRoutes(context);
  const { app, store, compatibilityMode, compatibilityMonitorAgentId, broadcast, authenticatedDeveloper, requirePortalPermission, requirePortalMutation, requireCompatibilityInternal, portalAuthor, portalOrganization, safeError, aggregateHealth, internalFetch, repositoryCatalogForPortal } = context;
  registerIncidentBulkRoutes(context);
  registerIncidentDetailRoutes(context);
  registerPullRequestRefreshRoutes(context);
  registerPrBabysittingRoutes(context);
  registerInvestigationLaunchRoutes(context);
  registerIncidentAttentionRoutes(context);
  registerOperatorRoutes(context);
  const oneTimeT3Sync = new OneTimeT3SyncLimiter();

app.get("/api/approvals", { preHandler: requirePortalPermission("approvals:view") }, async (request) => {
  const { status } = request.query as { status?: string };
  const allowed = ["pending", "approved", "rejected", "cancelled", "consumed"] as const;
  return store.listApprovals(
    portalOrganization(request),
    allowed.includes(status as typeof allowed[number]) ? status as typeof allowed[number] : undefined,
  );
});

app.get<{ Params: { id: string } }>("/api/approvals/:id", { preHandler: requirePortalPermission("approvals:view") }, async (request, reply) => {
  const detail = await store.getApprovalDetail(
    request.params.id,
    portalOrganization(request),
  );
  if (!detail) return reply.code(404).send({ error: "Approval not found" });
  return detail;
});

app.patch<{ Params: { id: string } }>("/api/approvals/:id", {
  preHandler: requirePortalMutation(
    "approvals:issue-publication",
    "approvals:change-request-publication",
  ),
}, async (request, reply) => {
  const parsed = ApprovalDecisionSchema.safeParse(request.body);
  if (!parsed.success) return reply.code(400).send({ error: "Invalid approval decision", issues: parsed.error.issues });
  try {
    const organizationId = portalOrganization(request);
    const pendingApproval = await store.getApproval(
      request.params.id,
      organizationId,
    );
    if (!pendingApproval) {
      return reply.code(404).send({ error: "Approval not found" });
    }
    const permission = pendingApproval.type === "issue-publication"
      ? "approvals:issue-publication" as const
      : "approvals:change-request-publication" as const;
    await requirePortalPermission(permission)(request, reply);
    if (reply.sent) return;
    const approval = await store.decideApproval(organizationId, request.params.id, parsed.data, portalAuthor(request));
    if (!approval) return reply.code(404).send({ error: "Approval not found" });
    broadcast("approval.updated", approval);
    return approval;
  } catch (error) {
    return reply.code(409).send({ error: safeError(error, "Approval could not be decided") });
  }
});

app.post<{ Params: { id: string } }>("/api/agent/jobs/:id/approvals", async (request, reply) => {
  const agent = await authenticatedDeveloper(request, reply);
  if (!agent) return;
  const body = (request.body ?? {}) as { type?: unknown; summary?: unknown };
  const type = ApprovalTypeSchema.safeParse(body.type);
  if (!type.success || typeof body.summary !== "string" || body.summary.trim().length < 1 || body.summary.length > 20_000) {
    return reply.code(400).send({ error: "A valid approval type and summary are required" });
  }
  const approval = await store.createApproval(agent, request.params.id, type.data, body.summary);
  if (!approval) return reply.code(404).send({ error: "Claimed job not found" });
  if (approval.status === "pending") {
    const job = await store.getJob(request.params.id, agent.organizationId);
    if (job && !job.claimedBy) {
      reply.header("x-faultline-approval-parked", "true");
    }
  }
  broadcast("approval.updated", approval);
  return reply.code(approval.status === "pending" ? 201 : 200).send(approval);
});

app.get<{ Params: { id: string; approvalId: string } }>("/api/agent/jobs/:id/approvals/:approvalId", async (request, reply) => {
  const agent = await authenticatedDeveloper(request, reply);
  if (!agent) return;
  const [approval, job] = await Promise.all([
    store.getApproval(request.params.approvalId, agent.organizationId),
    store.getJob(request.params.id, agent.organizationId),
  ]);
  if (!approval
    || approval.jobId !== request.params.id
    || !job
    || job.organizationId !== agent.organizationId
    || job.claimedBy !== agent.id) {
    return reply.code(404).send({ error: "Approval not found" });
  }
  return approval;
});

app.post<{ Params: { id: string; approvalId: string } }>("/api/agent/jobs/:id/approvals/:approvalId/consume", async (request, reply) => {
  const agent = await authenticatedDeveloper(request, reply);
  if (!agent) return;
  const approval = await store.consumeApproval(agent, request.params.id, request.params.approvalId);
  if (!approval) return reply.code(409).send({ error: "Approved approval record is unavailable for this claimed job" });
  broadcast("approval.updated", approval);
  return approval;
});

app.get("/api/incidents", { preHandler: requirePortalPermission("incidents:view") }, async (request) => {
  const query = request.query as Record<string, string | undefined>;
  const statuses = (query.status ?? "").split(",").flatMap((value) => {
    const parsed = IncidentStatusSchema.safeParse(value);
    return parsed.success ? [parsed.data as IncidentStatus] : [];
  });
  const states = (query.state ?? "").split(",").flatMap((value) => {
    const parsed = IncidentStateSchema.safeParse(value);
    return parsed.success ? [parsed.data as IncidentState] : [];
  });
  const dateFrom = parseDateBoundary(query.from, false);
  const dateTo = parseDateBoundary(query.to, true);
  return store.listIncidents({
    organizationId: portalOrganization(request),
    page: positiveInteger(query.page, 1),
    pageSize: Math.min(positiveInteger(query.pageSize, 20), 100),
    query: query.q,
    states,
    statuses,
    attention: query.attention === "true",
    attentionReason: IncidentAttentionSchema.shape.reason.safeParse(query.attentionReason).data,
    sourceId: query.sourceId,
    repositoryId: query.repositoryId,
    ...parseListSort(query, INCIDENT_SORTS),
    from: dateFrom,
    to: dateTo,
  });
});

app.get<{ Params: { id: string } }>("/api/incidents/:id/suppression-preview", { preHandler: requirePortalPermission("incidents:view") }, async (request, reply) => {
  const preview = await store.previewEventSignatureSuppression(
    portalOrganization(request),
    request.params.id,
  );
  if (!preview) return reply.code(404).send({ error: "Incident not found" });
  return preview;
});

const EventSignatureSuppressionRequestSchema = z.object({
  signature: z.string().regex(/^[0-9a-f]{16}$/),
  reason: z.string().trim().min(3).max(2_000),
  owner: z.string().trim().min(1).max(240),
  expiresAt: z.string().datetime({ offset: true }).optional(),
}).strict();

app.post<{ Params: { id: string } }>("/api/incidents/:id/suppressions", { preHandler: requirePortalMutation("incidents:suppress") }, async (request, reply) => {
  const parsed = EventSignatureSuppressionRequestSchema.safeParse(request.body ?? {});
  if (!parsed.success) return reply.code(400).send({ error: "Invalid event signature suppression", issues: parsed.error.issues });
  try {
    const result = await store.suppressEventSignature(
      portalOrganization(request),
      request.params.id,
      parsed.data,
      portalAuthor(request),
    );
    if (!result) return reply.code(404).send({ error: "Incident not found" });
    broadcast("incident.updated", result.incident);
    return reply.code(201).send(result);
  } catch (error) {
    return reply.code(409).send({ error: safeError(error, "Event signature could not be suppressed") });
  }
});

const EventSignatureSuppressionReversalSchema = z.object({
  reason: z.string().trim().min(3).max(2_000),
}).strict();

app.post<{ Params: { id: string; suppressionId: string } }>("/api/incidents/:id/suppressions/:suppressionId/revoke", { preHandler: requirePortalMutation("incidents:suppress") }, async (request, reply) => {
  const parsed = EventSignatureSuppressionReversalSchema.safeParse(request.body ?? {});
  if (!parsed.success) return reply.code(400).send({ error: "Invalid suppression reversal", issues: parsed.error.issues });
  const result = await store.revokeEventSignatureSuppression(
    portalOrganization(request),
    request.params.id,
    request.params.suppressionId,
    parsed.data.reason,
    portalAuthor(request),
  );
  if (!result) return reply.code(404).send({ error: "Event signature suppression not found" });
  broadcast("incident.updated", result.incident);
  return result;
});

app.post<{ Params: { id: string } }>("/api/incidents/:id/acknowledge", { preHandler: requirePortalMutation("incidents:acknowledge") }, async (request, reply) => {
  const incident = await store.acknowledgeIncident(portalOrganization(request), request.params.id, portalAuthor(request));
  if (!incident) return reply.code(404).send({ error: "Incident not found" });
  broadcast("incident.updated", incident);
  return incident;
});

app.post<{ Params: { id: string } }>("/api/incidents/:id/close", { preHandler: requirePortalMutation("incidents:acknowledge") }, async (request, reply) => {
  const parsed = IncidentClosureRequestSchema.safeParse(request.body ?? {});
  if (!parsed.success) return reply.code(400).send({ error: "Invalid incident closure", issues: parsed.error.issues });
  const incident = await store.closeIncident(
    portalOrganization(request),
    request.params.id,
    parsed.data,
    portalAuthor(request),
  );
  if (!incident) return reply.code(404).send({ error: "Incident not found" });
  broadcast("incident.updated", incident);
  return incident;
});

app.post<{ Params: { id: string } }>("/api/incidents/:id/reopen", { preHandler: requirePortalMutation("incidents:acknowledge") }, async (request, reply) => {
  const incident = await store.reopenIncident(
    portalOrganization(request),
    request.params.id,
    portalAuthor(request),
  );
  if (!incident) return reply.code(404).send({ error: "Incident not found" });
  broadcast("incident.updated", incident);
  return incident;
});

const IncidentLinkRequestSchema = z.object({
  otherIncidentId: z.string().trim().min(1).max(160),
}).strict();

const IncidentSeparateRequestSchema = z.object({
  fingerprint: z.string().trim().min(1).max(160).optional(),
}).strict();

for (const kind of ["merge", "mark-duplicate"] as const) {
  app.post<{ Params: { id: string } }>(`/api/incidents/:id/${kind}`, { preHandler: requirePortalMutation("incidents:acknowledge") }, async (request, reply) => {
    const parsed = IncidentLinkRequestSchema.safeParse(request.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: "Invalid incident correction", issues: parsed.error.issues });
    try {
      const incident = await store.linkIncidentDuplicate(
        portalOrganization(request),
        request.params.id,
        parsed.data.otherIncidentId,
        portalAuthor(request),
        kind,
      );
      if (!incident) return reply.code(404).send({ error: "Incident not found" });
      broadcast("incident.updated", incident);
      return incident;
    } catch (error) {
      return reply.code(409).send({ error: safeError(error, "Incident correction was rejected") });
    }
  });
}

app.post<{ Params: { id: string } }>("/api/incidents/:id/separate", { preHandler: requirePortalMutation("incidents:acknowledge") }, async (request, reply) => {
  const parsed = IncidentSeparateRequestSchema.safeParse(request.body ?? {});
  if (!parsed.success) return reply.code(400).send({ error: "Invalid incident correction", issues: parsed.error.issues });
  try {
    const incident = await store.separateIncident(
      portalOrganization(request),
      request.params.id,
      parsed.data,
      portalAuthor(request),
    );
    if (!incident) return reply.code(404).send({ error: "Incident not found" });
    broadcast("incident.updated", incident);
    return incident;
  } catch (error) {
    return reply.code(409).send({ error: safeError(error, "Incident correction was rejected") });
  }
});

app.post<{ Params: { id: string } }>("/api/incidents/:id/dismiss-suggestion", { preHandler: requirePortalMutation("incidents:acknowledge") }, async (request, reply) => {
  try {
    const incident = await store.dismissDuplicateSuggestion(
      portalOrganization(request),
      request.params.id,
      portalAuthor(request),
    );
    if (!incident) return reply.code(404).send({ error: "Incident not found" });
    broadcast("incident.updated", incident);
    return incident;
  } catch (error) {
    return reply.code(409).send({ error: safeError(error, "Incident correction was rejected") });
  }
});

app.post("/api/events/errors", { preHandler: requireCompatibilityInternal }, async (request, reply) => {
  const parsed = ObservedErrorSchema.safeParse(request.body);
  if (!parsed.success) return reply.code(400).send({ error: "Invalid error event", issues: parsed.error.issues });
  const result = await store.recordError(parsed.data);
  broadcast(result.created ? "incident.created" : "incident.updated", result.incident);
  return reply.code(result.created ? 201 : 200).send(result);
});

app.post("/api/events/errors/batch", { preHandler: requireCompatibilityInternal }, async (request, reply) => {
  const parsed = partitionErrorEventBatch(request.body);
  if (!parsed) return reply.code(400).send({ error: "Invalid error-event batch" });
  if (!parsed.events.length) {
    return { acknowledged: [], rejected: parsed.rejected };
  }
  const organizations = new Set(parsed.events.map((item) => item.error.organizationId));
  if (organizations.size !== 1) return reply.code(400).send({ error: "A batch must belong to exactly one organization" });
  const result = await store.recordErrorBatch([...organizations][0]!, parsed.events);
  for (const item of result.results) broadcast(item.created ? "incident.created" : "incident.updated", item.incident);
  return { acknowledged: result.acknowledged, rejected: parsed.rejected };
});

app.patch<{ Params: { id: string } }>("/api/triage/:id", { preHandler: requireCompatibilityInternal }, async (request, reply) => {
  const parsed = TriageTaskUpdateSchema.safeParse(request.body);
  if (!parsed.success) return reply.code(400).send({ error: "Invalid triage update", issues: parsed.error.issues });
  try {
    const outcome = await store.updateTriageTask(request.params.id, parsed.data);
    if (!outcome) return reply.code(404).send({ error: "Triage task not found" });
    if (outcome.incident) broadcast("incident.updated", outcome.incident);
    if (outcome.job) broadcast("job.queued", outcome.job);
    return outcome;
  } catch (error) {
    return reply.code(409).send({
      error: safeError(error, "Invalid triage state transition"),
    });
  }
});

app.post<{ Params: { id: string } }>("/api/agent/triage/:id/claim", async (request, reply) => {
  const agent = await authenticatedDeveloper(request, reply);
  if (!agent) return;
  if (agent.lifecycleState !== "active" || agent.readinessState !== "ready") {
    return reply.code(409).send({ error: "Developer station is not accepting new work" });
  }
  const capabilities = new Set(agent.capabilities.map((capability) => capability.id));
  const task = await store.claimNextTriageTask(
    agent.id,
    agent.organizationId,
    300,
    {
      nanoClass: capabilities.has("engine.classification.nano"),
      miniClass: capabilities.has("engine.classification.mini"),
      duplicateClass: capabilities.has("engine.classification.duplicate"),
    },
    request.params.id,
  );
  if (!task) return reply.code(204).send();
  broadcast("triage.claimed", { organizationId: task.organizationId, id: task.id, incidentId: task.incidentId, claimedBy: task.claimedBy });
  return task;
});

app.patch<{ Params: { id: string } }>("/api/agent/triage/:id", async (request, reply) => {
  const agent = await authenticatedDeveloper(request, reply);
  if (!agent) return;
  const parsed = TriageTaskUpdateSchema.safeParse(request.body);
  if (!parsed.success) return reply.code(400).send({ error: "Invalid triage update", issues: parsed.error.issues });
  const task = await store.getTriageTask(request.params.id);
  if (!task || task.claimedBy !== agent.id || task.organizationId !== agent.organizationId) return reply.code(404).send({ error: "Claimed triage task not found" });
  try {
    const outcome = await store.updateTriageTask(request.params.id, parsed.data);
    if (!outcome) return reply.code(409).send({
      error: "Triage lease is no longer owned by this station process",
    });
    if (outcome.incident) broadcast("incident.updated", outcome.incident);
    if (outcome.job) broadcast("job.queued", outcome.job);
    return outcome;
  } catch (error) {
    return reply.code(409).send({
      error: safeError(error, "Invalid triage state transition"),
    });
  }
});

app.get("/api/jobs", { preHandler: requirePortalPermission("investigations:view") }, async (request) => {
  const query = request.query as Record<string, string | undefined>;
  const states = (query.state ?? "").split(",").flatMap((value) => {
    const parsed = JobStateSchema.safeParse(value);
    return parsed.success ? [parsed.data as JobState] : [];
  });
  const ids = query.ids === undefined ? undefined : query.ids.split(",").filter(Boolean).slice(0, 100);
  const workspace = ["retained", "cleanup-pending", "removed", "missing", "unknown"].includes(query.workspace ?? "")
    ? query.workspace as "retained" | "cleanup-pending" | "removed" | "missing" | "unknown"
    : undefined;
  return store.listJobs({
    ids, workspace,
    modes: (query.mode ?? "").split(",").flatMap((value) => {
      const parsed = RunModeSchema.safeParse(value);
      return parsed.success ? [parsed.data] : [];
    }),
    incidentId: query.incidentId,
    developerId: query.developerId,
    repositoryId: query.repositoryId,
    organizationId: portalOrganization(request),
    page: positiveInteger(query.page, 1),
    pageSize: Math.min(positiveInteger(query.pageSize, 20), 100),
    query: query.q,
    states,
    archived: query.archived === "only" || query.archived === "include"
      ? query.archived
      : "exclude",
    includeUnstarted: query.unstarted === "include",
    ...parseListSort(query, RUN_SORTS),
  });
});

app.get<{ Params: { id: string } }>("/api/jobs/:id", { preHandler: requirePortalPermission("investigations:view") }, async (request, reply) => {
  const detail = await store.getRunDetail(
    request.params.id,
    portalOrganization(request),
  );
  if (!detail) return reply.code(404).send({ error: "Investigation not found" });
  return detail;
});

app.get<{
  Params: { id: string };
  Querystring: { threadId?: string; before?: string; after?: string; limit?: string; sync?: string };
}>("/api/jobs/:id/activity", { preHandler: requirePortalPermission("investigations:view") }, async (request, reply) => {
  const parsed = z.object({
    threadId: z.string().min(1).max(240).optional(), before: z.string().max(2_000).optional(),
    after: z.string().max(2_000).optional(), limit: z.coerce.number().int().min(1).max(100).default(100),
    sync: z.literal("1").optional(),
  }).safeParse(request.query);
  if (!parsed.success) return reply.code(400).send({ error: "Invalid transcript page request." });
  try {
    const page = await store.listRunActivity({ organizationId: portalOrganization(request), jobId: request.params.id,
      threadId: parsed.data.threadId, before: parsed.data.before, after: parsed.data.after, limit: parsed.data.limit });
    if (!page) return reply.code(404).send({ error: "Investigation not found" });
    // Readers without the console's presence stream may ask for one rate-limited transcript sync.
    return parsed.data.sync !== "1" ? page : { ...page, t3Sync: await requestOneTimeT3Sync({ store, limiter: oneTimeT3Sync,
      organizationId: portalOrganization(request), runId: request.params.id, actor: portalAuthor(request), onJobChanged: (job) => broadcast("job.updated", job) }) };
  } catch (error) {
    if (error instanceof RunActivityRequestError) return reply.code(400).send({ error: error.message });
    throw error;
  }
});

app.get<{
  Params: { id: string };
  Querystring: { cursor?: string; limit?: string };
}>("/api/jobs/:id/t3-sessions", { preHandler: requirePortalPermission("investigations:view") }, async (request, reply) => {
  const detail = await store.getRunDetail(
    request.params.id,
    portalOrganization(request),
  );
  if (!detail) return reply.code(404).send({ error: "Investigation not found" });
  const rawLimit = request.query.limit === undefined ? undefined : Number(request.query.limit);
  if (rawLimit !== undefined && (!Number.isInteger(rawLimit) || rawLimit < 1 || rawLimit > 100)) {
    return reply.code(400).send({ error: "Session page limit must be an integer from 1 to 100." });
  }
  return store.listT3Sessions(
    portalOrganization(request),
    request.params.id,
    { cursor: request.query.cursor, limit: rawLimit },
  );
});

app.patch<{ Params: { id: string } }>("/api/jobs/:id/archive", { preHandler: requirePortalMutation("investigations:manage") }, async (request, reply) => {
  const archived = (request.body as { archived?: unknown } | undefined)?.archived;
  if (typeof archived !== "boolean") {
    return reply.code(400).send({ error: "Archive state must be a boolean" });
  }
  try {
    const job = await store.setJobArchived(
      portalOrganization(request),
      request.params.id,
      portalAuthor(request),
      archived,
    );
    if (!job) return reply.code(404).send({ error: "Investigation not found" });
    broadcast("job.updated", job);
    return job;
  } catch (error) {
    return reply.code(409).send({
      error: safeError(error, "Investigation archive state could not be changed"),
    });
  }
});

app.delete<{ Params: { id: string } }>("/api/jobs/:id", { preHandler: requirePortalMutation("investigations:manage") }, async (request, reply) => {
  try {
    const result = await store.deleteArchivedJob(
      portalOrganization(request),
      request.params.id,
      portalAuthor(request),
    );
    if (!result) return reply.code(404).send({ error: "Investigation not found" });
    broadcast("job.deleted", { id: request.params.id }, portalOrganization(request));
    return result;
  } catch (error) {
    return reply.code(409).send({
      error: safeError(error, "Investigation could not be deleted"),
    });
  }
});

app.patch<{ Params: { id: string } }>("/api/jobs/:id", { preHandler: requireCompatibilityInternal }, async (request, reply) => {
  const parsed = JobUpdateSchema.safeParse(request.body);
  if (!parsed.success) return reply.code(400).send({ error: "Invalid job update", issues: parsed.error.issues });
  const job = await store.updateJob(request.params.id, parsed.data);
  if (!job) return reply.code(404).send({ error: "Job not found" });
  broadcast("job.updated", job);
  return job;
});

app.post<{ Params: { id: string } }>("/api/agent/jobs/:id/claim", async (request, reply) => {
  const agent = await authenticatedDeveloper(request, reply);
  if (!agent) return;
  const [desiredState, revisions, observedStates] = await Promise.all([
    store.getRepositoryDesiredState(agent.organizationId),
    store.listRepositoryDesiredStateRevisions(agent.organizationId, 500),
    store.listObservedStates(agent.organizationId),
  ]);
  const observed = observedStates.find((candidate) => candidate.agentId === agent.id);
  const assignment = evaluateDeveloperAssignment({
    agent,
    desiredState,
    observed,
    configurationCurrent: agentConfigurationIsCurrent(
      revisions,
      desiredState,
      agent,
      observed,
    ),
  });
  if (!assignment.eligible) {
    return reply.code(assignment.statusCode).send({ error: assignment.reason });
  }
  const job = await store.claimNextJob(
    agent.id,
    assignment.repositories,
    agent.organizationId,
    JOB_LEASE_SECONDS,
    assignment.maximumConcurrent,
    { jobId: request.params.id },
  );
  if (!job) return reply.code(204).send();
  broadcast("job.claimed", job);
  const publicUrl = process.env.FAULTLINE_PUBLIC_URL;
  return {
    ...job,
    ...(publicUrl
      ? {
          portalRunUrl: new URL(
            `/runs?run=${encodeURIComponent(job.id)}`,
            publicUrl,
          ).toString(),
        }
      : {}),
  };
});

app.patch<{ Params: { id: string } }>("/api/agent/jobs/:id", async (request, reply) => {
  const agent = await authenticatedDeveloper(request, reply);
  if (!agent) return;
  const parsed = ClaimedJobUpdateSchema.safeParse(request.body);
  if (!parsed.success) return reply.code(400).send({ error: "Invalid job update", issues: parsed.error.issues });
  const { claimAttempt, ...update } = parsed.data;
  try {
    const job = await store.updateJob(request.params.id, update, {
      organizationId: agent.organizationId,
      workerId: agent.id,
      claimAttempt,
    });
    if (!job) return reply.code(409).send({ error: "Investigation lease is no longer owned by this station process" });
    broadcast("job.updated", job);
    return job;
  } catch (error) {
    // 409 is reserved for a lost claim: the station treats it as "drop
    // this run silently". A rejected update on a live claim must surface
    // as a failure with its reason, so it is reported as 422.
    return reply.code(422).send({ error: safeError(error, "Invalid investigation progress transition") });
  }
});

app.get("/api/agent/t3-sync-demands", async (request, reply) => {
  const agent = await authenticatedDeveloper(request, reply);
  if (!agent) return;
  return store.listActiveT3SyncDemands(agent);
});

app.get<{ Params: { id: string } }>("/api/agent/t3-sync-demands/:id", async (request, reply) => {
  const agent = await authenticatedDeveloper(request, reply);
  if (!agent) return;
  const demand = await store.getActiveT3SyncDemand(agent, request.params.id);
  return demand ? demand : reply.code(204).send();
});

app.post<{ Params: { id: string } }>("/api/agent/jobs/:id/provider-audit/references", async (request, reply) => {
  const agent = await authenticatedDeveloper(request, reply);
  if (!agent) return;
  const parsed = z.object({ references: z.array(ProviderObjectReferenceSchema).max(200) }).safeParse(request.body);
  if (!parsed.success) return reply.code(400).send({ error: "Invalid provider audit references" });
  const references = await store.recordedProviderAuditReferences(agent, request.params.id, parsed.data.references);
  if (!references) return reply.code(404).send({ error: "Claimed job not found" });
  return references;
});

app.patch<{ Params: { id: string } }>("/api/agent/jobs/:id/t3-sync", async (request, reply) => {
  const agent = await authenticatedDeveloper(request, reply);
  if (!agent) return;
  const parsed = T3SyncUpdateSchema.safeParse(request.body);
  if (!parsed.success) {
    return reply.code(400).send({
      error: "Invalid T3 synchronization update",
      issues: parsed.error.issues,
    });
  }
  const job = await store.updateT3Sync(agent, request.params.id, parsed.data);
  if (!job) {
    return reply.code(404).send({
      error: "Retained T3 session is not owned by this station",
    });
  }
  broadcast("job.updated", job);
  return job;
});

app.post("/api/agent/jobs/leases", async (request, reply) => {
  const agent = await authenticatedDeveloper(request, reply);
  if (!agent) return;
  const parsed = InvestigationLeaseRenewalRequestSchema.safeParse(request.body);
  if (!parsed.success) {
    return reply.code(400).send({ error: "Invalid investigation lease renewal", issues: parsed.error.issues });
  }
  return store.renewJobLeases(agent, parsed.data.claims);
});

app.post<{ Params: { id: string } }>("/api/agent/jobs/:id/cancellation-acceptance", async (request, reply) => {
  const agent = await authenticatedDeveloper(request, reply);
  if (!agent) return;
  const parsed = InvestigationCancellationAcceptanceSchema.safeParse(request.body);
  if (!parsed.success || parsed.data.jobId !== request.params.id) {
    return reply.code(400).send({ error: "Invalid investigation cancellation acceptance" });
  }
  const job = await store.acceptJobCancellation(agent, parsed.data);
  if (!job) return reply.code(409).send({ error: "Investigation cancellation is not pending for this claim" });
  broadcast("job.updated", job);
  return job;
});

app.get<{ Params: { id: string } }>("/api/agent/jobs/:id/workspace", async (request, reply) => {
  const agent = await authenticatedDeveloper(request, reply);
  if (!agent) return;
  const detail = await store.getWorkspaceJob(agent, request.params.id);
  if (!detail) {
    return reply.code(404).send({ error: "Retained workspace not found" });
  }
  return detail;
});

app.patch<{ Params: { id: string } }>("/api/agent/jobs/:id/workspace", async (request, reply) => {
  const agent = await authenticatedDeveloper(request, reply);
  if (!agent) return;
  const parsed = EngineWorkspaceUpdateRequestSchema.safeParse(request.body);
  if (!parsed.success) {
    return reply.code(400).send({
      error: "Invalid retained workspace update",
      issues: parsed.error.issues,
    });
  }
  const job = await store.updateWorkspace(
    agent,
    request.params.id,
    parsed.data,
  );
  if (!job) {
    return reply.code(404).send({ error: "Retained workspace not found" });
  }
  broadcast("job.updated", job);
  return job;
});

app.patch<{ Params: { id: string } }>("/api/agent/jobs/:id/investigation-comment", async (request, reply) => {
  const agent = await authenticatedDeveloper(request, reply);
  if (!agent) return;
  const parsed = InvestigationCommentPublicationSchema.safeParse(request.body);
  if (!parsed.success) {
    return reply.code(400).send({
      error: "Invalid investigation comment publication",
      issues: parsed.error.issues,
    });
  }
  const job = await store.setInvestigationComment(
    agent,
    request.params.id,
    parsed.data,
  );
  if (!job) {
    return reply.code(404).send({
      error: "Investigation comment owner not found",
    });
  }
  broadcast("job.updated", job);
  return job;
});

app.patch<{ Params: { id: string } }>("/api/agent/jobs/:id/recurrence-comment", async (request, reply) => {
  const agent = await authenticatedDeveloper(request, reply);
  if (!agent) return;
  const parsed = InvestigationCommentPublicationSchema.safeParse(request.body);
  if (!parsed.success) {
    return reply.code(400).send({
      error: "Invalid recurrence comment publication",
      issues: parsed.error.issues,
    });
  }
  const job = await store.setRecurrenceComment(
    agent,
    request.params.id,
    parsed.data,
  );
  if (!job) {
    return reply.code(404).send({
      error: "Recurrence comment owner not found",
    });
  }
  broadcast("job.updated", job);
  return job;
});

app.get<{ Params: { id: string } }>("/api/agent/jobs/:id/investigation-result", async (request, reply) => {
  const agent = await authenticatedDeveloper(request, reply);
  if (!agent) return;
  const detail = await store.getAgentInvestigationResult(
    agent,
    request.params.id,
  );
  if (!detail) {
    return reply.code(404).send({
      error: "Investigation result owner not found",
    });
  }
  return detail;
});

app.get<{ Params: { id: string } }>("/api/agent/jobs/:id/ticket-closure", async (request, reply) => {
  const agent = await authenticatedDeveloper(request, reply);
  if (!agent) return;
  const { authorized, reason, bindings } = await store.authorizeTicketClosure(agent, request.params.id);
  return { authorized, ...(reason ? { reason } : {}), ...(bindings ? { bindings } : {}) };
});

app.get("/api/agent/session-cleanup", async (request, reply) => {
  const agent = await authenticatedDeveloper(request, reply);
  if (!agent) return;
  const candidates = await store.listSessionCleanupCandidates(agent);
  const publicUrl = process.env.FAULTLINE_PUBLIC_URL;
  return candidates.map((candidate) => ({
    ...candidate,
    ...(publicUrl
      ? {
          portalRunUrl: new URL(
            `/runs?run=${encodeURIComponent(candidate.job.id)}`,
            publicUrl,
          ).toString(),
        }
      : {}),
  }));
});

app.patch<{ Params: { id: string } }>("/api/agent/jobs/:id/session-cleanup", async (request, reply) => {
  const agent = await authenticatedDeveloper(request, reply);
  if (!agent) return;
  const parsed = InvestigationSessionCleanupUpdateSchema.safeParse(
    request.body,
  );
  if (!parsed.success) {
    return reply.code(400).send({
      error: "Invalid investigation session cleanup update",
      issues: parsed.error.issues,
    });
  }
  const job = await store.setSessionCleanup(
    agent,
    request.params.id,
    parsed.data,
  );
  if (!job) {
    return reply.code(404).send({
      error: "Investigation cleanup owner not found",
    });
  }
  broadcast("job.updated", job);
  const incident = await store.getIncident(job.incidentId, agent.organizationId);
  if (incident) broadcast("incident.updated", incident);
  return job;
});

app.patch<{ Params: { id: string } }>("/api/jobs/:id/priority", { preHandler: requirePortalMutation("investigations:manage") }, async (request, reply) => {
  const raw = (request.body as { priority?: unknown } | undefined)?.priority;
  const priority = raw === null || raw === undefined ? undefined : Number(raw);
  if (priority !== undefined && (!Number.isInteger(priority) || priority < 1 || priority > 100)) {
    return reply.code(400).send({ error: "Manual priority must be an integer from 1 to 100, or null" });
  }
  const job = await store.setJobPriority(portalOrganization(request), request.params.id, priority, portalAuthor(request));
  if (!job) return reply.code(404).send({ error: "Investigation not found" });
  broadcast("job.updated", job);
  return job;
});

app.post<{ Params: { id: string } }>("/api/jobs/:id/cancel", { preHandler: requirePortalMutation("investigations:manage") }, async (request, reply) => {
  const existing = await store.getJob(
    request.params.id,
    portalOrganization(request),
  );
  if (!existing) return reply.code(404).send({ error: "Investigation not found" });
  const job = await store.cancelJob(portalOrganization(request), request.params.id, portalAuthor(request));
  if (!job) return reply.code(409).send({ error: "Investigation is already terminal" });
  if (existing.claimedBy && job?.state !== "cancelled") {
    const now = new Date().toISOString();
    await store.createCommand(CommandEnvelopeSchema.parse({
      schemaVersion: CONTRACT_VERSION,
      commandId: `cmd_${randomUUID()}`,
      organizationId: portalOrganization(request),
      target: { kind: "agent", agentId: existing.claimedBy },
      type: "developer.investigation.cancel",
      payload: { type: "developer.investigation.cancel", data: { runId: existing.id } },
      requestedBy: portalAuthor(request),
      requestedAt: now,
      expiresAt: new Date(Date.now() + 60 * 60_000).toISOString(),
      idempotencyKey: `cancel-${existing.id}`,
      correlationId: `job_${existing.id}`,
      traceId: `trace_${randomUUID()}`,
      approvalIds: [],
    }));
  }
  broadcast("job.updated", job);
  return reply.code(202).send(job);
});

app.post<{ Params: { id: string } }>("/api/jobs/:id/duplicate-resolution", { preHandler: requirePortalMutation("investigations:manage") }, async (request, reply) => {
  const parsed = DuplicateResolutionDecisionSchema.safeParse(request.body);
  if (!parsed.success) return reply.code(400).send({ error: "Invalid duplicate resolution", issues: parsed.error.issues });
  try {
    const job = await store.resolvePossibleDuplicate(portalOrganization(request), request.params.id, parsed.data, portalAuthor(request));
    if (!job) return reply.code(409).send({ error: "Only a held possible-duplicate run can be resolved" });
    broadcast("job.updated", job);
    return job;
  } catch (error) {
    return reply.code(400).send({ error: safeError(error, "Duplicate decision could not be recorded") });
  }
});

app.post("/api/jobs/queue/cleanup", { preHandler: requirePortalMutation("investigations:cleanup") }, async (request, reply) => {
  const cleanup = JobQueueCleanupRequestSchema.safeParse(request.body);
  if (!cleanup.success) {
    return reply.code(400).send({
      error: "Invalid investigation queue cleanup request",
      issues: cleanup.error.issues,
    });
  }
  const result = await store.removeQueuedJobs(
    portalOrganization(request),
    portalAuthor(request),
    cleanup.data,
  );
  broadcast("job.queue.cleaned", result, portalOrganization(request));
  return result;
});

app.get("/api/system/health", { preHandler: requirePortalPermission("agents:view") }, async (request) => aggregateHealth(portalOrganization(request)));

app.post("/api/system/test-event", { preHandler: requirePortalMutation("operations:execute") }, async (request, reply) => {
  const organizationId = portalOrganization(request);
  const desired = await store.getRepositoryDesiredState(organizationId);
  const repository = desired.configuration.repositories[0];
  const result = await store.recordError(ObservedErrorSchema.parse({
    organizationId,
    source: "manual",
    service: repository?.associations.services[0] ?? "faultline-test",
    environment: "staging",
    severity: "error",
    message: `Faultline synthetic validation event ${randomUUID()}`,
    occurredAt: new Date().toISOString(),
    repository: repository ? { slug: repository.slug, defaultBranch: repository.defaultBranch } : undefined,
    attributes: { synthetic: "true", requestedBy: portalAuthor(request) },
  }));
  broadcast(result.created ? "incident.created" : "incident.updated", result.incident);
  return reply.code(202).send({ accepted: true, incidentId: result.incident.id });
});

app.post("/api/system/codex-auth/refresh", { preHandler: requirePortalMutation("operations:execute") }, async (request, reply) => {
  const organizationId = portalOrganization(request);
  const agents = (await store.listAgents(organizationId)).filter((agent) => agent.type === "developer" && agent.status === "active");
  if (agents.length) {
    const now = new Date().toISOString();
    await Promise.all(agents.map((agent) => store.createCommand(CommandEnvelopeSchema.parse({
      schemaVersion: CONTRACT_VERSION, commandId: `cmd_${randomUUID()}`, organizationId,
      target: { kind: "agent", agentId: agent.id }, type: "developer.engine.usage.refresh",
      payload: { type: "developer.engine.usage.refresh", data: {} }, requestedBy: portalAuthor(request), requestedAt: now,
      idempotencyKey: `${firstHeader(request.headers["idempotency-key"])}:${agent.id}`, correlationId: `engine_${randomUUID()}`,
      traceId: `trace_${randomUUID()}`, approvalIds: [],
    }))));
    const observed = await store.listObservedStates(organizationId);
    const active = observed.flatMap((state) => state.engineAccounts?.accounts ?? []).find((account) => account.active && account.authenticated);
    return reply.code(202).send({ authenticated: Boolean(active), detail: `Usage refresh queued for ${agents.length} developer station${agents.length === 1 ? "" : "s"}.` });
  }
  if (!compatibilityMode) return reply.code(503).send({ error: "No enrolled developer station is available" });
  const response = await internalFetch(`http://127.0.0.1:${PORTS.developer}/api/auth/refresh`, { method: "POST" });
  if (!response.ok) return reply.code(503).send({ error: "No developer station is available" });
  return response.json();
});

app.post(
  "/api/system/monitor/commands",
  { preHandler: requirePortalMutation("operations:execute") },
  async (request, reply) => {
    if (!compatibilityMode) {
      return reply
        .code(404)
        .send({ error: "The local compatibility monitor is disabled" });
    }
    const body = (request.body ?? {}) as {
      targetId?: unknown;
      payload?: unknown;
    };
    if (body.targetId !== compatibilityMonitorAgentId) {
      return reply.code(400).send({ error: "Unknown local monitor target" });
    }
    const payload = CommandPayloadSchema.safeParse(body.payload);
    if (
      !payload.success ||
      ![
        "monitor.source.test",
        "monitor.source.pause",
        "monitor.source.resume",
      ].includes(payload.data.type)
    ) {
      return reply.code(400).send({ error: "Invalid local monitor command" });
    }
    const response = await internalFetch(
      `http://127.0.0.1:${PORTS.monitor}/api/source-command`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload.data),
      },
      60_000,
    ).catch(() => undefined);
    if (!response?.ok) {
      return reply
        .code(503)
        .send({ error: "The local monitor is not available" });
    }
    return response.json();
  },
);

app.get("/api/system/repositories", { preHandler: requirePortalPermission("configuration:view") }, async (request) => {
  return repositoryCatalogForPortal(request);
});

registerRunConversationRoutes(context);
}
