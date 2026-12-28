import { randomUUID } from "node:crypto";
import { incidentRepositorySlug, type Incident, type InvestigationJob } from "@faultline/contracts";
import { humanizeJobState, recordJobTimelineEvent, stateForJob, statusForJob } from "./job-state.js";
import { reconcilePublicationOutcome } from "./publication-outcome.js";
import { computePriority, type BrokerData } from "./store-data.js";

export const MAX_COMBINED_INCIDENTS = 9;

/** Every incident id a job touches: the owning primary plus any combined siblings. */
export function jobIncidentIds(
  job: Pick<InvestigationJob, "incidentId" | "combinedIncidentIds">,
): string[] {
  return [...new Set([job.incidentId, ...(job.combinedIncidentIds ?? [])])];
}

function isAuthoritative(job: InvestigationJob): boolean {
  return ![
    "blocked",
    "cancelled",
    "duplicate",
    "failed",
    "complete",
  ].includes(job.state);
}

/**
 * Jobs that govern an incident, newest first. A job governs an incident
 * when it owns it or when the incident was combined into it. Callers that
 * only want the incident's own runs must filter on `incidentId`.
 */
export function investigationsForIncident(
  jobs: InvestigationJob[],
  incidentId: string,
  organizationId: string,
  currentCombinedJobId?: string | null,
): InvestigationJob[] {
  return jobs
    .filter((job) =>
      job.organizationId === organizationId
      && (job.incidentId === incidentId
        || ((job.combinedIncidentIds ?? []).includes(incidentId)
          && (currentCombinedJobId === undefined || job.id === currentCombinedJobId))))
    .sort((left, right) => right.createdAt.localeCompare(left.createdAt));
}

export function combiningInvestigation(
  jobs: InvestigationJob[],
  incident: Pick<Incident, "id" | "organizationId" | "combinedInvestigation">,
): InvestigationJob | undefined {
  return investigationsForIncident(jobs, incident.id, incident.organizationId, incident.combinedInvestigation?.jobId ?? null)
    .find((job) => job.incidentId !== incident.id && isAuthoritative(job));
}

export interface CombinedEligibility {
  allowed: boolean;
  reason: string;
}

/**
 * Whether `candidate` may ride along in a run started from `primary`.
 * Repository mapping is not required: the run uses the primary's
 * repository, so an unmapped sibling is still combinable.
 */
export function combinedEligibility(
  candidate: Incident,
  primary: Incident,
  jobs: InvestigationJob[],
): CombinedEligibility {
  if (candidate.id === primary.id) {
    return { allowed: false, reason: "An incident cannot be combined with itself." };
  }
  if (candidate.organizationId !== primary.organizationId) {
    return { allowed: false, reason: "The incident belongs to another organization." };
  }
  const repository = incidentRepositorySlug(candidate);
  if (repository && repository !== incidentRepositorySlug(primary)) {
    return { allowed: false, reason: "This incident is mapped to a different repository." };
  }
  if (jobs.some((job) => job.organizationId === candidate.organizationId
    && job.incidentId === candidate.id && job.combinedIncidentIds?.length)) {
    return { allowed: false, reason: "This incident already owns a combined investigation. Use it as the primary." };
  }
  if (candidate.state === "closed") {
    return { allowed: false, reason: "This incident is closed." };
  }
  if (candidate.duplicateOfIncidentId) {
    return { allowed: false, reason: "This incident is collapsed under a primary incident as a duplicate." };
  }
  const governing = investigationsForIncident(
    jobs,
    candidate.id,
    candidate.organizationId,
    candidate.combinedInvestigation?.jobId ?? null,
  ).find(isAuthoritative);
  if (governing) {
    return {
      allowed: false,
      reason: governing.incidentId === candidate.id
        ? `Investigation ${governing.id} is already ${governing.state}.`
        : `Already combined into investigation ${governing.id}.`,
    };
  }
  return { allowed: true, reason: "This incident can be investigated together with the primary." };
}

/**
 * Fold sibling incidents into `job`. Throws with an operator-readable
 * reason when any id fails the eligibility check, so the launch
 * transaction aborts before a job is created.
 */
export function attachCombinedIncidents(
  data: BrokerData,
  job: InvestigationJob,
  primary: Incident,
  combinedIncidentIds: readonly string[],
  actor: string,
  now: string,
): Incident[] {
  const ids = [...new Set(combinedIncidentIds)];
  if (ids.length === 0) return [];
  if (new Set([...(job.combinedIncidentIds ?? []), ...ids]).size > MAX_COMBINED_INCIDENTS) {
    throw new Error(
      `At most ${MAX_COMBINED_INCIDENTS} incidents can be combined into one investigation.`,
    );
  }
  const attached: Incident[] = [];
  for (const id of ids) {
    const candidate = data.incidents.find((incident) =>
      incident.id === id
      && incident.organizationId === primary.organizationId);
    if (!candidate) {
      throw new Error(`Combined incident ${id} was not found.`);
    }
    const eligibility = combinedEligibility(candidate, primary, data.jobs);
    if (!eligibility.allowed) {
      throw new Error(`${candidate.title}: ${eligibility.reason}`);
    }
    attached.push(candidate);
  }
  job.combinedIncidentIds = [...new Set([
    ...(job.combinedIncidentIds ?? []),
    ...attached.map((incident) => incident.id),
  ])];
  for (const incident of attached) {
    incident.combinedInvestigation = {
      jobId: job.id,
      primaryIncidentId: primary.id,
      combinedAt: now,
      combinedBy: actor,
    };
    incident.state = "open";
    incident.status = "queued";
    incident.priority ??= computePriority(incident);
    incident.timeline.unshift({
      id: randomUUID(),
      at: now,
      kind: "job",
      label: "Combined into investigation",
      detail: `${job.id} · with ${primary.title}`,
    });
    incident.timeline = incident.timeline.slice(0, 60);
  }
  primary.timeline.unshift({
    id: randomUUID(),
    at: now,
    kind: "job",
    label: `Investigation covers ${job.combinedIncidentIds.length + 1} incidents`,
    detail: attached.map((incident) => incident.title).join(" · ").slice(0, 2_000),
  });
  primary.timeline = primary.timeline.slice(0, 60);
  return attached;
}

/**
 * Re-point combined incidents from a retired job to its replacement so a
 * restart in another repository or on another model keeps the bundle.
 */
export function transferCombinedIncidents(
  data: BrokerData,
  from: InvestigationJob,
  to: InvestigationJob,
  now: string,
): void {
  if (!from.combinedIncidentIds?.length) return;
  to.combinedIncidentIds = [];
  for (const id of from.combinedIncidentIds) {
    const incident = data.incidents.find((candidate) =>
      candidate.id === id
      && candidate.organizationId === from.organizationId);
    if (!incident || incident.combinedInvestigation?.jobId !== from.id) continue;
    to.combinedIncidentIds.push(id);
    incident.combinedInvestigation = {
      ...incident.combinedInvestigation,
      jobId: to.id,
      combinedAt: now,
    };
  }
}

/**
 * Mirror the job's lifecycle onto the incidents combined into it. Only
 * incidents still pointing at this job are touched, so a sibling that
 * later started its own run is left alone. Incidents absent from `data`
 * (a partial workset) are skipped and catch up on the next transition.
 */
export function syncCombinedIncidents(
  data: BrokerData,
  job: InvestigationJob,
  now: string,
  event?: { label: string; detail?: string },
): void {
  if (!job.combinedIncidentIds?.length) return;
  const primary = data.incidents.find((incident) => incident.id === job.incidentId
    && incident.organizationId === job.organizationId);
  for (const id of job.combinedIncidentIds) {
    const incident = data.incidents.find((candidate) =>
      candidate.id === id
      && candidate.organizationId === job.organizationId);
    if (!incident || incident.combinedInvestigation?.jobId !== job.id) continue;
    if (incident.state === "closed" || incident.closure || incident.duplicateOfIncidentId) continue;
    if (data.jobs.some((candidate) => candidate.organizationId === job.organizationId
      && candidate.incidentId === incident.id && candidate.id !== job.id
      && Date.parse(candidate.createdAt) >= Date.parse(job.createdAt))) continue;
    if (incident.timeline.some((entry) => Date.parse(entry.at) >= Date.parse(job.createdAt)
      && (entry.label === "Incident reopened"
        || (entry.label === "Incident classification updated" && entry.detail?.startsWith("closed/"))))) continue;
    incident.state = stateForJob(job.state);
    incident.status = statusForJob(job.state, incident.status);
    incident.githubIssueUrl = primary?.githubIssueUrl ?? incident.githubIssueUrl;
    incident.pullRequestUrl = primary?.pullRequestUrl ?? incident.pullRequestUrl;
    recordJobTimelineEvent(incident.timeline, {
      at: now,
      kind: "status",
      label: event?.label ?? humanizeJobState(job.state),
      detail: event?.detail ?? `Combined investigation ${job.id}`,
    });
    incident.timeline = incident.timeline.slice(0, 60);
    reconcilePublicationOutcome(incident, job, now);
  }
}
