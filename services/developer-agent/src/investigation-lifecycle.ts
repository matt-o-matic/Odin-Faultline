import {
  followUpMergeCutoff,
  mergeRunFollowUps,
  redactCredentials,
  type EngineAdapter,
  type Incident,
  type InvestigationJob,
  type ProviderAdapter,
  type ProviderObjectReference,
  type RunFollowUpSession,
} from "@faultline/contracts";
import { createHash } from "node:crypto";
import type { RepositoryPolicy } from "./config.js";
import { PrBabysittingReconciler } from "./pr-babysitting.js";
import type {
  BrokerRequest,
  ClaimedJob,
} from "./worker-support.js";

interface CleanupCandidate {
  job: InvestigationJob;
  incident: Incident;
  portalRunUrl?: string;
}

const CLEANUP_INITIAL_DELAY_MS = 5 * 60_000;
const CLEANUP_MAX_DELAY_MS = 24 * 60 * 60_000;
const CLEANUP_TIMEOUT_MS = 30 * 24 * 60 * 60_000;

interface InvestigationLifecycleOptions {
  brokerRequest: BrokerRequest;
  engine: EngineAdapter;
  engines?: ReadonlyMap<string, EngineAdapter>;
  legacyEngine?: EngineAdapter;
  getPolicy(slug: string): RepositoryPolicy | undefined;
  getProvider(adapterId: string): ProviderAdapter;
  isJobActive(jobId: string): boolean;
  cleanupWorkspace(jobId: string): Promise<boolean>;
}

export class InvestigationLifecycle {
  private reconciling = false;
  private readonly prBabysitting: PrBabysittingReconciler;

  constructor(private readonly options: InvestigationLifecycleOptions) {
    options.engines ??= new Map([
      [options.engine.id, options.engine],
      ...(options.legacyEngine ? [[options.legacyEngine.id, options.legacyEngine] as const] : []),
    ]);
    this.prBabysitting = new PrBabysittingReconciler(options.brokerRequest, options.getPolicy);
  }

  async reconcileSessionCleanup(): Promise<void> {
    if (this.reconciling) return;
    this.reconciling = true;
    try {
      await this.prBabysitting.reconcile().catch(() => undefined);
      const response = await this.options.brokerRequest(
        "/api/agent/session-cleanup",
      );
      if (!response.ok) {
        throw new Error(
          `Unable to load investigation cleanup candidates (${response.status}).`,
        );
      }
      const candidates = await response.json() as CleanupCandidate[];
      for (const candidate of candidates.slice(0, 20)) {
        if (this.options.isJobActive(candidate.job.id)) continue;
        await this.reconcileCandidate(candidate).catch(async (error) => {
          const cleanup = candidate.job.sessionCleanup;
          if (!cleanup) return;
          const lastCheckedAt = new Date().toISOString();
          const attempts = cleanup.attempts + 1;
          await this.reportSessionCleanup(candidate.job.id, {
            cleanup: cleanupRetryState(
              cleanup,
              attempts,
              lastCheckedAt,
              redactCredentials(
                error instanceof Error ? error.message : String(error),
              ).slice(0, 2_000),
            ),
          }).catch(() => undefined);
        });
      }
    } finally {
      this.reconciling = false;
    }
  }

  async publishInvestigationComment(
    jobId: string,
    portalRunUrl?: string,
  ): Promise<void> {
    const response = await this.options.brokerRequest(
      `/api/agent/jobs/${encodeURIComponent(jobId)}/investigation-result`,
    );
    if (response.status === 404) return;
    if (!response.ok) {
      throw new Error(
        `Unable to load investigation result for issue publication (${response.status}).`,
      );
    }
    const detail = await response.json() as {
      job: ClaimedJob;
      incident: Incident;
    };
    const repository = detail.incident.error.repository;
    const policy = repository
      ? this.options.getPolicy(repository.slug)
      : undefined;
    const issue = detail.job.providerReferences.find((reference) =>
      reference.adapterId === policy?.tracker.adapterId
      && (reference.kind === "issue" || reference.kind === "work-item"));
    if (!policy
      || policy.publication.mode !== "live"
      || !issue
      || (!detail.job.engineSummary && !detail.job.failureCheckpoint)) {
      return;
    }
    const tracker = this.options.getProvider(policy.tracker.adapterId);
    const attempts = (detail.job.investigationComment?.attempts ?? 0) + 1;
    const lastAttemptAt = new Date().toISOString();
    const body = investigationCommentBody(
      detail.job,
      detail.incident,
      portalRunUrl,
    );
    const contentSha256 = createHash("sha256").update(body).digest("hex");
    if (!tracker.upsertIssueComment) {
      await this.reportInvestigationComment(jobId, {
        status: "skipped",
        attempts,
        contentSha256,
        lastAttemptAt,
        failure: `${tracker.id} does not support investigation comments.`,
      });
      return;
    }
    try {
      const comment = await tracker.upsertIssueComment({
        incident: detail.incident,
        binding: policy.tracker,
        reference: issue,
        operationKey: `${jobId}:investigation-result`,
        body,
      });
      await this.reportInvestigationComment(jobId, {
        status: "synchronized",
        attempts,
        contentSha256,
        comment,
        lastAttemptAt,
        synchronizedAt: new Date().toISOString(),
      });
    } catch (error) {
      const failure = redactCredentials(
        error instanceof Error ? error.message : String(error),
      ).slice(0, 2_000);
      await this.reportInvestigationComment(jobId, {
        status: "failed",
        attempts,
        contentSha256,
        lastAttemptAt,
        failure,
      }).catch(() => undefined);
      throw new Error(failure, { cause: error });
    }
  }

  private async reconcileCandidate(candidate: CleanupCandidate): Promise<void> {
    const cleanup = candidate.job.sessionCleanup;
    const repository = candidate.incident.error.repository;
    if (!cleanup || !repository) return;
    const policy = this.options.getPolicy(repository.slug);
    if (!policy) {
      throw new Error(
        "The repository policy required for session cleanup is unavailable.",
      );
    }
    const pullRequests = candidate.job.providerReferences.filter((reference) =>
      reference.kind === "pull-request" || reference.kind === "merge-request");
    if (!pullRequests.length) {
      const provider = this.options.getProvider(policy.scm.adapterId);
      const reference = await provider.findBranchChangeRequest?.({
        incident: candidate.incident,
        binding: policy.scm,
        branch: `faultline/${candidate.incident.id.replace(/^inc_/, "").slice(0, 12)}-${candidate.job.id.replace(/[^\w.-]/g, "-").replace(/^job_/, "").slice(0, 8)}`,
        baseBranch: policy.defaultBranch,
      });
      const now = new Date().toISOString();
      await this.reportSessionCleanup(candidate.job.id, {
        cleanup: { ...cleanup, status: "pending", attempts: cleanup.attempts + 1,
          lastCheckedAt: now, nextCheckAt: new Date(Date.parse(now) + 300_000).toISOString(), failure: undefined },
        ...(reference ? { providerReferences: [reference] } : {}),
        followUpSessions: await this.readFollowUpSessions(candidate.job, reference ? [reference] : []),
      });
      // Discovery never runs the engine, publishes comments, or cleans up the
      // operator's workspace. The next poll uses the normal recorded-PR path.
      return;
    }
    const currentPullRequests: ProviderObjectReference[] = [];
    for (const pullRequest of pullRequests) {
      if (pullRequest.organizationId !== candidate.job.organizationId
        || pullRequest.adapterId !== policy.scm.adapterId) {
        throw new Error("The recorded pull request does not match this tenant and SCM policy.");
      }
      const current = await this.options.getProvider(policy.scm.adapterId).getReferenceStatus(
        pullRequest, policy.scm, repository,
      );
      if (!current) throw new Error("A provider no longer returned a recorded pull request.");
      currentPullRequests.push(current);
    }
    const attempts = cleanup.attempts + 1;
    const lastCheckedAt = new Date().toISOString();
    await this.reportSessionCleanup(candidate.job.id, {
      cleanup: cleanupRetryState(cleanup, attempts, lastCheckedAt),
      providerReferences: currentPullRequests,
      followUpSessions: await this.readFollowUpSessions(candidate.job, currentPullRequests),
    });
    if (currentPullRequests.some((reference) => reference.status.toUpperCase() !== "MERGED")) return;
    if (policy.publication.mode !== "live") {
      throw new Error("Linked ticket closure requires live repository publication policy.");
    }
    await this.authorizeTicketClosure(candidate.job.id, policy);
    if (candidate.job.recurrenceComment
      && !["synchronized", "skipped"].includes(candidate.job.recurrenceComment.status)) {
      await this.publishRecurrenceComment(candidate, policy);
    }
    if (candidate.job.investigationComment?.status !== "synchronized") {
      await this.publishInvestigationComment(candidate.job.id, candidate.portalRunUrl);
    }
    const currentIssues: ProviderObjectReference[] = [];
    const issues = candidate.job.providerReferences.filter((reference) =>
      reference.kind === "issue" || reference.kind === "work-item");
    for (const issue of issues) {
      const binding = [policy.tracker, policy.scm].find((entry) => entry.adapterId === issue.adapterId);
      if (!binding || issue.organizationId !== candidate.job.organizationId
        || issue.organizationId !== candidate.incident.organizationId) {
        throw new Error("A linked tracker item does not match this tenant's configured providers.");
      }
      const tracker = this.options.getProvider(binding.adapterId);
      const current = await tracker.getReferenceStatus(issue, binding, repository);
      if (!current) throw new Error("A recorded tracker item is unavailable for closure.");
      if (!tracker.upsertIssueComment || !tracker.closeIssue) {
        throw new Error(`${tracker.id} does not support linked ticket closure and comments.`);
      }
      await this.authorizeTicketClosure(candidate.job.id, policy);
      const operationKey = `${candidate.job.id}:merged:${issue.adapterId}:${issue.externalId}`;
      await tracker.upsertIssueComment({
        incident: candidate.incident, binding, reference: current, operationKey,
        body: [
          "## Faultline resolution",
          "",
          "The verified fix was merged:",
          ...currentPullRequests.map((reference) => `- ${reference.url}`),
          "",
          candidate.job.engineSummary ?? "The investigation completed successfully.",
          ...(candidate.portalRunUrl ? ["", `Investigation: ${candidate.portalRunUrl}`] : []),
        ].join("\n"),
      });
      await this.authorizeTicketClosure(candidate.job.id, policy);
      const closed = await tracker.closeIssue({
        jobId: candidate.job.id, incident: candidate.incident, binding, reference: current, operationKey,
      });
      if (!["CLOSED", "DONE", "RESOLVED"].includes(closed.status.toUpperCase())) {
        throw new Error(`${tracker.id} has not confirmed that the linked ticket is closed.`);
      }
      currentIssues.push(closed);
      await this.reportSessionCleanup(candidate.job.id, {
        cleanup: cleanupRetryState(cleanup, attempts, lastCheckedAt),
        providerReferences: [...currentIssues, ...currentPullRequests],
      });
    }
    const sessionTargets = sessionArchiveTargets(
      candidate.job,
      this.options.engines,
      this.options.engine,
    );
    if (!sessionTargets.length) {
      throw new Error("No engine session identity was recorded for cleanup.");
    }
    const unsupported = sessionTargets.find((target) => !target.engine.archiveSession);
    if (unsupported) {
      throw new Error(
        `${unsupported.engine.id} does not support persistent session archival.`,
      );
    }
    const archived = new Set(cleanup.archivedSessionIds);
    for (const target of sessionTargets) {
      if (archived.has(target.sessionId)) continue;
      await target.engine.archiveSession!(target.sessionId);
      archived.add(target.sessionId);
      await this.reportSessionCleanup(candidate.job.id, {
        cleanup: {
          ...cleanup,
          status: "archiving",
          attempts,
          lastCheckedAt,
          nextCheckAt: new Date(Date.now() + 5 * 60_000).toISOString(),
          archivedSessionIds: [...archived],
          failure: undefined,
        },
        providerReferences: [...currentIssues, ...currentPullRequests],
      });
    }
    await this.reportSessionCleanup(candidate.job.id, {
      cleanup: {
        ...cleanup,
        status: "cleaning",
        attempts,
        lastCheckedAt,
        nextCheckAt: new Date(Date.now() + 5 * 60_000).toISOString(),
        archivedSessionIds: [...archived],
        failure: undefined,
      },
      providerReferences: [...currentIssues, ...currentPullRequests],
    });
    if (!await this.options.cleanupWorkspace(candidate.job.id)) {
      throw new Error("The retained workspace could not be confirmed for cleanup.");
    }
    await this.reportSessionCleanup(candidate.job.id, {
      cleanup: {
        ...cleanup,
        status: "complete",
        attempts,
        lastCheckedAt,
        nextCheckAt: lastCheckedAt,
        archivedSessionIds: [...archived],
        completedAt: new Date().toISOString(),
        failure: undefined,
      },
      providerReferences: [...currentIssues, ...currentPullRequests],
    });
  }

  private async authorizeTicketClosure(jobId: string, policy: RepositoryPolicy): Promise<void> {
    const response = await this.options.brokerRequest(
      `/api/agent/jobs/${encodeURIComponent(jobId)}/ticket-closure`,
    );
    if (!response.ok) {
      throw new Error("Hub has not authorized linked ticket closure for this investigation.");
    }
    const authorization = await response.json() as {
      authorized?: boolean;
      bindings?: Pick<RepositoryPolicy, "scm" | "tracker">;
    };
    if (authorization.authorized !== true) {
      throw new Error("Hub has not authorized linked ticket closure for this investigation.");
    }
    for (const role of ["scm", "tracker"] as const) {
      const current = authorization.bindings?.[role];
      if (!current || (["adapterId", "registrationId", "projectKey", "closeStatus", "baseUrl"] as const)
        .some((field) => current[field] !== policy[role][field])) {
        throw new Error("Repository tracker policy changed; reconcile configuration before closing linked tickets.");
      }
    }
  }

  private async reportSessionCleanup(
    jobId: string,
    update: {
      cleanup: NonNullable<InvestigationJob["sessionCleanup"]>;
      providerReferences?: ProviderObjectReference[];
      followUpSessions?: RunFollowUpSession[];
    },
  ): Promise<void> {
    const response = await this.options.brokerRequest(
      `/api/agent/jobs/${encodeURIComponent(jobId)}/session-cleanup`,
      {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(update),
      },
    );
    if (!response.ok) {
      throw new Error(
        `Unable to record investigation session cleanup (${response.status}).`,
      );
    }
  }

  private async readFollowUpSessions(job: InvestigationJob, references: ProviderObjectReference[]): Promise<RunFollowUpSession[]> {
    const mergedAt = followUpMergeCutoff(references);
    const sessions = mergeRunFollowUps(job).sessions;
    const results: RunFollowUpSession[] = [];
    const signal = AbortSignal.timeout(5_000);
    for (const session of sessions) {
      if (mergedAt && session.mergedAt === mergedAt && session.status === "complete") {
        results.push(session);
        continue;
      }
      const engine = this.options.engines?.get(session.adapterId);
      try {
        const count = signal.aborted ? undefined : await engine?.readSessionPromptCount?.(session.sessionId, mergedAt, signal);
        results.push({ sessionId: session.sessionId, adapterId: session.adapterId,
          ...(count ?? { status: "unavailable" as const, observedAt: new Date().toISOString(), ...(mergedAt ? { mergedAt } : {}) }) });
      } catch {
        // Observability must not delay ticket closure or workspace cleanup.
        results.push({ sessionId: session.sessionId, adapterId: session.adapterId,
          status: "unavailable", observedAt: new Date().toISOString(), ...(mergedAt ? { mergedAt } : {}) });
      }
    }
    return results;
  }

  private async reportInvestigationComment(
    jobId: string,
    publication: NonNullable<ClaimedJob["investigationComment"]>,
  ): Promise<void> {
    const response = await this.options.brokerRequest(
      `/api/agent/jobs/${encodeURIComponent(jobId)}/investigation-comment`,
      {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(publication),
      },
    );
    if (!response.ok) {
      throw new Error(
        `Unable to record investigation comment publication (${response.status}).`,
      );
    }
  }

  private async publishRecurrenceComment(
    candidate: CleanupCandidate,
    policy: RepositoryPolicy,
  ): Promise<void> {
    const issue = candidate.job.providerReferences.find((reference) =>
      reference.adapterId === policy.tracker.adapterId
      && (reference.kind === "issue" || reference.kind === "work-item"));
    if (!issue) return;
    const tracker = this.options.getProvider(policy.tracker.adapterId);
    const attempts = (candidate.job.recurrenceComment?.attempts ?? 0) + 1;
    const lastAttemptAt = new Date().toISOString();
    const body = recurrenceCommentBody(
      candidate.job,
      candidate.incident,
      candidate.portalRunUrl,
    );
    const contentSha256 = createHash("sha256").update(body).digest("hex");
    if (!tracker.upsertIssueComment) {
      await this.reportRecurrenceComment(candidate.job.id, {
        status: "skipped",
        attempts,
        contentSha256,
        lastAttemptAt,
        failure: `${tracker.id} does not support recurrence comments.`,
      });
      return;
    }
    try {
      const comment = await tracker.upsertIssueComment({
        incident: candidate.incident,
        binding: policy.tracker,
        reference: issue,
        operationKey: `${candidate.job.id}:recurrence`,
        body,
      });
      await this.reportRecurrenceComment(candidate.job.id, {
        status: "synchronized",
        attempts,
        contentSha256,
        comment,
        lastAttemptAt,
        synchronizedAt: new Date().toISOString(),
      });
    } catch (error) {
      const failure = redactCredentials(
        error instanceof Error ? error.message : String(error),
      ).slice(0, 2_000);
      await this.reportRecurrenceComment(candidate.job.id, {
        status: "failed",
        attempts,
        contentSha256,
        lastAttemptAt,
        failure,
      }).catch(() => undefined);
      throw new Error(failure, { cause: error });
    }
  }

  private async reportRecurrenceComment(
    jobId: string,
    publication: NonNullable<ClaimedJob["recurrenceComment"]>,
  ): Promise<void> {
    const response = await this.options.brokerRequest(
      `/api/agent/jobs/${encodeURIComponent(jobId)}/recurrence-comment`,
      {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(publication),
      },
    );
    if (!response.ok) {
      throw new Error(
        `Unable to record recurrence comment publication (${response.status}).`,
      );
    }
  }
}

function cleanupRetryState(
  cleanup: NonNullable<InvestigationJob["sessionCleanup"]>,
  attempts: number,
  lastCheckedAt: string,
  failure?: string,
): NonNullable<InvestigationJob["sessionCleanup"]> {
  const timedOut = Date.parse(lastCheckedAt) - Date.parse(cleanup.eligibleAt)
    >= CLEANUP_TIMEOUT_MS;
  if (timedOut) {
    return {
      ...cleanup,
      status: "timed-out",
      attempts,
      lastCheckedAt,
      nextCheckAt: lastCheckedAt,
      failure: `Session cleanup stopped after 30 days. ${failure ?? "The tracker item is still open or the pull request is not merged."}`.slice(0, 2_000),
    };
  }
  const delayMs = Math.min(
    CLEANUP_INITIAL_DELAY_MS * 2 ** Math.min(Math.max(0, attempts - 1), 16),
    CLEANUP_MAX_DELAY_MS,
  );
  return {
    ...cleanup,
    status: "pending",
    attempts,
    lastCheckedAt,
    nextCheckAt: new Date(Date.parse(lastCheckedAt) + delayMs).toISOString(),
    failure,
  };
}

export function startInvestigationCleanupReconciler(worker: {
  reconcileSessionCleanup(): Promise<void>;
}): NodeJS.Timeout {
  const reconcile = () =>
    void worker.reconcileSessionCleanup().catch(() => undefined);
  reconcile();
  return setInterval(reconcile, 60_000);
}

function investigationCommentBody(
  job: ClaimedJob,
  incident: Incident,
  portalRunUrl?: string,
): string {
  const summary = redactCredentials(
    job.engineSummary?.trim()
      || [
        "## Root cause",
        "",
        "Root cause was not established because the investigation did not complete.",
        "",
        "## Investigation findings",
        "",
        job.failureCheckpoint?.detail
          ?? job.message
          ?? "No completed engine report was recorded.",
        "",
        "## Actions taken or attempted",
        "",
        "Faultline retained the available investigation evidence and workspace for follow-up.",
        "",
        "## Validation",
        "",
        "Independent validation did not complete.",
        "",
        "## Remaining risk and next steps",
        "",
        "Resume or retry the investigation before treating this incident as resolved.",
      ].join("\n"),
  ).slice(0, 18_000);
  const verification = job.verification
    ? `${job.verification.passed ? "Passed" : "Failed"}: ${redactCredentials(
        job.verification.summary,
      ).slice(0, 2_000)}`
    : "No independent verification result is recorded.";
  const routes = (job.engineRoutes ?? [])
    .map((event) => `${event.selection.adapterId}/${event.selection.modelId}`)
    .filter((value, index, values) => values.indexOf(value) === index);
  return [
    "## Faultline investigation result",
    "",
    `- Run: ${portalRunUrl ? `[${job.id}](${portalRunUrl})` : job.id}`,
    `- Incident: ${incident.title}`,
    `- Run status: ${job.state}`,
    `- Engine route${routes.length === 1 ? "" : "s"}: ${
      routes.length ? routes.join(" → ") : job.engineId ?? "not recorded"
    }`,
    "",
    summary,
    "",
    "### Faultline verification status",
    "",
    verification,
    "",
    "_This comment is maintained by Faultline and is updated when the investigation, verification, or publication result changes._",
  ].join("\n").slice(0, 24_000);
}

function recurrenceCommentBody(
  job: InvestigationJob,
  incident: Incident,
  portalRunUrl?: string,
): string {
  return [
    "## Faultline recurrence",
    "",
    "This issue was reopened because the monitored failure occurred again.",
    "",
    `- Faultline Run: ${portalRunUrl
      ? `[${job.id}](${portalRunUrl})`
      : job.id}`,
    `- Incident: ${incident.title}`,
    `- Observed: ${incident.lastSeenAt}`,
    "",
    "A fresh investigation has been started. Its consolidated root cause and actions will be maintained in a separate comment on this issue.",
  ].join("\n");
}

function sessionArchiveTargets(
  job: InvestigationJob,
  engines: ReadonlyMap<string, EngineAdapter> | undefined,
  fallback: EngineAdapter,
): Array<{ sessionId: string; engine: EngineAdapter }> {
  const targets = new Map<string, EngineAdapter>();
  const add = (sessionId: string | undefined, adapterId: string | undefined) => {
    if (!sessionId) return;
    targets.set(sessionId, engines?.get(adapterId ?? "") ?? fallback);
  };
  add(job.codexThreadId, "codex");
  add(job.engineSessionId, job.engineId);
  for (const session of job.t3Sessions ?? []) add(session.sessionId, session.adapterId);
  for (const event of job.engineRoutes ?? []) {
    add(event.engineSessionId, event.selection.adapterId);
  }
  return [...targets].map(([sessionId, engine]) => ({ sessionId, engine }));
}
