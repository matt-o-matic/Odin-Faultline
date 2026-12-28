import { IncidentSchema, InvestigationJobSchema, RepositoryDesiredStateSchema, resolveRegisteredProviderBinding, mergeRunFollowUps, type AgentInventory, type Incident, type InvestigationJob, type InvestigationSessionCleanupUpdate, type ProviderBinding, type ProviderObjectReference } from "@faultline/contracts";
import { randomUUID } from "node:crypto";
import { completeMergedRun, reconcilePublicationOutcome } from "./publication-outcome.js";
import { attentionInvestigation } from "./incident-attention.js";
import { appendAudit, latestDesiredState, normalizeData, type BrokerData } from "./store-data.js";
import type { StoreContext } from "./store-context.js";
import { incidentForInvestigation } from "./store-work-helpers.js";
import { pullRequestDiscoveryIntervalSeconds } from "./pull-request-discovery-schedule.js";
import type { HubRun } from "./run-activity.js";
import { syncCombinedIncidents } from "./store-combined-incidents.js";

export class SessionCleanupStore {
  constructor(private readonly context: StoreContext) {}

  async authorizeTicketClosure(agent: AgentInventory, jobId: string): Promise<{
    authorized: boolean; reason?: string; job?: InvestigationJob; incident?: Incident;
    bindings?: { scm: ProviderBinding; tracker: ProviderBinding };
  }> {
    let snapshot;
    if (this.context.backend.readTicketClosureDocument) {
      snapshot = await this.context.backend.readTicketClosureDocument(agent.organizationId, jobId);
    } else {
      const data = await this.context.read({ organizationId: agent.organizationId,
        collections: ["jobs", "incidents", "repositoryDesiredStates"] });
      const job = data.jobs.find((candidate) => candidate.id === jobId && candidate.organizationId === agent.organizationId);
      const incident = data.incidents.find((candidate) => candidate.id === job?.incidentId && candidate.organizationId === agent.organizationId);
      const jobs = data.jobs.filter((candidate) => candidate.incidentId === incident?.id && candidate.organizationId === agent.organizationId);
      snapshot = job && incident ? { job, incident,
        authoritativeJobId: attentionInvestigation(jobs)?.id ?? null,
        newestJobId: jobs.sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id))[0]?.id ?? null,
        desiredState: latestDesiredState(data.repositoryDesiredStates, agent.organizationId),
      } : undefined;
    }
    if (!snapshot) return { authorized: false, reason: "Investigation not found." };
    const job = InvestigationJobSchema.parse(snapshot.job);
    const incident = IncidentSchema.parse(snapshot.incident);
    if (job.organizationId !== agent.organizationId || incident.organizationId !== agent.organizationId
      || job.claimedBy !== agent.id || job.engineWorkspace?.stationId !== agent.id) {
      return { authorized: false, reason: "Investigation owner does not match." };
    }
    if (job.state !== "complete" || snapshot.authoritativeJobId !== job.id || snapshot.newestJobId !== job.id) {
      return { authorized: false, reason: "A current completed investigation is required." };
    }
    if (incident.duplicateOfIncidentId || incident.state !== "closed" || incident.status !== "resolved"
      || incident.closure?.closedBy !== "system:pr-merge") {
      return { authorized: false, reason: "The incident must be resolved by its merged pull requests." };
    }
    const changes = job.providerReferences.filter((reference) => reference.kind === "pull-request" || reference.kind === "merge-request");
    if (!changes.length || changes.some((reference) => reference.organizationId !== agent.organizationId || reference.status.toUpperCase() !== "MERGED")) {
      return { authorized: false, reason: "Every recorded change request must be merged." };
    }
    const desiredState = snapshot.desiredState ? RepositoryDesiredStateSchema.parse(snapshot.desiredState) : undefined;
    const projected = incidentForInvestigation(incident, job);
    const policy = desiredState?.configuration.repositories.find((candidate) => candidate.slug === projected.error.repository?.slug);
    if (desiredState?.organizationId !== agent.organizationId || policy?.publication.mode !== "live") {
      return { authorized: false, reason: "The current repository policy must permit live publication." };
    }
    try {
      const registrations = desiredState.configuration.providerRegistrations;
      const scm = resolveRegisteredProviderBinding(registrations, policy.scm, "scm", policy.slug);
      const tracker = resolveRegisteredProviderBinding(registrations, policy.tracker, "tracker", policy.slug);
      return { authorized: true, job, incident: projected, bindings: { scm, tracker } };
    } catch {
      return { authorized: false, reason: "The current provider configuration is unavailable." };
    }
  }

  async setPullRequestStatus(
    agent: AgentInventory,
    jobId: string,
    reference: ProviderObjectReference,
  ): Promise<InvestigationJob | undefined> {
    const found = this.context.backend.findJobById
      ? await this.context.backend.findJobById(agent.organizationId, jobId)
      : (await this.context.read({ organizationId: agent.organizationId, collections: ["jobs"] })).jobs.find((job) => job.id === jobId);
    const existing = found ? InvestigationJobSchema.parse(found) : undefined;
    if (!existing) return undefined;
    return this.context.mutateIncidentWorkset(agent.organizationId, existing.incidentId, (workset) => {
      const job = workset.jobs.find((candidate) => candidate.id === jobId
        && candidate.organizationId === agent.organizationId
        && (candidate.claimedBy ?? candidate.engineWorkspace?.stationId) === agent.id
        && !candidate.archivedAt);
      if (!job) return undefined;
      const recorded = job.providerReferences.find((candidate) => candidate.kind === "pull-request"
        && candidate.adapterId === reference.adapterId && candidate.externalId === reference.externalId
        && candidate.url === reference.url);
      if (!recorded || reference.kind !== recorded.kind || reference.organizationId !== agent.organizationId) {
        throw new Error("Only the recorded PR can be refreshed.");
      }
      if (recorded.status.toUpperCase() !== "MERGED") recorded.status = reference.status;
      if (!recorded.mergedAt && reference.status.toUpperCase() === "MERGED" && reference.mergedAt) recorded.mergedAt = reference.mergedAt;
      const now = new Date().toISOString();
      job.followUps = mergeRunFollowUps(job, [], now);
      const merged = completeMergedRun(job, now);
      const incident = workset.incidents.find((candidate) => candidate.id === job.incidentId
        && candidate.organizationId === agent.organizationId);
      if (incident && merged) {
        incident.timeline.unshift({ id: randomUUID(), at: now, kind: "pull-request",
          label: "Complete", detail: job.message });
        incident.timeline = incident.timeline.slice(0, 60);
      }
      if (incident && attentionInvestigation(workset.jobs.filter((candidate) =>
        candidate.incidentId === incident.id && candidate.organizationId === agent.organizationId))?.id === job.id) {
        reconcilePublicationOutcome(incident, job, now);
        if (incident.closure?.closedBy === "system:pr-merge") syncCombinedIncidents(workset, job, now);
      }
      appendAudit(workset, { organizationId: agent.organizationId, actor: agent.id,
        action: "investigation.pull-request.refreshed", targetType: "job", targetId: job.id,
        outcome: "succeeded", reason: `PR #${recorded.externalId}: ${recorded.status}` });
      return job;
    }, { combinedJobId: existing.id });
  }

  async listSessionCleanupCandidates(
    agent: AgentInventory,
    now = new Date().toISOString(),
    limit = 20,
  ): Promise<Array<{
    job: InvestigationJob;
    incident: BrokerData["incidents"][number];
  }>> {
    const data = this.context.backend.readSessionCleanupDocument
      ? normalizeData(await this.context.backend.readSessionCleanupDocument(agent.organizationId, agent.id, now, limit), agent.organizationId, false)
      : await this.context.read({
      organizationId: agent.organizationId,
      collections: ["jobs", "incidents"],
    });
    return data.jobs
      // A run that recorded a review request is watched while a PR is open,
      // whatever state the run was left in: a merged PR finishes the run, and
      // a PR closed without merging ends watching for good. Completed runs
      // are additionally watched for cleanup.
      .filter((job) =>
        job.organizationId === agent.organizationId
        && !job.archivedAt
        && job.engineWorkspace?.stationId === agent.id
        && !closedWithoutMerge(job)
        && (canDiscoverPullRequest(job) || (job.state === "complete" && job.sessionCleanup)
          || job.providerReferences.some(isOpenPullRequest)))
      .map((job) => job.sessionCleanup ? job : { ...job, sessionCleanup: {
        status: "pending" as const, eligibleAt: now, nextCheckAt: now, attempts: 0, archivedSessionIds: [],
      } })
      .filter((job) => {
        const cleanup = job.sessionCleanup!;
        if (cleanup.status === "complete") return false;
        const sinceChecked = cleanup.lastCheckedAt ? Date.parse(now) - Date.parse(cleanup.lastCheckedAt) : undefined;
        // Without a recorded PR the station can only look for one, at the
        // pace the run's last Hub activity allows.
        if (!hasChangeRequest(job)) {
          const interval = pullRequestDiscoveryIntervalSeconds(
            (job as HubRun).lastActivityAt ?? job.updatedAt, now);
          if (interval === undefined) return false;
          if (canDiscoverPullRequest(job) && sinceChecked !== undefined) return sinceChecked >= interval * 1_000;
          return cleanup.status !== "timed-out" && cleanup.nextCheckAt <= now
            && (sinceChecked === undefined || sinceChecked >= interval * 1_000);
        }
        if (job.providerReferences.some(isOpenPullRequest) && sinceChecked !== undefined) {
          return sinceChecked >= 300_000;
        }
        return cleanup.status !== "timed-out" && cleanup.nextCheckAt <= now;
      })
      .sort((left, right) =>
        (left.sessionCleanup!.lastCheckedAt ?? left.sessionCleanup!.eligibleAt).localeCompare(
          right.sessionCleanup!.lastCheckedAt ?? right.sessionCleanup!.eligibleAt))
      .flatMap((job) => {
        const incident = data.incidents.find((candidate) =>
          candidate.id === job.incidentId
          && candidate.organizationId === agent.organizationId);
        return incident ? [{ job, incident: incidentForInvestigation(incident, job) }] : [];
      })
      .slice(0, Math.max(1, Math.min(100, limit)));
  }

  async setSessionCleanup(
    agent: AgentInventory,
    jobId: string,
    update: InvestigationSessionCleanupUpdate,
  ): Promise<InvestigationJob | undefined> {
    const found = this.context.backend.findJobById
      ? await this.context.backend.findJobById(agent.organizationId, jobId)
      : (await this.context.read({ organizationId: agent.organizationId, collections: ["jobs"] })).jobs.find((job) => job.id === jobId);
    const existing = found ? InvestigationJobSchema.parse(found) : undefined;
    if (!existing) return undefined;
    return this.context.mutateIncidentWorkset(agent.organizationId, existing.incidentId, (data) => {
      const job = data.jobs.find((candidate) =>
        candidate.id === jobId
        && candidate.organizationId === agent.organizationId
        && candidate.engineWorkspace?.stationId === agent.id
        && !candidate.archivedAt);
      if (!job) return undefined;
      const discover = canDiscoverPullRequest(job);
      job.sessionCleanup = update.cleanup;
      if (update.providerReferences) {
        const references = new Map(
          job.providerReferences.map((reference) => [
            `${reference.adapterId}:${reference.kind}:${reference.externalId}`,
            reference,
          ]),
        );
        for (const reference of update.providerReferences) {
          if (reference.organizationId !== agent.organizationId) {
            throw new Error(
              "Cleanup provider references must belong to the agent organization.",
            );
          }
          const previous = references.get(`${reference.adapterId}:${reference.kind}:${reference.externalId}`);
          const discovered = !previous && discover && reference.adapterId === "github"
            && reference.kind === "pull-request" && /^\d+$/.test(reference.externalId)
            && reference.url === `https://github.com/${job.repositorySlug}/pull/${reference.externalId}`
            && ![...references.values()].some((value) => value.kind === "pull-request" || value.kind === "merge-request");
          if (!discovered && (!previous || previous.url !== reference.url)) {
            throw new Error("Cleanup may only refresh recorded provider references.");
          }
          references.set(
            `${reference.adapterId}:${reference.kind}:${reference.externalId}`,
            previous?.kind === "pull-request" && previous.status.toUpperCase() === "MERGED"
              ? { ...previous, ...(!previous.mergedAt && reference.status.toUpperCase() === "MERGED" && reference.mergedAt ? { mergedAt: reference.mergedAt } : {}) }
              : reference,
          );
        }
        job.providerReferences = [...references.values()];
      }
      const now = new Date().toISOString();
      job.followUps = mergeRunFollowUps(job, update.followUpSessions, now);
      const merged = completeMergedRun(job, now);
      const incident = data.incidents.find((candidate) => candidate.id === job.incidentId
        && candidate.organizationId === agent.organizationId);
      if (incident && merged) {
        incident.timeline.unshift({ id: randomUUID(), at: now, kind: "pull-request",
          label: "Complete", detail: job.message });
        incident.timeline = incident.timeline.slice(0, 60);
      }
      if (incident && attentionInvestigation(data.jobs.filter((candidate) =>
        candidate.incidentId === incident.id && candidate.organizationId === agent.organizationId))?.id === job.id) {
        reconcilePublicationOutcome(incident, job, now);
        if (incident.closure?.closedBy === "system:pr-merge") syncCombinedIncidents(data, job, now);
      }
      appendAudit(data, {
        organizationId: agent.organizationId,
        actor: agent.id,
        action: `investigation.session-cleanup.${update.cleanup.status}`,
        targetType: "job",
        targetId: jobId,
        reason: update.cleanup.failure,
        outcome: update.cleanup.status === "failed"
          ? "failed"
          : "succeeded",
      });
      return job;
    }, { combinedJobId: existing.id });
  }

}

function isOpenPullRequest(reference: ProviderObjectReference): boolean {
  return reference.kind === "pull-request" && !["MERGED", "CLOSED"].includes(reference.status.toUpperCase());
}

// Cleanup waits for every PR to merge, so a run whose PR closed without
// merging, and has none still open, can never progress.
function closedWithoutMerge(job: InvestigationJob): boolean {
  return job.providerReferences.some((reference) =>
    reference.kind === "pull-request" && reference.status.toUpperCase() === "CLOSED")
    && !job.providerReferences.some(isOpenPullRequest);
}

function hasChangeRequest(job: InvestigationJob): boolean {
  return job.providerReferences.some((reference) => reference.kind === "pull-request" || reference.kind === "merge-request");
}

function canDiscoverPullRequest(job: InvestigationJob): boolean {
  return job.engineWorkspace?.status === "retained"
    && ["failed", "blocked", "cancelled", "complete", "awaiting-operator-submission", "awaiting-publication-approval"].includes(job.state)
    && Boolean(job.repositorySlug)
    && !hasChangeRequest(job);
}
