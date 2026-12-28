import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import { PrReviewInquirySchema, PrReviewModelDecisionSchema } from "@faultline/contracts";
import { ADDRESS_REVIEWS_PROMPT, babysittingBlockReason, PR_REVIEW_ITEM_CONFLICT, PR_BABYSITTING_POLL_MS, type AgentInventory, type InvestigationJob, type PrBabysittingReport, type PrBabysittingTask } from "@faultline/contracts";
import { appendAudit, type BrokerData } from "./store-data.js";
import type { StoreContext } from "./store-context.js";
import type { ConversationStore } from "./store-conversations.js";
import { reconcilePublicationOutcome } from "./publication-outcome.js";

const POLL_MS = PR_BABYSITTING_POLL_MS;

export function startAutomaticPrBabysitting(data: BrokerData, job: InvestigationJob, now: string): void {
  if (!job.autoBabysitPr || job.prBabysitting || job.state !== "complete"
    || unavailable(job) || job.pendingEngineFollowUp || job.pendingVerificationResume
    || job.pendingOperatorSubmission) return;
  const references = job.providerReferences.filter(ref => ref.organizationId === job.organizationId
    && ref.adapterId === "github" && ref.kind === "pull-request" && ref.status.toUpperCase() === "OPEN");
  if (references.length !== 1) return;
  const owner = data.agents.find(agent => agent.id === job.engineWorkspace?.stationId
    && agent.organizationId === job.organizationId);
  const supported = owner?.status === "active"
    && owner.capabilities.some(cap => cap.id === "developer.pr-babysitting");
  job.prBabysitting = {
    enabled: Boolean(supported), generation: randomUUID(), referenceUrl: references[0]!.url,
    phase: supported ? "watching" : "attention",
    message: supported ? "Checking the latest Copilot review."
      : "Update the owning Developer to enable automatic PR babysitting.",
    requestedBy: "system:pr-publication", updatedAt: now, nextCheckAt: now,
  };
  appendAudit(data, { organizationId: job.organizationId, actor: "system:pr-publication",
    action: "investigation.pr-babysitting.enabled", targetType: "job", targetId: job.id,
    outcome: supported ? "succeeded" : "failed" });
}

export class PrBabysittingStore {
  constructor(private readonly context: StoreContext, private readonly conversations: ConversationStore) {}

  async recordPrReviewComparison(agent: AgentInventory, jobId: string, inquiry: z.infer<typeof PrReviewInquirySchema>, jev: z.infer<typeof PrReviewModelDecisionSchema>) {
    return this.context.mutate(data => {
      const job = data.jobs.find(item => item.id === jobId && item.organizationId === agent.organizationId
        && item.engineWorkspace?.stationId === agent.id);
      if (!job) return false;
      const inputHash = createHash("sha256").update(JSON.stringify(inquiry.input)).digest("hex");
      for (const [path, decision] of [["luna", inquiry.luna], ["jev", jev]] as const) {
        if (data.audits.some(audit => audit.prReviewDecision?.inquiryId === inquiry.inquiryId && audit.prReviewDecision.path === path)) continue;
        const attempts = decision.attemptUsage ?? [];
        const usageComplete = attempts.length > 0 && attempts.every(usage => usage.inputTokens !== undefined && usage.outputTokens !== undefined);
        // Published standard rates checked 2026-09-23; Codex usage is an API-equivalent estimate.
        const rateCard = decision.model === "gpt-6-luna" ? "gpt-6-luna-standard-2026-09-23"
          : decision.model === "jev-1.13.0" ? "jev-1.13.0-2026-09-23" : undefined;
        const estimatedUsd = usageComplete && rateCard ? attempts.reduce((total, usage) => {
          const input = usage.inputTokens!;
          if (path === "jev") return total + input * 0.042 / 1_000_000;
          const cached = Math.min(input, usage.cachedInputTokens ?? 0);
          const longContext = input > 272_000;
          return total + ((input - cached) * (longContext ? 0.20 : 0.10)
            + cached * (longContext ? 0.02 : 0.01)
            + usage.outputTokens! * (longContext ? 0.75 : 0.50)) / 1_000_000;
        }, 0) : undefined;
        appendAudit(data, { organizationId: agent.organizationId, actor: agent.id,
          action: "investigation.pr-review.assessed", targetType: "job", targetId: jobId,
          outcome: decision.result ? "succeeded" : "failed",
          prReviewDecision: { inquiryId: inquiry.inquiryId, reviewId: inquiry.reviewId, headSha: inquiry.headSha, inputHash,
            path, ...decision, ...(path === "luna" ? { reasoning: "medium" } : {}),
            ...(rateCard ? { cost: { basis: path === "luna" ? "api-equivalent" : "provider-rate", rateCard, usageComplete, estimatedUsd } } : {}) } });
      }
      return true;
    }, { organizationId: agent.organizationId, locks: [{ collection: "jobs", ids: [jobId] }, { collection: "audits" }] });
  }

  async setPrBabysitting(organizationId: string, jobId: string, actor: string, enabled: boolean) {
    return this.context.mutate(data => {
      const job = data.jobs.find(item => item.id === jobId && item.organizationId === organizationId);
      if (!job) return undefined;
      const now = new Date().toISOString();
      if (!enabled) {
        job.autoBabysitPr = false;
        const pending = job.pendingEngineFollowUp;
        if (pending && pending.id === job.prBabysitting?.followUpId) {
          job.pendingEngineFollowUp = undefined;
          if (job.state === "queued" || job.state === "claimed") {
            job.state = "complete";
            job.leaseExpiresAt = undefined;
            job.executionAccountingAt = undefined;
            const incident = data.incidents.find(item => item.id === job.incidentId && item.organizationId === organizationId);
            if (incident) reconcilePublicationOutcome(incident, job, now);
          }
        }
        stop(job, "off", "Babysitting is off. An active repair turn may finish.");
      } else {
        if (job.prBabysitting?.enabled) return job;
        const blocked = babysittingBlockReason(job);
        if (blocked) throw new Error(blocked);
        const references = job.providerReferences.filter(ref => ref.organizationId === organizationId && ref.kind === "pull-request" && ref.adapterId === "github" && ref.status.toUpperCase() === "OPEN");
        if (references.length !== 1) throw new Error("Babysitting needs exactly one open GitHub PR on this run.");
        const owner = data.agents.find(agent => agent.id === job.engineWorkspace!.stationId && agent.organizationId === organizationId);
        if (owner?.status !== "active" || !owner.capabilities.some(cap => cap.id === "developer.pr-babysitting")) {
          throw new Error("Update the owning Developer to enable PR babysitting.");
        }
        job.autoBabysitPr = true;
        job.prBabysitting = {
          enabled: true, generation: randomUUID(), referenceUrl: references[0]!.url,
          phase: "watching", message: "Checking the latest Copilot review.", requestedBy: actor,
          updatedAt: now, nextCheckAt: now,
        };
      }
      job.updatedAt = now;
      appendAudit(data, { organizationId, actor, action: enabled ? "investigation.pr-babysitting.enabled" : "investigation.pr-babysitting.disabled",
        targetType: "job", targetId: jobId, outcome: "succeeded" });
      return job;
    }, { organizationId, locks: [{ collection: "jobs", ids: [jobId] }, { collection: "agents" }, { collection: "incidents" }, { collection: "audits" }] });
  }

  async claimPrBabysittingTask(agent: AgentInventory): Promise<PrBabysittingTask | undefined> {
    const now = new Date().toISOString();
    const candidates = this.context.backend.listPrBabysittingJobIds
      ? (await this.context.backend.listPrBabysittingJobIds(agent.organizationId, agent.id)).map(id => ({ id }))
      : (await this.context.read({ organizationId: agent.organizationId, collections: ["jobs"] })).jobs.filter(job => job.organizationId === agent.organizationId
      && job.engineWorkspace?.stationId === agent.id && job.prBabysitting?.enabled)
      .sort((a, b) => a.prBabysitting!.nextCheckAt.localeCompare(b.prBabysitting!.nextCheckAt));
    for (const candidate of candidates) {
      const task = await this.context.mutate(data => {
        const job = data.jobs.find(item => item.id === candidate.id && item.organizationId === agent.organizationId
          && item.engineWorkspace?.stationId === agent.id && item.prBabysitting?.enabled);
        if (!job) return undefined;
        const loop = job.prBabysitting!;
        if (unavailable(job)) { stop(job, "attention", "The run stopped or its retained workspace is unavailable. Babysitting stopped."); return undefined; }
        const reference = job.providerReferences.find(ref => ref.url === loop.referenceUrl && ref.kind === "pull-request");
        if (!reference || reference.status.toUpperCase() !== "OPEN") {
          stop(job, "off", "The PR is no longer open. Babysitting stopped."); return undefined;
        }
        if (loop.lease) {
          if (loop.lease.expiresAt > now) return undefined;
          if (loop.phase === "requesting") {
            stop(job, "attention", "The review request was not confirmed. Check the PR before restarting babysitting."); return undefined;
          }
          loop.lease = undefined;
        }
        if (loop.phase === "repairing") {
          if (job.pendingEngineFollowUp || job.state !== "complete") return undefined;
          if (job.engineSummary?.split(/\r?\n/).some(line => line.trim() === PR_REVIEW_ITEM_CONFLICT)) {
            stop(job, "attention", `${PR_REVIEW_ITEM_CONFLICT}: the agent found no actionable review findings. Babysitting stopped for operator review; no further review or repair was requested.`);
            return undefined;
          }
          loop.phase = "requesting";
          loop.message = "Repair finished. Requesting a fresh Copilot review.";
          loop.nextCheckAt = now;
        }
        if (job.state !== "complete" || job.pendingEngineFollowUp || job.pendingVerificationResume || job.pendingOperatorSubmission) return undefined;
        if (loop.nextCheckAt > now) return undefined;
        loop.lease = { token: randomUUID(), expiresAt: new Date(Date.now() + 5 * 60_000).toISOString() };
        loop.updatedAt = now;
        return { jobId: job.id, generation: loop.generation, token: loop.lease.token,
          referenceUrl: loop.referenceUrl, action: loop.phase === "requesting" ? "request" as const : "inspect" as const };
      }, { organizationId: agent.organizationId, locks: [{ collection: "jobs", ids: [candidate.id] }] });
      if (task) return task;
    }
    return undefined;
  }

  async reportPrBabysitting(agent: AgentInventory, report: PrBabysittingReport): Promise<InvestigationJob | undefined> {
    const result = await this.context.mutate(data => {
      const job = data.jobs.find(item => item.id === report.jobId && item.organizationId === agent.organizationId
        && item.engineWorkspace?.stationId === agent.id);
      const loop = job?.prBabysitting;
      if (!job || !loop?.enabled || loop.generation !== report.generation || loop.lease?.token !== report.token
        || loop.lease.expiresAt <= new Date().toISOString()
        || loop.referenceUrl !== report.referenceUrl || (loop.phase === "requesting") !== (report.action === "request")) return undefined;
      if (unavailable(job)) { stop(job, "attention", "The run stopped. Babysitting stopped."); return { job }; }
      if (!job.providerReferences.some(ref => ref.url === loop.referenceUrl && ref.kind === "pull-request" && ref.status.toUpperCase() === "OPEN")) {
        stop(job, "off", "The PR is no longer open. Babysitting stopped."); return { job };
      }
      if (report.error || !report.snapshot) {
        if (report.action === "request" && report.requestAttempted) stop(job, "attention", report.error ?? "The reviewer returned no result.");
        else {
          loop.lease = undefined;
          loop.message = `Review check will retry: ${report.error ?? "The reviewer returned no result."}`.slice(0, 2_000);
          loop.nextCheckAt = new Date(Date.now() + POLL_MS).toISOString();
          loop.updatedAt = new Date().toISOString();
        }
        return { job };
      }
      const snapshot = report.snapshot;
      const now = new Date().toISOString();
      if (snapshot.state !== "open") { stop(job, "off", "The PR is no longer open. Babysitting stopped."); return { job }; }
      if (report.action === "request") {
        if (!snapshot.requested) { stop(job, "attention", "The reviewer did not confirm the review request."); return { job }; }
        loop.phase = "waiting";
        loop.reviewId = snapshot.review?.id;
        loop.headSha = snapshot.headSha;
        loop.reviewRequestedAt = now;
        loop.message = "Waiting for a fresh Copilot review.";
      } else {
        const review = snapshot.review;
        const fresh = review && review.headSha === snapshot.headSha
          && (loop.phase !== "waiting" || review.id !== loop.reviewId);
        if (!fresh || snapshot.requested) {
          if (loop.phase !== "waiting" || (!snapshot.requested && loop.headSha !== snapshot.headSha)) {
            loop.phase = snapshot.requested ? "waiting" : "requesting";
            loop.reviewId = review?.id;
            loop.headSha = snapshot.headSha;
            loop.reviewRequestedAt = snapshot.requested ? now : undefined;
          }
          loop.message = snapshot.requested || loop.phase === "waiting" ? "Waiting for a completed review of the latest commit." : "Requesting a review of the latest commit.";
        } else if (review.mediumOrHigher === 0 && review.unclassified > 0) {
          stop(job, "attention", "Some review findings have no recognized severity. Review them manually before restarting babysitting.");
        } else if (review.mediumOrHigher === 0 && review.manyLow) {
          stop(job, "attention", "The latest review has at least eight open low findings. Review them before restarting babysitting.");
        } else if (review.mediumOrHigher === 0) {
          loop.reviewId = review.id;
          loop.headSha = snapshot.headSha;
          stop(job, "clean", "Latest review has no medium-or-higher findings or large group of low findings. Babysitting finished.");
        } else {
          return { job, repair: { generation: report.generation, token: report.token, reviewId: review.id, headSha: snapshot.headSha } };
        }
      }
      loop.lease = undefined;
      loop.updatedAt = now;
      loop.nextCheckAt = new Date(Date.now() + (loop.phase === "requesting" ? 0 : POLL_MS)).toISOString();
      job.updatedAt = now;
      return { job };
    }, { organizationId: agent.organizationId, locks: [{ collection: "jobs", ids: [report.jobId] }] });
    if (result?.repair) {
      try {
        const queued = await this.conversations.queueEngineFollowUp(agent.organizationId, report.jobId,
          "system:pr-babysitting", `${ADDRESS_REVIEWS_PROMPT}\n\nAddress the medium-or-higher findings in Copilot review ${result.repair.reviewId} on ${report.referenceUrl}. Stay in this retained worktree and thread. Use focused validation; do not repeat the full verification suite.`, result.repair);
        return queued?.job;
      } catch (error) {
        return this.reportPrBabysitting(agent, { ...report, snapshot: undefined,
          error: error instanceof Error ? error.message.slice(0, 2_000) : "Could not queue the review repair." });
      }
    }
    return result?.job;
  }
}

function unavailable(job: InvestigationJob): boolean {
  return Boolean(job.archivedAt || job.cancellationRequestedAt || job.state === "failed" || job.state === "cancelled"
    || job.state === "blocked" || job.state === "duplicate"
    || job.engineWorkspace?.status !== "retained" || !job.engineSessionResumable || !job.engineSessionId
    || job.t3Automation?.mode === "paused" || job.state === "awaiting-operator-submission");
}

function stop(job: InvestigationJob, phase: "off" | "clean" | "attention", message: string): void {
  if (!job.prBabysitting) return;
  Object.assign(job.prBabysitting, { enabled: false, phase, message, lease: undefined, updatedAt: new Date().toISOString() });
}
