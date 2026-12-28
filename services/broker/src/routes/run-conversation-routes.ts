import { randomUUID } from "node:crypto";
import {
  CONTRACT_VERSION,
  CommandEnvelopeSchema,
  EngineFollowUpRequestSchema,
  EngineSteeringRequestSchema,
  T3SyncPresenceRequestSchema,
  VerificationResumeRequestSchema,
  portalRolesAllow,
} from "@faultline/contracts";
import type { BrokerRouteContext } from "./route-context.js";
import { firstHeader, hijackEventStream } from "./route-utils.js";
import { registerRunModelRoutes } from "./run-model-routes.js";

/**
 * Run conversation routes: the operator's live interactions with an
 * investigation's engine work — steering, follow-ups, operator
 * submission, revalidation, and workspace cleanup.
 */
export function registerRunConversationRoutes(
  context: BrokerRouteContext,
): void {
  registerRunModelRoutes(context);
  const {
    app,
    store,
    broadcast,
    requirePortalMutation,
    requirePortalPermission,
    portalAuth,
    admission,
    portalAuthor,
    portalOrganization,
    safeError,
  } = context;

app.get<{
  Params: { id: string };
  Querystring: { viewerId?: string };
}>("/api/jobs/:id/t3-sync", {
  preHandler: requirePortalPermission("investigations:view"),
}, async (request, reply) => {
  const parsed = T3SyncPresenceRequestSchema.safeParse({
    viewerId: request.query.viewerId,
  });
  if (!parsed.success) {
    return reply.code(400).send({
      error: "A valid T3 synchronization viewer identity is required",
    });
  }
  const organizationId = portalOrganization(request);
  const actor = portalAuthor(request);
  const job = await store.getJob(request.params.id, organizationId);
  const stationId = job?.engineWorkspace?.stationId;
  if (!stationId) {
    return reply.code(409).send({
      error: "This run has no retained T3 station available for synchronization",
    });
  }
  const wakeCommand = () => t3SyncWakeCommand({
    organizationId,
    runId: request.params.id,
    stationId,
    requestedBy: actor,
    viewerId: parsed.data.viewerId,
  });
  const initial = await store.requestT3Sync(
    organizationId,
    request.params.id,
    parsed.data.viewerId,
    actor,
    wakeCommand(),
  );
  if (!initial) {
    return reply.code(409).send({
      error: "This run has no retained T3 session available for synchronization",
    });
  }
  const connectionLease = admission.acquireConnection(
    "realtime",
    organizationId,
  );
  if (!connectionLease) {
    await store.releaseT3Sync(
      organizationId,
      request.params.id,
      parsed.data.viewerId,
      t3SyncStopCommand({
        organizationId,
        runId: request.params.id,
        requestedBy: actor,
      }),
    );
    return reply.header("retry-after", "5").code(503).send({
      error: "Broker real-time connection capacity is temporarily saturated",
    });
  }
  if (initial.jobChanged) broadcast("job.updated", initial.job);
  hijackEventStream(reply);
  reply.raw.write(`event: sync.connected\ndata: ${JSON.stringify(initial.demand)}\n\n`);
  reply.raw.write(`event: sync.presence\ndata: ${JSON.stringify(initial.viewers)}\n\n`);
  let closed = false;
  let renewalRunning = false;
  const close = () => {
    if (closed) return;
    closed = true;
    clearInterval(renewal);
    connectionLease.release();
    context.admission.completeRequest(request);
    void store.releaseT3Sync(
      organizationId,
      request.params.id,
      parsed.data.viewerId,
      t3SyncStopCommand({
        organizationId,
        runId: request.params.id,
        requestedBy: actor,
      }),
    ).then((released) => {
      if (released.jobChanged && released.job) {
        broadcast("job.updated", released.job);
      }
    }).catch(() => undefined);
    if (!reply.raw.destroyed && !reply.raw.writableEnded) reply.raw.end();
  };
  const renewal = setInterval(() => {
    if (closed || renewalRunning) return;
    renewalRunning = true;
    void portalAuth.revalidate(request).then(async (session) => {
      if (!session
        || session.organizationId !== organizationId
        || !portalRolesAllow(session.roles, ["investigations:view"])) {
        close();
        return;
      }
      const renewed = await store.requestT3Sync(
        organizationId,
        request.params.id,
        parsed.data.viewerId,
        actor,
        wakeCommand(),
        false,
      );
      if (closed) {
        await store.releaseT3Sync(
          organizationId,
          request.params.id,
          parsed.data.viewerId,
          t3SyncStopCommand({
            organizationId,
            runId: request.params.id,
            requestedBy: actor,
          }),
        );
        return;
      }
      if (!renewed || !reply.raw.write(`: keepalive ${new Date().toISOString()}\n\n`)) {
        close();
        return;
      }
      reply.raw.write(`event: sync.presence\ndata: ${JSON.stringify(renewed.viewers)}\n\n`);
      if (renewed.jobChanged) broadcast("job.updated", renewed.job);
    }).catch(close).finally(() => {
      renewalRunning = false;
    });
  }, 10_000);
  renewal.unref();
  request.raw.once("close", close);
});

app.post<{ Params: { id: string } }>("/api/jobs/:id/steer", { preHandler: requirePortalMutation("investigations:manage") }, async (request, reply) => {
  const parsed = EngineSteeringRequestSchema.safeParse(request.body);
  if (!parsed.success) {
    return reply.code(400).send({
      error: "Invalid steering message",
      issues: parsed.error.issues,
    });
  }
  const job = await store.getJob(request.params.id, portalOrganization(request));
  if (!job) {
    return reply.code(404).send({ error: "Investigation not found" });
  }
  if (
    !["running-engine", "running-codex"].includes(job.state)
    || !job.claimedBy
    || !job.engineSessionId
    || job.archivedAt
  ) {
    return reply.code(409).send({
      error: "Only an active engine turn can be steered",
    });
  }
  if (job.cancellationRequestedAt) {
    return reply.code(409).send({
      error: "The investigation is being cancelled; the engine turn can no longer be steered",
    });
  }
  const now = new Date().toISOString();
  await store.createCommand(CommandEnvelopeSchema.parse({
    schemaVersion: CONTRACT_VERSION,
    commandId: `cmd_${randomUUID()}`,
    organizationId: portalOrganization(request),
    target: { kind: "agent", agentId: job.claimedBy },
    type: "developer.investigation.steer",
    payload: {
      type: "developer.investigation.steer",
      data: { runId: job.id, message: parsed.data.message },
    },
    requestedBy: portalAuthor(request),
    requestedAt: now,
    expiresAt: new Date(Date.now() + 10 * 60_000).toISOString(),
    idempotencyKey:
      firstHeader(request.headers["idempotency-key"])
      ?? `steer-${job.id}-${randomUUID()}`,
    correlationId: `job_${job.id}`,
    traceId: `trace_${randomUUID()}`,
    approvalIds: [],
  }));
  return reply.code(202).send({ accepted: true });
});

app.post<{ Params: { id: string } }>("/api/jobs/:id/follow-up", { preHandler: requirePortalMutation("investigations:manage") }, async (request, reply) => {
  const parsed = EngineFollowUpRequestSchema.safeParse(request.body);
  if (!parsed.success) {
    return reply.code(400).send({
      error: "Invalid follow-up message",
      issues: parsed.error.issues,
    });
  }
  try {
    const queued = await store.queueEngineFollowUp(
      portalOrganization(request),
      request.params.id,
      portalAuthor(request),
      parsed.data.message,
    );
    if (!queued) {
      return reply.code(404).send({ error: "Investigation not found" });
    }
    const now = new Date().toISOString();
    await store.createCommand(CommandEnvelopeSchema.parse({
      schemaVersion: CONTRACT_VERSION,
      commandId: `cmd_${randomUUID()}`,
      organizationId: portalOrganization(request),
      target: { kind: "agent", agentId: queued.stationId },
      type: "developer.investigation.follow-up",
      payload: {
        type: "developer.investigation.follow-up",
        data: { runId: queued.job.id },
      },
      requestedBy: portalAuthor(request),
      requestedAt: now,
      expiresAt: new Date(Date.now() + 60 * 60_000).toISOString(),
      idempotencyKey:
        firstHeader(request.headers["idempotency-key"])
        ?? `follow-up-${queued.job.id}-${randomUUID()}`,
      correlationId: `job_${queued.job.id}`,
      traceId: `trace_${randomUUID()}`,
      approvalIds: [],
    }));
    broadcast("job.updated", queued.job);
    return reply.code(202).send({ accepted: true });
  } catch (error) {
    return reply.code(409).send({
      error: safeError(error, "Engine follow-up could not be queued"),
    });
  }
});

app.post<{ Params: { id: string } }>("/api/jobs/:id/pause-after-turn", { preHandler: requirePortalMutation("investigations:manage") }, async (request, reply) => {
  if (request.body && Object.keys(request.body as object).length > 0) {
    return reply.code(400).send({ error: "Pause-after-turn takes no request body." });
  }
  try {
    const current = await store.getJob(request.params.id, portalOrganization(request));
    if (!current) {
      return reply.code(404).send({ error: "Investigation not found" });
    }
    const now = new Date().toISOString();
    const command = controlCommand({
      organizationId: portalOrganization(request),
      agentId: current.claimedBy,
      type: "developer.investigation.pause-after-turn",
      runId: current.id,
      requestedBy: portalAuthor(request),
      requestedAt: now,
      expiresAt: new Date(Date.now() + 10 * 60_000).toISOString(),
      idempotencyKey: firstHeader(request.headers["idempotency-key"])
        ?? `pause-after-turn-${current.id}-${randomUUID()}`,
    });
    const requested = await store.requestT3PauseAfterTurn(
      portalOrganization(request),
      request.params.id,
      portalAuthor(request),
      command,
    );
    if (!requested) return reply.code(404).send({ error: "Investigation not found" });
    broadcast("job.updated", requested.job);
    return reply.code(202).send({ accepted: true });
  } catch (error) {
    return reply.code(409).send({
      error: safeError(error, "T3 pause-after-turn could not be requested"),
    });
  }
});

app.post<{ Params: { id: string } }>("/api/jobs/:id/stop-now", { preHandler: requirePortalMutation("investigations:manage") }, async (request, reply) => {
  if (request.body && Object.keys(request.body as object).length > 0) {
    return reply.code(400).send({ error: "Stop-now takes no request body." });
  }
  try {
    const current = await store.getJob(request.params.id, portalOrganization(request));
    if (!current) {
      return reply.code(404).send({ error: "Investigation not found" });
    }
    const now = new Date().toISOString();
    const command = controlCommand({
      organizationId: portalOrganization(request),
      agentId: current.claimedBy,
      type: "developer.investigation.stop-now",
      runId: current.id,
      requestedBy: portalAuthor(request),
      requestedAt: now,
      expiresAt: new Date(Date.now() + 10 * 60_000).toISOString(),
      idempotencyKey: firstHeader(request.headers["idempotency-key"])
        ?? `stop-now-${current.id}-${randomUUID()}`,
    });
    const requested = await store.requestT3StopNow(
      portalOrganization(request),
      request.params.id,
      portalAuthor(request),
      command,
    );
    if (!requested) return reply.code(404).send({ error: "Investigation not found" });
    broadcast("job.updated", requested.job);
    return reply.code(202).send({ accepted: true });
  } catch (error) {
    return reply.code(409).send({
      error: safeError(error, "T3 stop-now could not be requested"),
    });
  }
});

app.post<{ Params: { id: string } }>("/api/jobs/:id/resume-automation", { preHandler: requirePortalMutation("investigations:manage") }, async (request, reply) => {
  if (request.body && Object.keys(request.body as object).length > 0) {
    return reply.code(400).send({ error: "Resume-automation takes no request body." });
  }
  try {
    const current = await store.getJob(request.params.id, portalOrganization(request));
    if (!current) {
      return reply.code(404).send({ error: "Investigation not found" });
    }
    const now = new Date().toISOString();
    const command = current.claimedBy && ["running-engine", "running-codex"].includes(current.state)
      ? controlCommand({
          organizationId: portalOrganization(request),
          agentId: current.claimedBy,
          type: "developer.investigation.resume-automation",
          runId: current.id,
          requestedBy: portalAuthor(request),
          requestedAt: now,
          expiresAt: new Date(Date.now() + 10 * 60_000).toISOString(),
          idempotencyKey: firstHeader(request.headers["idempotency-key"])
            ?? `resume-automation-${current.id}-${randomUUID()}`,
        })
      : undefined;
    const resumed = await store.resumeT3Automation(
      portalOrganization(request),
      request.params.id,
      portalAuthor(request),
      command,
    );
    if (!resumed) return reply.code(404).send({ error: "Investigation not found" });
    broadcast("job.updated", resumed.job);
    return reply.code(202).send({ accepted: true });
  } catch (error) {
    return reply.code(409).send({
      error: safeError(error, "T3 automation resume could not be requested"),
    });
  }
});

app.post<{ Params: { id: string } }>("/api/jobs/:id/submit-current-work", { preHandler: requirePortalMutation("investigations:manage") }, async (request, reply) => {
  if (request.body && Object.keys(request.body as object).length > 0) {
    return reply.code(400).send({
      error: "Submission takes no request body; the station derives everything from the run.",
    });
  }
  const suppliedKey = firstHeader(request.headers["idempotency-key"])?.trim();
  if (suppliedKey !== undefined
    && (suppliedKey.length < 8 || suppliedKey.length > 200)) {
    return reply.code(400).send({
      error: "The idempotency key must be between 8 and 200 characters.",
    });
  }
  try {
    const queued = await store.queueOperatorSubmission(
      portalOrganization(request),
      request.params.id,
      portalAuthor(request),
      suppliedKey,
    );
    if (!queued) {
      return reply.code(404).send({ error: "Investigation not found" });
    }
    // Delivery is reconstructable from the durable pending marker: an
    // interrupt command is (re)created on every accepted request while a
    // live turn holds the run, keyed by the pending submission's id so
    // repeats deduplicate instead of stacking commands.
    if (queued.interrupt) {
      const pending = queued.job.pendingOperatorSubmission;
      const pendingId = pending?.id ?? queued.job.id;
      const attemptStamp = pending?.interruptRequestedAt
        ?? pending?.requestedAt
        ?? "initial";
      const now = new Date().toISOString();
      await store.createCommand(CommandEnvelopeSchema.parse({
        schemaVersion: CONTRACT_VERSION,
        commandId: `cmd_${randomUUID()}`,
        organizationId: portalOrganization(request),
        target: { kind: "agent", agentId: queued.stationId },
        type: "developer.investigation.submit-current-work",
        payload: {
          type: "developer.investigation.submit-current-work",
          data: { runId: queued.job.id },
        },
        requestedBy: portalAuthor(request),
        requestedAt: now,
        expiresAt: new Date(Date.now() + 60 * 60_000).toISOString(),
        idempotencyKey: `submit-current-work-${queued.job.id}-${pendingId}-${attemptStamp}`,
        correlationId: `job_${queued.job.id}`,
        traceId: `trace_${randomUUID()}`,
        approvalIds: [],
      }));
    }
    broadcast("job.updated", queued.job);
    return reply.code(202).send({ accepted: true });
  } catch (error) {
    return reply.code(409).send({
      error: safeError(error, "Submission could not be queued"),
    });
  }
});

app.post<{ Params: { id: string } }>("/api/jobs/:id/accept", { preHandler: requirePortalMutation("investigations:manage") }, async (request, reply) => {
  try {
    const job = await store.acceptRunWork(
      portalOrganization(request),
      request.params.id,
      portalAuthor(request),
    );
    if (!job) return reply.code(404).send({ error: "Investigation not found" });
    broadcast("job.updated", job);
    const incident = await store.getIncident(job.incidentId, portalOrganization(request));
    if (incident) broadcast("incident.updated", incident);
    return reply.code(202).send({ accepted: true });
  } catch (error) {
    return reply.code(409).send({
      error: safeError(error, "The current work could not be accepted"),
    });
  }
});

app.post<{ Params: { id: string } }>("/api/jobs/:id/revalidate", { preHandler: requirePortalMutation("investigations:manage") }, async (request, reply) => {
  const parsed = VerificationResumeRequestSchema.safeParse(request.body ?? {});
  if (!parsed.success) {
    return reply.code(400).send({
      error: "Invalid verification request",
      issues: parsed.error.issues,
    });
  }
  try {
    const queued = await store.queueVerificationResume(
      portalOrganization(request),
      request.params.id,
      portalAuthor(request),
      parsed.data.mode,
    );
    if (!queued) {
      return reply.code(404).send({ error: "Investigation not found" });
    }
    const now = new Date().toISOString();
    await store.createCommand(CommandEnvelopeSchema.parse({
      schemaVersion: CONTRACT_VERSION,
      commandId: `cmd_${randomUUID()}`,
      organizationId: portalOrganization(request),
      target: { kind: "agent", agentId: queued.stationId },
      type: "developer.investigation.revalidate",
      payload: {
        type: "developer.investigation.revalidate",
        data: { runId: queued.job.id, mode: parsed.data.mode },
      },
      requestedBy: portalAuthor(request),
      requestedAt: now,
      expiresAt: new Date(Date.now() + 60 * 60_000).toISOString(),
      idempotencyKey:
        firstHeader(request.headers["idempotency-key"])
        ?? `${parsed.data.mode === "accept" ? "accept" : "revalidate"}-${queued.job.id}-${randomUUID()}`,
      correlationId: `job_${queued.job.id}`,
      traceId: `trace_${randomUUID()}`,
      approvalIds: [],
    }));
    broadcast("job.updated", queued.job);
    return reply.code(202).send({ accepted: true });
  } catch (error) {
    return reply.code(409).send({
      error: safeError(error, "Verification could not be queued"),
    });
  }
});

app.post<{ Params: { id: string } }>("/api/jobs/:id/workspace/cleanup", { preHandler: requirePortalMutation("investigations:manage") }, async (request, reply) => {
  try {
    const cleanup = await store.requestWorkspaceCleanup(
      portalOrganization(request),
      request.params.id,
      portalAuthor(request),
    );
    if (!cleanup) {
      return reply.code(404).send({ error: "Investigation not found" });
    }
    broadcast("job.updated", cleanup.job);
    return reply.code(202).send({ accepted: true });
  } catch (error) {
    return reply.code(409).send({
      error: safeError(error, "Engine workspace cleanup could not be queued"),
    });
  }
});
}

function controlCommand(input: {
  organizationId: string;
  agentId?: string;
  type:
    | "developer.investigation.pause-after-turn"
    | "developer.investigation.stop-now"
    | "developer.investigation.resume-automation";
  runId: string;
  requestedBy: string;
  requestedAt: string;
  expiresAt: string;
  idempotencyKey: string;
}) {
  if (!input.agentId) throw new Error("The active investigation has no owning developer station.");
  return CommandEnvelopeSchema.parse({
    schemaVersion: CONTRACT_VERSION,
    commandId: `cmd_${randomUUID()}`,
    organizationId: input.organizationId,
    target: { kind: "agent", agentId: input.agentId },
    type: input.type,
    payload: {
      type: input.type,
      data: { runId: input.runId },
    },
    requestedBy: input.requestedBy,
    requestedAt: input.requestedAt,
    expiresAt: input.expiresAt,
    idempotencyKey: input.idempotencyKey,
    correlationId: `job_${input.runId}`,
    traceId: `trace_${randomUUID()}`,
    approvalIds: [],
  });
}

export function t3SyncWakeCommand(input: {
  organizationId: string;
  runId: string;
  stationId: string;
  requestedBy: string;
  viewerId: string;
}) {
  const now = new Date().toISOString();
  return CommandEnvelopeSchema.parse({
    schemaVersion: CONTRACT_VERSION,
    commandId: `cmd_${randomUUID()}`,
    organizationId: input.organizationId,
    target: { kind: "agent", agentId: input.stationId },
    type: "developer.investigation.sync-session",
    payload: {
      type: "developer.investigation.sync-session",
      data: { runId: input.runId },
    },
    requestedBy: input.requestedBy,
    requestedAt: now,
    expiresAt: new Date(Date.now() + 60 * 60_000).toISOString(),
    idempotencyKey: `t3-sync-${input.runId}-${input.viewerId}-${Date.now()}`,
    correlationId: `job_${input.runId}`,
    traceId: `trace_${randomUUID()}`,
    approvalIds: [],
  });
}

function t3SyncStopCommand(input: {
  organizationId: string;
  runId: string;
  requestedBy: string;
}) {
  const now = new Date().toISOString();
  return CommandEnvelopeSchema.parse({
    schemaVersion: CONTRACT_VERSION,
    commandId: `cmd_${randomUUID()}`,
    organizationId: input.organizationId,
    target: { kind: "agent", agentId: "dev_pending" },
    type: "developer.investigation.sync-session.stop",
    payload: {
      type: "developer.investigation.sync-session.stop",
      data: { runId: input.runId },
    },
    requestedBy: input.requestedBy,
    requestedAt: now,
    expiresAt: new Date(Date.now() + 60 * 60_000).toISOString(),
    idempotencyKey: `t3-sync-stop-${input.runId}-${Date.now()}`,
    correlationId: `job_${input.runId}`,
    traceId: `trace_${randomUUID()}`,
    approvalIds: [],
  });
}
