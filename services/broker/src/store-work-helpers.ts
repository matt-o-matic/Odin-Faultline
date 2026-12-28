import {
  incidentRepositorySlug,
  type Incident,
  type IncidentDetail,
  type InvestigationJob,
  type TriageTask,
  type TriageTaskResult,
} from "@faultline/contracts";
import {
  advanceRecurrence,
  computePriority,
  isEnvironmentEligible,
  strongerSeverity,
  strongestNanoClassification,
} from "./store-data.js";
import { incidentWithOdinReopenings } from "./odin-reopening.js";

export function incidentForInvestigation(incident: Incident, job: InvestigationJob): Incident {
  const projected = incidentWithOdinReopenings(incident);
  return job.repositorySlug && job.repositorySlug !== projected.error.repository?.slug
    ? { ...projected, error: { ...projected.error, repository: { slug: job.repositorySlug } } }
    : projected;
}

export function chargeJobExecution(job: InvestigationJob, observedAt: string): void {
  if (!job.executionAccountingAt) return;
  const elapsed = Date.parse(observedAt) - Date.parse(job.executionAccountingAt);
  if (Number.isFinite(elapsed) && elapsed > 0) {
    job.executionChargedMilliseconds =
      (job.executionChargedMilliseconds ?? 0) + elapsed;
  }
  job.executionAccountingAt = observedAt;
}

export function isAuthoritativeInvestigation(job: InvestigationJob): boolean {
  return ![
    "blocked",
    "cancelled",
    "duplicate",
    "failed",
    "complete",
  ].includes(job.state);
}

export function hasEngineSession(job: InvestigationJob): boolean {
  return Boolean(
    job.engineSessionId
    || job.codexThreadId
    || job.t3ThreadId
    || job.t3Sessions?.length,
  );
}

/**
 * Folds a collapsed duplicate's triage evidence into its cluster
 * primary so promotable evidence never disappears with the link: the
 * strongest fatality classification, the stronger severity, a missing
 * impact assessment, and the child's occurrence times in the primary's
 * recurrence window.
 */
export function foldClusterEvidence(
  primary: Incident,
  child: Incident,
  result: TriageTaskResult,
  now: string,
): void {
  primary.severity = strongerSeverity(primary.severity, child.severity);
  primary.triage = {
    state: primary.triage?.mini || result.mini
      ? "complete"
      : primary.triage?.state ?? "complete",
    nano: strongestNanoClassification(primary.triage?.nano, result.nano),
    mini: primary.triage?.mini ?? result.mini,
    lastAssessedAt: now,
  };
  const occurrences = child.recurrence?.recentOccurrences?.length
    ? child.recurrence.recentOccurrences
    : [child.lastSeenAt];
  const windowMinutes = primary.recurrence?.durationMinutes
    ?? child.recurrence?.durationMinutes
    ?? 24 * 60;
  for (const occurredAt of occurrences) {
    primary.recurrence = advanceRecurrence(
      primary.recurrence,
      occurredAt,
      windowMinutes,
    );
  }
  primary.priority = computePriority(primary);
}

export function manualStartFor(
  incident: Incident,
  investigation?: InvestigationJob,
): IncidentDetail["manualStart"] {
  if (incident.state === "closed") {
    return {
      allowed: false,
      code: "incident-closed",
      reason: "This incident is closed and cannot start developer work.",
    };
  }
  if (incident.duplicateOfIncidentId) {
    return {
      allowed: false,
      code: "linked-duplicate",
      reason: "This incident is collapsed under a primary incident; investigate from the primary, or separate it first.",
    };
  }
  if (
    investigation
    && investigation.incidentId !== incident.id
    && isAuthoritativeInvestigation(investigation)
  ) {
    return {
      allowed: false,
      code: "combined-investigation",
      reason: `This incident is combined into investigation ${investigation.id}, which is ${investigation.state} on incident ${investigation.incidentId}. Follow that run or wait for it to finish.`,
    };
  }
  if (investigation && isAuthoritativeInvestigation(investigation)) {
    return {
      allowed: false,
      code: "investigation-exists",
      reason: `Investigation ${investigation.id} is already ${investigation.state}.`,
    };
  }
  if (!incidentRepositorySlug(incident)) {
    return {
      allowed: false,
      code: "repository-unmapped",
      reason: "Associate this signal with a repository before starting developer work.",
    };
  }
  const emailManualEnvironment =
    incident.origin === "email"
    && incident.error.environment.trim().toLowerCase() === "email";
  if (!isEnvironmentEligible(incident.error.environment) && !emailManualEnvironment) {
    return {
      allowed: false,
      code: "environment-ineligible",
      reason: "Manual investigations currently accept production, staging, and eligible email incidents.",
    };
  }
  return {
    allowed: true,
    code: "eligible",
    reason: "This incident can be queued for an eligible developer station.",
  };
}

export function hasPendingMiniTask(
  tasks: TriageTask[],
  incidentId: string,
): boolean {
  return tasks.some((candidate) =>
    candidate.incidentId === incidentId
    && candidate.includeMini
    && (candidate.state === "queued" || candidate.state === "claimed"));
}

export function artifactDeletionPending(data: {
  artifactDeletionJobs: Array<{ artifactId: string; state: string }>;
}, artifactId: string): boolean {
  return data.artifactDeletionJobs.some((job) =>
    job.artifactId === artifactId && job.state !== "completed");
}
