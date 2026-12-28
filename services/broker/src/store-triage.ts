import { randomUUID } from "node:crypto";
import {
  DEFAULT_ORGANIZATION_ID,
  type Incident,
  type InvestigationJob,
  type TriageTask,
  type TriageTaskUpdate,
} from "@faultline/contracts";
import { StoreContext } from "./store-context.js";
import {
  computePriority,
  isEnvironmentEligible,
  strongestNanoClassification,
  triageSummary,
  type BrokerData,
} from "./store-data.js";
import { ensureJob, promotionReason } from "./store-investigation-promotion.js";
import { applyDuplicateClassification } from "./store-duplicate-classification.js";
import {
  foldClusterEvidence,
  hasPendingMiniTask,
} from "./store-work-helpers.js";

/**
 * The triage-task lifecycle: claiming with capability gating, and the
 * completion transaction that applies assessments and duplicate
 * verdicts and promotes investigations.
 */
export class TriageStore {
  constructor(private readonly context: StoreContext) {}

  async recoverExpiredTriageTaskLeases(
    organizationId: string,
    now = new Date().toISOString(),
  ): Promise<TriageTask[]> {
    const refs = await this.context.listExpiredTriageTaskLeaseRefs(
      organizationId,
      now,
    );
    if (!refs.length) return [];
    const taskIds = refs.map((ref) => ref.taskId);
    return this.context.mutate(
      (data) => recoverExpiredTriageTaskLeasesInData(
        data,
        organizationId,
        now,
      ),
      {
        organizationId,
        collections: ["triageTasks"],
        locks: [{ collection: "triageTasks", ids: taskIds }],
      },
    );
  }

  async claimNextTriageTask(
    workerId: string,
    organizationId = DEFAULT_ORGANIZATION_ID,
    leaseSeconds = 300,
    capabilities: {
      nanoClass: boolean;
      miniClass: boolean;
      duplicateClass?: boolean;
    } = {
      nanoClass: true,
      miniClass: true,
      duplicateClass: true,
    },
    taskId?: string,
  ): Promise<TriageTask | undefined> {
    const claim = (data: BrokerData) => {
      const now = new Date().toISOString();
      recoverExpiredTriageTaskLeasesInData(data, organizationId, now);
      const task = data.triageTasks
        .filter((candidate) =>
          candidate.state === "queued"
          && (!organizationId || candidate.organizationId === organizationId)
          && (!taskId || candidate.id === taskId)
          && capabilities.nanoClass
          && (!candidate.includeMini || capabilities.miniClass)
          // A task carrying duplicate candidates must not be claimed by
          // a station that cannot classify them: an older strict-schema
          // station would fail the task instead of failing open.
          && (!candidate.duplicateCandidates?.length
            || capabilities.duplicateClass === true))
        .sort((left, right) => left.createdAt.localeCompare(right.createdAt))[0];
      if (!task) return undefined;
      task.state = "claimed";
      task.claimedBy = workerId;
      task.leasedAt = now;
      task.leaseExpiresAt = new Date(Date.now() + leaseSeconds * 1_000).toISOString();
      task.attempts += 1;
      task.updatedAt = now;
      return task;
    };
    if (!taskId) {
      const selected = claim(structuredClone(
        await this.context.readDeveloperDispatchData(organizationId),
      ));
      if (!selected) return undefined;
      return this.claimNextTriageTask(
        workerId,
        organizationId,
        leaseSeconds,
        capabilities,
        selected.id,
      );
    }
    return this.context.mutate(claim, {
      organizationId,
      collections: ["triageTasks"],
      locks: [{ collection: "triageTasks", ids: [taskId] }],
    });
  }

  async getTriageTask(taskId: string): Promise<TriageTask | undefined> {
    return this.context.findTriageTaskById(taskId);
  }

  async updateTriageTask(taskId: string, update: TriageTaskUpdate): Promise<{
    task: TriageTask;
    incident?: Incident;
    job?: InvestigationJob;
  } | undefined> {
    const existingTask = await this.getTriageTask(taskId);
    if (!existingTask) return undefined;
    const outcome = await this.context.mutate((data) => {
      const task = data.triageTasks.find((candidate) => candidate.id === taskId);
      if (!task) return undefined;
      if (
        task.state !== "claimed"
        || task.attempts !== update.claimAttempt
      ) return undefined;
      if (
        update.state === "complete"
        && task.includeMini
        && !update.result.mini
      ) {
        throw new Error(
          "A first-occurrence triage task cannot complete without its mini assessment.",
        );
      }
      const incident = data.incidents.find((candidate) => candidate.id === task.incidentId);
      const now = new Date().toISOString();

      if (update.state === "failed") {
        task.failureReason = update.reason;
        task.result = undefined;
        task.completedAt = undefined;
        task.updatedAt = now;
        task.state = update.retryable && task.attempts < 3 ? "queued" : "failed";
        task.claimedBy = undefined;
        task.leasedAt = undefined;
        task.leaseExpiresAt = undefined;
        if (incident) {
          const retrying = task.state === "queued";
          const prior = incident.triage;
          incident.triage = {
            state: prior?.mini
              ? "complete"
              : retrying || hasPendingMiniTask(data.triageTasks, incident.id)
                ? "pending"
                : "failed",
            nano: prior?.nano,
            mini: prior?.mini,
            lastAssessedAt: now,
            failureReason: prior?.mini || retrying ? undefined : update.reason,
          };
          incident.priority = computePriority(incident);
          const reason = promotionReason(incident);
          const promotionBlocked = reason === "recurrence"
            && hasPendingMiniTask(data.triageTasks, incident.id);
          const job = task.state === "failed"
            && reason
            && !promotionBlocked
            && incident.state !== "closed"
            && !incident.duplicateOfIncidentId
            && !incident.combinedInvestigation
            && isEnvironmentEligible(incident.error.environment)
            && incident.error.repository
            ? ensureJob(
                data,
                incident,
                reason,
                this.context.tenantLimits.openInvestigations,
              )
            : undefined;
          return { task, incident, job };
        }
        return { task };
      }

      task.state = "complete";
      task.failureReason = undefined;
      task.result = update.result;
      task.completedAt = now;
      task.claimedBy = undefined;
      task.leasedAt = undefined;
      task.leaseExpiresAt = undefined;
      task.updatedAt = now;
      if (!incident) return { task };

      const mini = update.result.mini ?? incident.triage?.mini;
      const miniPending = hasPendingMiniTask(data.triageTasks, incident.id);
      const miniFailed = data.triageTasks.some((candidate) =>
        candidate.incidentId === incident.id
        && candidate.includeMini
        && candidate.state === "failed");
      incident.triage = {
        state: mini
          ? "complete"
          : miniPending
            ? "pending"
            : miniFailed
              ? "failed"
              : "pending",
        nano: strongestNanoClassification(
          incident.triage?.nano,
          update.result.nano,
        ),
        mini,
        lastAssessedAt: now,
        failureReason: miniFailed && !mini
          ? incident.triage?.failureReason
            ?? "First-occurrence mini triage did not complete."
          : undefined,
      };
      if (update.result.mini) incident.severity = update.result.mini.severity;
      incident.priority = computePriority(incident);
      incident.status = incident.status === "new" ? "triaged" : incident.status;
      incident.timeline.unshift({
        id: randomUUID(),
        at: now,
        kind: "status",
        label: task.includeMini ? "Lightweight triage complete" : "Occurrence classified",
        detail: triageSummary(update.result),
      });
      incident.timeline = incident.timeline.slice(0, 60);

      // A verdict is only authorized by the task snapshot that offered
      // candidates; a result attached to a candidate-less task (older
      // station, switch flipped mid-flight) is ignored entirely.
      const clustering = update.result.duplicateClassification
        && task.duplicateCandidates?.length
        ? applyDuplicateClassification(
            data,
            task,
            incident,
            update.result.duplicateClassification,
            now,
          )
        : undefined;
      // A collapsed child's promotable evidence must not disappear with
      // the link: fold it into the primary and promote the primary in
      // this same transaction if the cluster now warrants a run.
      const linkedPrimary = clustering?.linkedPrimaryId
        ? data.incidents.find((candidate) =>
            candidate.id === clustering.linkedPrimaryId)
        : undefined;
      if (linkedPrimary) {
        foldClusterEvidence(linkedPrimary, incident, update.result, now);
      }
      const primaryReason = linkedPrimary
        ? promotionReason(linkedPrimary)
        : undefined;
      const primaryJob = linkedPrimary
        && linkedPrimary.state !== "closed"
        && !linkedPrimary.duplicateOfIncidentId
        && !linkedPrimary.combinedInvestigation
        && primaryReason
        && !(primaryReason === "recurrence"
          && hasPendingMiniTask(data.triageTasks, linkedPrimary.id))
        && isEnvironmentEligible(linkedPrimary.error.environment)
        && linkedPrimary.error.repository
        ? ensureJob(
            data,
            linkedPrimary,
            primaryReason,
            this.context.tenantLimits.openInvestigations,
          )
        : undefined;

      const reason = promotionReason(incident);
      const promotionBlocked = reason === "recurrence" && miniPending;
      const job = reason
        && !clustering?.suppressPromotion
        && !promotionBlocked
        && incident.state !== "closed"
        && !incident.duplicateOfIncidentId
        && !incident.combinedInvestigation
        && isEnvironmentEligible(incident.error.environment)
        && incident.error.repository
        ? ensureJob(
            data,
            incident,
            reason,
            this.context.tenantLimits.openInvestigations,
          )
        : undefined;
      return { task, incident, job: job ?? primaryJob };
    }, {
      organizationId: existingTask.organizationId,
      collections: ["triageTasks", "incidents", "jobs", "audits"],
      appendOnlyCollections: ["audits"],
      locks: [
        { collection: "triageTasks", ids: [taskId] },
        { collection: "incidents" },
        { collection: "jobs" },
      ],
    });
    if (outcome) {
      this.context.notifyDeveloperWorkAvailable(
        outcome.task.organizationId,
      );
    }
    return outcome;
  }
}

function recoverExpiredTriageTaskLeasesInData(
  data: BrokerData,
  organizationId: string,
  now: string,
): TriageTask[] {
  const recovered: TriageTask[] = [];
  for (const task of data.triageTasks) {
    if (
      task.organizationId !== organizationId
      || task.state !== "claimed"
      || !task.leaseExpiresAt
      || task.leaseExpiresAt > now
    ) continue;
    task.state = task.attempts >= 5 ? "failed" : "queued";
    task.failureReason = task.state === "failed"
      ? "Triage lease expired repeatedly without a result."
      : "The prior triage lease expired and was returned to the queue.";
    task.claimedBy = undefined;
    task.leasedAt = undefined;
    task.leaseExpiresAt = undefined;
    task.updatedAt = now;
    recovered.push(task);
  }
  return recovered;
}
