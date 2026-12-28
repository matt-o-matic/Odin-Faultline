import { randomUUID } from "node:crypto";
import {
  AGENT_TRANSPORT_VERSION,
  AgentCommandUpdateSchema,
  AgentSessionIdSchema,
  AgentObservedStateSchema,
  AgentTokenRequestSchema,
  AgentDeviceKeyRotationRequestSchema,
  CommandEnvelopeSchema,
  CommandHistoryQuerySchema,
  CONTRACT_VERSION,
  type ErrorEventBatchAcknowledgement,
  SUPPORTED_CONTRACT_VERSIONS,
  ObservedErrorSchema,
  partitionErrorEventBatch,
} from "@faultline/contracts";
import type { BrokerRouteContext } from "./route-context.js";
import { agentRepositoryDesiredState } from "../agent-desired-state.js";
import { registerArtifactRoutes } from "./artifact-routes.js";
import { registerAgentTransportRoutes } from "./agent-transport-routes.js";
import { registerLegacyAgentEnrollmentRoutes } from "./legacy-agent-enrollment-routes.js";
import { firstHeader } from "./route-utils.js";
import {
  publicCommandAttempts,
  publicCommandRecord,
  publicCommandRecords,
} from "../command-history.js";
import { AgentContractCompatibilityError } from "../store-control.js";

export function registerAgentRoutes(context: BrokerRouteContext): void {
  const { app, store, agentTokens, commandLeaseSeconds, broadcast, authenticatedAgent, requirePortalPermission, requirePortalMutation, portalAuthor, portalOrganization, requestCorrelation, safeError, monitorTargets, revisionSummary, synchronizeDesiredState } = context;

registerAgentTransportRoutes(context);
registerLegacyAgentEnrollmentRoutes(context);
registerArtifactRoutes(context);

app.get("/api/agents", { preHandler: requirePortalPermission("agents:view") }, async (request) => ({
  agents: await store.listAgents(portalOrganization(request)),
  observedStates: await store.listObservedStates(portalOrganization(request)),
}));

app.get(
  "/api/monitor-targets",
  { preHandler: requirePortalPermission("agents:view") },
  async (request) => ({ targets: await monitorTargets(portalOrganization(request)) }),
);

app.patch<{ Params: { id: string } }>("/api/agents/:id", { preHandler: requirePortalMutation("agents:manage") }, async (request, reply) => {
  const status = (request.body as { status?: unknown } | undefined)?.status;
  if (status !== "active" && status !== "revoked") return reply.code(400).send({ error: "status must be active or revoked" });
  const agent = await store.setAgentStatus(portalOrganization(request), request.params.id, status, portalAuthor(request));
  if (!agent) return reply.code(404).send({ error: "Agent not found" });
  if (status === "active") {
    const desiredState = await store.ensureActiveAgentReleasePolicy(agent.id, portalAuthor(request), portalOrganization(request));
    if (desiredState) {
      await synchronizeDesiredState(desiredState);
      broadcast("configuration.updated", revisionSummary(desiredState));
    }
  }
  broadcast("agent.updated", agent);
  return agent;
});

app.post("/api/agent-tokens", async (request, reply) => {
  const parsed = AgentTokenRequestSchema.safeParse(request.body);
  if (!parsed.success) return reply.code(400).send({ error: "Invalid agent token request", issues: parsed.error.issues });
  if (parsed.data.transportVersion !== AGENT_TRANSPORT_VERSION) {
    return reply.code(426).send({
      error: `Agent transport ${parsed.data.transportVersion} is incompatible; broker requires ${AGENT_TRANSPORT_VERSION}.`,
      code: "AGENT_UPGRADE_REQUIRED",
      requiredTransportVersion: AGENT_TRANSPORT_VERSION,
      supportedContractVersions: [...SUPPORTED_CONTRACT_VERSIONS],
    });
  }
  try {
    const result = await store.mintAgentAccessToken(parsed.data, (agent, expiresAt) => agentTokens.mint(agent, expiresAt));
    return {
      accessToken: result.accessToken,
      tokenType: "Bearer",
      expiresAt: result.expiresAt,
      agentId: result.agent.id,
      organizationId: result.agent.organizationId,
      negotiatedContractVersion: result.agent.negotiatedContractVersion,
      currentKeyId: result.currentKeyId,
    };
  } catch (error) {
    if (error instanceof AgentContractCompatibilityError) {
      return reply.code(error.statusCode).send({
        error: error.message,
        code: error.code,
        supportedContractVersions: [...SUPPORTED_CONTRACT_VERSIONS],
      });
    }
    return reply.code(401).send({ error: safeError(error, "Agent authentication failed") });
  }
});

app.post("/api/agent/device-key", async (request, reply) => {
  const agent = await authenticatedAgent(request);
  if (!agent) return reply.code(401).send({ error: "A valid agent access token is required" });
  const parsed = AgentDeviceKeyRotationRequestSchema.safeParse(request.body);
  if (!parsed.success || parsed.data.agentId !== agent.id) return reply.code(400).send({ error: "Invalid device-key rotation request" });
  try {
    const updated = await store.rotateAgentDeviceKey(agent, parsed.data);
    return { agent: updated, oldKeyOverlapHours: 24 };
  } catch (error) {
    return reply.code(400).send({ error: safeError(error, "Device-key rotation failed") });
  }
});

app.get("/api/commands", { preHandler: requirePortalPermission("commands:view") }, async (request) =>
  publicCommandRecords(await store.listCommands(portalOrganization(request))));
app.get<{ Params: { id: string } }>("/api/commands/:id", { preHandler: requirePortalPermission("commands:view") }, async (request, reply) => {
  const command = await store.getCommand(portalOrganization(request), request.params.id);
  return command ? publicCommandRecord(command) : reply.code(404).send({ error: "Command not found" });
});
app.get("/api/commands/history", { preHandler: requirePortalPermission("commands:view") }, async (request, reply) => {
  const query = CommandHistoryQuerySchema.safeParse(request.query);
  return query.success
    ? store.listCommandHistory(portalOrganization(request), query.data)
    : reply.code(400).send({
        error: "Invalid command-history query",
        issues: query.error.issues,
      });
});
app.get<{ Params: { id: string } }>("/api/commands/:id/attempts", { preHandler: requirePortalPermission("commands:view") }, async (request) =>
  publicCommandAttempts(await store.listCommandAttempts(
    portalOrganization(request),
    request.params.id,
  )));
app.get("/api/audit", { preHandler: requirePortalPermission("audit:view") }, async (request) => store.listAudits(portalOrganization(request)));
app.get("/api/mutations", { preHandler: requirePortalPermission("mutations:manage") }, async (request) => {
  const state = (request.query as { state?: string }).state;
  return store.listMutationReceipts(portalOrganization(request), state === "in-progress" || state === "complete" ? state : undefined);
});

app.post<{ Params: { key: string } }>("/api/mutations/:key/release", { preHandler: requirePortalMutation("mutations:manage") }, async (request, reply) => {
  const reason = typeof (request.body as { reason?: unknown } | undefined)?.reason === "string"
    ? (request.body as { reason: string }).reason.trim().slice(0, 2_000)
    : "Administrator released an ambiguous mutation for an intentional retry.";
  try {
    const released = await store.releaseAmbiguousMutation(portalOrganization(request), request.params.key, portalAuthor(request), reason);
    return released ? reply.code(204).send() : reply.code(404).send({ error: "Ambiguous mutation receipt not found" });
  } catch (error) {
    return reply.code(409).send({ error: safeError(error, "Mutation receipt cannot be released") });
  }
});

app.post("/api/commands", { preHandler: requirePortalMutation("commands:create") }, async (request, reply) => {
  const idempotencyKey = firstHeader(request.headers["idempotency-key"]);
  if (!idempotencyKey || idempotencyKey.length < 8) return reply.code(400).send({ error: "Idempotency-Key header is required" });
  const input = (request.body ?? {}) as Record<string, unknown>;
  const now = new Date().toISOString();
  const parsed = CommandEnvelopeSchema.safeParse({
    schemaVersion: CONTRACT_VERSION,
    commandId: `cmd_${randomUUID()}`,
    organizationId: portalOrganization(request),
    target: input.target,
    type: input.type,
    payload: input.payload,
    requestedBy: portalAuthor(request),
    requestedAt: now,
    notBefore: input.notBefore,
    expiresAt: input.expiresAt,
    idempotencyKey,
    correlationId: typeof input.correlationId === "string" ? input.correlationId : requestCorrelation(request),
    traceId: `trace_${randomUUID()}`,
    policyRevisionId: input.policyRevisionId,
    approvalIds: input.approvalIds ?? [],
  });
  if (!parsed.success) return reply.code(400).send({ error: "Invalid command", issues: parsed.error.issues });
  const command = await store.createCommand(parsed.data);
  broadcast("command.updated", command);
  return reply.code(command.envelope.commandId === parsed.data.commandId ? 201 : 200).send(command);
});

app.patch<{ Params: { id: string } }>("/api/agent/commands/:id", async (request, reply) => {
  const agent = await authenticatedAgent(request);
  if (!agent) return reply.code(401).send({ error: "A valid agent access token is required" });
  const sessionId = AgentSessionIdSchema.safeParse(
    firstHeader(request.headers["x-faultline-session-id"]),
  );
  if (!sessionId.success) {
    return reply.code(400).send({
      error: "A valid agent session identity is required",
    });
  }
  const parsed = AgentCommandUpdateSchema.safeParse(request.body);
  if (!parsed.success) return reply.code(400).send({ error: "Invalid command update", issues: parsed.error.issues });
  const isRetiredCommand = async () => {
    const retired = await store.getCommand(
      agent.organizationId,
      request.params.id,
    );
    return Boolean(
      retired
      && ["succeeded", "failed", "cancelled", "rejected", "expired", "dead-letter"]
        .includes(retired.state)
    );
  };
  try {
    const authority = await store.heartbeatAgentSession(
      agent,
      sessionId.data,
      { activeCommands: [request.params.id] },
      commandLeaseSeconds,
    );
    if (!authority) {
      return reply.code(409).send({
        error: "The agent session is no longer authoritative",
      });
    }
    const command = await store.updateCommand(
      agent,
      request.params.id,
      parsed.data.state,
      parsed.data.message,
      parsed.data.result,
      parsed.data.outcomeCode,
      sessionId.data,
    );
    if (!command) {
      if (await isRetiredCommand()) {
        return reply.code(204).send();
      }
      return reply.code(404).send({ error: "Leased command not found" });
    }
    broadcast("command.updated", command);
    return command;
  } catch (error) {
    if (await isRetiredCommand()) {
      return reply.code(204).send();
    }
    return reply.code(409).send({ error: safeError(error, "Invalid command transition") });
  }
});

app.put("/api/agent/observed-state", async (request, reply) => {
  const agent = await authenticatedAgent(request);
  if (!agent) return reply.code(401).send({ error: "A valid agent access token is required" });
  const parsed = AgentObservedStateSchema.safeParse(request.body);
  if (!parsed.success) return reply.code(400).send({ error: "Invalid observed state", issues: parsed.error.issues });
  try {
    const observed = await store.updateObservedState(agent, parsed.data);
    broadcast("agent.observed", observed);
    return observed;
  } catch (error) {
    return reply.code(403).send({ error: safeError(error, "Observed state was rejected") });
  }
});

app.get("/api/agent/desired-state/repositories", async (request, reply) => {
  const agent = await authenticatedAgent(request);
  if (!agent) return reply.code(401).send({ error: "A valid agent access token is required" });
  const state = await store.getRepositoryDesiredState(agent.organizationId);
  if (state.organizationId !== agent.organizationId) return reply.code(404).send({ error: "Desired state not found" });
  return agentRepositoryDesiredState(
    state,
    agent.capabilities.some((capability) =>
      capability.id === "engine.classification.duplicate"),
    agent.capabilities.some((capability) =>
      capability.id === "tracker.issue-tags"),
    agent.id,
    agent.negotiatedContractVersion,
    agent.capabilities.some((capability) => capability.id === "tracker.issue-closure"),
  );
});

app.post("/api/agent/events/errors", async (request, reply) => {
  const agent = await authenticatedAgent(request);
  if (!agent) return reply.code(401).send({ error: "A valid agent access token is required" });
  if (agent.type !== "monitor") return reply.code(403).send({ error: "Only monitor agents may publish error events" });
  const parsed = ObservedErrorSchema.safeParse(request.body);
  if (!parsed.success) return reply.code(400).send({ error: "Invalid error event", issues: parsed.error.issues });
  if (parsed.data.organizationId !== agent.organizationId) return reply.code(403).send({ error: "Cross-tenant event rejected" });
  const result = await store.recordError(parsed.data);
  broadcast(result.created ? "incident.created" : "incident.updated", result.incident);
  return reply.code(result.created ? 201 : 200).send(result);
});

app.post("/api/agent/events/errors/batch", async (request, reply) => {
  const agent = await authenticatedAgent(request);
  if (!agent) return reply.code(401).send({ error: "A valid agent access token is required" });
  if (agent.type !== "monitor") return reply.code(403).send({ error: "Only monitor agents may publish error events" });
  const parsed = partitionErrorEventBatch(request.body);
  if (!parsed) return reply.code(400).send({ error: "Invalid error-event batch" });
  if (parsed.events.some((item) => item.error.organizationId !== agent.organizationId)) return reply.code(403).send({ error: "Cross-tenant event rejected" });
  if (parsed.rejected.length) {
    app.log.warn({
      agentId: agent.id,
      rejected: parsed.rejected,
    }, "Rejected malformed monitor events without blocking the batch");
  }
  const result = parsed.events.length
    ? await store.recordErrorBatch(agent.organizationId, parsed.events)
    : { acknowledged: [], results: [] };
  for (const item of result.results) broadcast(item.created ? "incident.created" : "incident.updated", item.incident);
  return agentErrorBatchAcknowledgement(
    result.acknowledged,
    parsed.rejected,
    agent.negotiatedContractVersion,
  );
});
}

export function agentErrorBatchAcknowledgement(
  acknowledged: ErrorEventBatchAcknowledgement["acknowledged"],
  rejected: ErrorEventBatchAcknowledgement["rejected"],
  negotiatedContractVersion: number | undefined,
): Pick<ErrorEventBatchAcknowledgement, "acknowledged">
  & Partial<Pick<ErrorEventBatchAcknowledgement, "rejected">> {
  return negotiatedContractVersion !== undefined
    && negotiatedContractVersion >= 2
    ? { acknowledged, rejected }
    : { acknowledged };
}
