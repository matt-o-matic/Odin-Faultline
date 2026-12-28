import { z } from "zod";
import { PrBabysittingReportSchema, PrReviewInquirySchema, redactCredentials, type PrReviewTokenUsage } from "@faultline/contracts";
import { classifyJevPrReview } from "../jev-pr-review.js";
import type { BrokerRouteContext } from "./route-context.js";

export function registerPrBabysittingRoutes(context: BrokerRouteContext): void {
  const { app, store, requirePortalMutation, portalOrganization, portalAuthor, authenticatedDeveloper, broadcast, safeError } = context;
  app.post<{ Params: { id: string } }>("/api/agent/jobs/:id/pr-review-assessment", async (request, reply) => {
    const agent = await authenticatedDeveloper(request, reply);
    if (!agent) return;
    const input = PrReviewInquirySchema.safeParse(request.body);
    if (!input.success) return reply.code(400).send({ error: "Invalid PR readiness assessment." });
    const job = await store.getJob(request.params.id, agent.organizationId);
    if (!job || job.engineWorkspace?.stationId !== agent.id) return reply.code(404).send({ error: "Investigation not found." });
    const startedAt = Date.now();
    const attemptUsage: PrReviewTokenUsage[] = [];
    const jev = await classifyJevPrReview(input.data.input, { onAttemptUsage: usage => attemptUsage.push(usage ?? {}) })
      .then(result => ({ ...result, latencyMs: Date.now() - startedAt }))
      .catch(error => ({ model: "jev-latest", latencyMs: Date.now() - startedAt,
        error: redactCredentials(error instanceof Error ? error.message : "Jev assessment failed.").slice(0, 2000) }));
    const recorded = await store.recordPrReviewComparison(agent, job.id, input.data, { ...jev, attemptUsage });
    return { recorded, jev: { ...jev, attemptUsage } };
  });
  app.patch<{ Params: { id: string } }>("/api/jobs/:id/pr-babysitting", {
    preHandler: requirePortalMutation("investigations:manage"),
  }, async (request, reply) => {
    const input = z.object({ enabled: z.boolean() }).strict().safeParse(request.body);
    if (!input.success) return reply.code(400).send({ error: "Choose whether PR babysitting is enabled." });
    try {
      const job = await store.setPrBabysitting(portalOrganization(request), request.params.id, portalAuthor(request), input.data.enabled);
      if (!job) return reply.code(404).send({ error: "Investigation not found" });
      broadcast("job.updated", job);
      return { job };
    } catch (error) {
      return reply.code(409).send({ error: safeError(error, "PR babysitting could not be changed") });
    }
  });

  app.post("/api/agent/pr-babysitting/claim", async (request, reply) => {
    const agent = await authenticatedDeveloper(request, reply);
    if (!agent) return;
    return { task: await store.claimPrBabysittingTask(agent) ?? null };
  });

  app.post("/api/agent/pr-babysitting/report", async (request, reply) => {
    const agent = await authenticatedDeveloper(request, reply);
    if (!agent) return;
    const input = PrBabysittingReportSchema.safeParse(request.body);
    if (!input.success) return reply.code(400).send({ error: "Invalid PR babysitting result" });
    const job = await store.reportPrBabysitting(agent, input.data);
    if (job) broadcast("job.updated", job);
    return { accepted: Boolean(job) };
  });
}
