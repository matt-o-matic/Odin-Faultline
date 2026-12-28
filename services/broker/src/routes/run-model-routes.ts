import { randomUUID } from "node:crypto";
import { z } from "zod";
import { CommandEnvelopeSchema, CONTRACT_VERSION } from "@faultline/contracts";
import type { BrokerRouteContext } from "./route-context.js";

const selectionSchema = z.object({
  modelId: z.string().trim().min(1).max(160).optional(),
  reasoningEffort: z.string().trim().min(1).max(160).optional(),
}).strict();

export function registerRunModelRoutes(context: BrokerRouteContext): void {
  const { app, store, portalOrganization, portalAuthor, requirePortalMutation } = context;
  app.post<{ Params: { id: string } }>("/api/jobs/:id/model", {
    preHandler: requirePortalMutation("investigations:manage"),
  }, async (request, reply) => {
    const parsed = selectionSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: "Select a model." });
    const organizationId = portalOrganization(request);
    const job = await store.getJob(request.params.id, organizationId);
    if (!job) return reply.code(404).send({ error: "Investigation not found" });
    const stationId = job.engineWorkspace?.stationId;
    if (!job.t3ThreadId || !stationId || job.engineWorkspace?.status !== "retained") {
      return reply.code(409).send({ error: "This investigation has no retained T3 thread." });
    }
    const station = (await store.listAgents(organizationId)).find((agent) => agent.id === stationId);
    if (!station?.capabilities.some((capability) => capability.id === "developer.investigation.thread-model")) {
      return reply.code(409).send({ error: "Update the owning Device to change models from Faultline." });
    }
    const command = await store.createCommand(CommandEnvelopeSchema.parse({
      schemaVersion: CONTRACT_VERSION, commandId: `cmd_${randomUUID()}`, organizationId,
      target: { kind: "agent", agentId: stationId }, type: "developer.investigation.sync-session",
      payload: { type: "developer.investigation.sync-session", data: { runId: job.id, ...parsed.data, ...(!parsed.data.modelId ? { modelOptions: true } : {}) } },
      requestedBy: portalAuthor(request), requestedAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
      idempotencyKey: `thread-model-${randomUUID()}`, correlationId: job.id,
      traceId: `trace_${randomUUID()}`, approvalIds: [],
    }));
    return reply.code(202).send({ commandId: command.envelope.commandId });
  });
}
