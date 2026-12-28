import { PR_BABYSITTING_POLL_MS, PrBabysittingTaskSchema, redactCredentials, type Incident, type InvestigationJob, type PrBabysittingTask, type PrReviewTokenUsage } from "@faultline/contracts";
import type { RepositoryPolicy } from "./config.js";
import type { BrokerRequest } from "./worker-support.js";
import { readGitHubPrReviews, requestGitHubPrReview } from "./github-pr-reviews.js";
import { randomUUID } from "node:crypto";
import { CodexClassifier, type PrReviewAssessmentInput } from "./codex-classifier.js";

export class PrBabysittingReconciler {
  private running = false;
  private nextPollAt = 0;
  private readonly classifier = new CodexClassifier();
  constructor(private readonly broker: BrokerRequest, private readonly getPolicy: (slug: string) => RepositoryPolicy | undefined,
    private readonly readReviews = readGitHubPrReviews, private readonly requestReview = requestGitHubPrReview) {}

  async reconcile(): Promise<void> {
    if (this.running || Date.now() < this.nextPollAt) return;
    this.running = true;
    this.nextPollAt = Date.now() + PR_BABYSITTING_POLL_MS;
    try {
      for (let processed = 0; processed < 32; processed += 1) {
        const response = await this.broker("/api/agent/pr-babysitting/claim", { method: "POST" });
        if (!response.ok) return;
        const { task: value } = await response.json() as { task: unknown };
        if (!value) return;
        const task = PrBabysittingTaskSchema.parse(value);
        let requestAttempted = false;
        try {
          const detail = await this.authorized(task);
          if (!detail) continue;
          const { job, incident } = detail;
          const repositorySlug = job.repositorySlug ?? incident.error.repository?.slug;
          const policy = repositorySlug && this.getPolicy(repositorySlug);
          if (!repositorySlug || !policy || policy.scm.adapterId !== "github") throw new Error("The recorded GitHub repository configuration is unavailable.");
          const target = { repositorySlug, referenceUrl: task.referenceUrl };
          const snapshot = await this.readReviews(target, undefined, (input, review) => this.assess(task.jobId, input, review));
          if (task.action === "request" && snapshot.state === "open") {
            if (policy.publication.mode !== "live") throw new Error("The repository is in dry-run mode. A live review request was not sent.");
            if (!await this.authorized(task)) continue;
            if (!snapshot.requested) {
              const result = await this.requestReview({ ...target, expectedHeadSha: snapshot.headSha, writeMode: "live",
                authorize: async () => {
                  const allowed = Boolean(await this.authorized(task)) && this.getPolicy(repositorySlug)?.publication.mode === "live";
                  requestAttempted = allowed;
                  return allowed;
                },
              });
              snapshot.requested = result.requested;
            }
          }
          const saved = await this.broker("/api/agent/pr-babysitting/report", {
            method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ...task, snapshot }),
          });
          if (!saved.ok) throw new Error("The PR review result could not be saved.");
        } catch (error) {
          await this.broker("/api/agent/pr-babysitting/report", {
            method: "POST", headers: { "content-type": "application/json" },
            body: JSON.stringify({ ...task, requestAttempted, error: redactCredentials(error instanceof Error ? error.message : String(error)).slice(0, 2_000) }),
          });
        }
      }
    } finally { this.running = false; }
  }

  private async assess(jobId: string, input: PrReviewAssessmentInput, review: { reviewId: string; headSha: string }) {
    const safeInput = JSON.parse(redactCredentials(JSON.stringify(input))) as PrReviewAssessmentInput;
    const startedAt = Date.now();
    const attemptUsage: PrReviewTokenUsage[] = [];
    const luna = await this.classifier.classifyPrReview(safeInput, usage => attemptUsage.push(usage ?? {}))
      .then(result => ({ model: "gpt-6-luna", result, latencyMs: Date.now() - startedAt }))
      .catch(error => ({ model: "gpt-6-luna", error: redactCredentials(error instanceof Error ? error.message : "Luna assessment failed.").slice(0, 2000),
        latencyMs: Date.now() - startedAt }));
    const response = await this.broker(`/api/agent/jobs/${encodeURIComponent(jobId)}/pr-review-assessment`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ inquiryId: randomUUID(), ...review, input: safeInput, luna: { ...luna, attemptUsage } }),
    });
    if (!response.ok) throw new Error(`Readiness comparison could not be recorded (${response.status}).`);
    if (!("result" in luna)) throw new Error(luna.error);
    return luna.result;
  }

  private async authorized(task: PrBabysittingTask): Promise<{ job: InvestigationJob; incident: Incident } | undefined> {
    const response = await this.broker(`/api/agent/jobs/${encodeURIComponent(task.jobId)}/investigation-result`);
    if (response.status === 429 || response.status >= 500) throw new Error(`The Hub is temporarily unavailable (${response.status}).`);
    if (!response.ok) return undefined;
    const detail = await response.json() as { job: InvestigationJob; incident: Incident };
    const { job } = detail;
    const loop = job.prBabysitting;
    if (job.id !== task.jobId || !loop?.enabled || loop.generation !== task.generation
      || loop.lease?.token !== task.token || loop.lease.expiresAt <= new Date().toISOString()
      || loop.referenceUrl !== task.referenceUrl || job.archivedAt || job.cancellationRequestedAt
      || job.state !== "complete" || job.engineWorkspace?.status !== "retained"
      || job.t3Automation?.mode === "paused" || !job.providerReferences.some(ref =>
        ref.organizationId === job.organizationId && ref.adapterId === "github" && ref.kind === "pull-request"
        && ref.status.toUpperCase() === "OPEN" && ref.url === task.referenceUrl)) return undefined;
    return detail;
  }
}
