import { randomUUID } from "node:crypto";
import type {
  Incident,
  InvestigationJob,
  JobState,
} from "@faultline/contracts";
import { isOpenInvestigationForQuota } from "./job-state.js";
import {
  appendAudit,
  computePriority,
  type BrokerData,
} from "./store-data.js";
import { queuedInvestigationJob } from "./store-investigation-job.js";
import { assertTenantQuota } from "./tenant-limits.js";

export function promotionReason(incident: Incident): Incident["promotionReason"] {
  if (incident.triage?.nano?.classification === "fatal") return "fatal";
  if (incident.triage?.nano?.classification === "crash-like") return "crash-like";
  if (
    incident.recurrence?.qualifiedAt
    || (incident.recurrence?.occurrences ?? 1) >= 2
  ) return "recurrence";
  return undefined;
}

export function ensureJob(
  data: BrokerData,
  incident: Incident,
  reason: NonNullable<Incident["promotionReason"]>,
  maximumOpenInvestigations = Number.MAX_SAFE_INTEGER,
  replaceSettled = false,
): InvestigationJob {
  // A run owns its incident for as long as the incident is open. New
  // occurrences enrich that incident rather than starting parallel work,
  // whether the run is in flight, held, parked, or settled with a change
  // request or a no-change finding. Only a failed run that can no longer be
  // recovered (its workspace is gone) lets a recurrence start a new run.
  // An explicit manual launch may replace a settled job after shared work ends.
  const now = new Date().toISOString();
  const priority = computePriority(incident);
  const settledStates: JobState[] = ["failed", "complete", "blocked", "cancelled", "duplicate"];
  const releasesIncident = (job: InvestigationJob) => replaceSettled
    ? settledStates.includes(job.state)
    : job.state === "failed" && job.engineWorkspace?.status !== "retained";
  const active = data.jobs.find((job) =>
    job.incidentId === incident.id
    && !releasesIncident(job));
  // A settled owner stays as it finished; recurrences only enrich the incident.
  if (active && settledStates.includes(active.state)) return active;
  if (active) {
    const nextReason = strongerPromotionReason(active.promotionReason, reason);
    const changed = active.promotionReason !== nextReason
      || JSON.stringify(active.priority) !== JSON.stringify(priority);
    active.priority = priority;
    active.promotionReason = nextReason;
    incident.priority = priority;
    incident.promotionReason = nextReason;
    if (changed) {
      active.updatedAt = now;
      incident.timeline.unshift({
        id: randomUUID(),
        at: now,
        kind: "job",
        label: "Queued investigation reprioritized",
        detail: `${active.id} · ${nextReason}`,
      });
      incident.timeline = incident.timeline.slice(0, 60);
      appendAudit(data, {
        organizationId: incident.organizationId,
        actor: "system:triage",
        action: "investigation.promotion.update",
        targetType: "job",
        targetId: active.id,
        reason: nextReason,
        outcome: "succeeded",
      });
    }
    return active;
  }

  assertTenantQuota(
    "openInvestigations",
    data.jobs.filter((job) =>
      job.organizationId === incident.organizationId
      && isOpenInvestigationForQuota(job.state)).length,
    1,
    maximumOpenInvestigations,
  );
  const job = queuedInvestigationJob(incident, priority, reason, now);
  data.jobs.push(job);
  // The incident now owns its own run; a marker from an earlier combined
  // run must not keep mirroring that run's state onto it.
  incident.combinedInvestigation = undefined;
  incident.state = "open";
  incident.status = "queued";
  incident.priority = priority;
  incident.promotionReason = reason;
  incident.promotedAt = now;
  incident.timeline.unshift({
    id: randomUUID(),
    at: now,
    kind: "job",
    label: "Investigation queued",
    detail: `${job.id} · ${reason}`,
  });
  appendAudit(data, {
    organizationId: incident.organizationId,
    actor: "system:triage",
    action: "investigation.promote",
    targetType: "job",
    targetId: job.id,
    reason,
    outcome: "succeeded",
  });
  return job;
}

function strongerPromotionReason(
  current: InvestigationJob["promotionReason"],
  candidate: NonNullable<Incident["promotionReason"]>,
): NonNullable<Incident["promotionReason"]> {
  if (!current) return candidate;
  const rank = {
    recurrence: 0,
    "crash-like": 1,
    fatal: 2,
    manual: 3,
  } as const;
  return rank[candidate] > rank[current] ? candidate : current;
}
