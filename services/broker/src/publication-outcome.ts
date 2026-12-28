import type { Incident, InvestigationJob } from "@faultline/contracts";
import { randomUUID } from "node:crypto";
import { ODIN_REOPENED_LABEL } from "./odin-reopening.js";

export function reconcileRecordedPublication(job: InvestigationJob, now: string): boolean {
  if (job.state !== "awaiting-publication-approval"
    || !job.verification?.passed
    || !job.providerAudits?.length
    || job.providerAudits.some((audit) => !audit.passed)
    || job.pendingEngineFollowUp || job.pendingOperatorSubmission
    || !job.providerReferences.some((reference) => reference.organizationId === job.organizationId
      && (reference.kind === "pull-request" || reference.kind === "merge-request"))) return false;
  job.state = "complete";
  job.message = "The verified change already has a recorded review request; no creation approval is needed.";
  job.updatedAt = now;
  job.claimedBy ??= job.engineWorkspace?.stationId;
  job.pendingVerificationResume = undefined;
  job.leaseExpiresAt = undefined;
  job.executionAccountingAt = undefined;
  job.failureCheckpoint = undefined;
  return true;
}

/**
 * A merged review request settles the run whatever state it was left
 * in: a failed, blocked, or operator-held run whose PR merged is done.
 * Returns true when the run was moved to complete by this call.
 */
export function completeMergedRun(job: InvestigationJob, now: string): boolean {
  if (job.state === "complete" || job.archivedAt) return false;
  const changes = job.providerReferences.filter((reference) =>
    reference.kind === "pull-request" || reference.kind === "merge-request");
  if (!changes.length || !changes.every((reference) => reference.status.toUpperCase() === "MERGED")) return false;
  job.state = "complete";
  job.message = `Merged: ${changes.map((reference) => reference.url).join(", ")}`.slice(0, 2_000);
  job.updatedAt = now;
  job.claimedBy ??= job.engineWorkspace?.stationId;
  job.pendingEngineFollowUp = undefined;
  job.pendingVerificationResume = undefined;
  job.pendingOperatorSubmission = undefined;
  job.leaseExpiresAt = undefined;
  job.executionAccountingAt = undefined;
  job.failureCheckpoint = undefined;
  return true;
}

export function reconcilePublicationOutcome(incident: Incident, job: InvestigationJob, now: string): void {
  const changes = job.providerReferences.filter((reference) =>
    reference.kind === "pull-request" || reference.kind === "merge-request");
  incident.pullRequestUrl ??= changes[0]?.url;
  incident.githubIssueUrl ??= job.providerReferences.find((reference) =>
    reference.adapterId === "github" && reference.kind === "issue")?.url;
  if (job.state !== "complete" || incident.duplicateOfIncidentId || incident.closure || !changes.length) return;
  if (incident.timeline.some((entry) => Date.parse(entry.at) >= Date.parse(job.createdAt)
    && (entry.label === "Incident reopened" || entry.label === ODIN_REOPENED_LABEL
      || (entry.label === "Incident classification updated" && entry.detail?.startsWith("closed/"))))) return;
  if (changes.every((reference) => reference.status.toUpperCase() === "MERGED")) {
    incident.state = "closed";
    incident.status = "resolved";
    incident.closure = {
      code: "already-addressed", closedAt: now, closedBy: "system:pr-merge",
      note: `Recorded change requests merged: ${changes.map((reference) => reference.url).join(", ")}`.slice(0, 2_000),
    };
    incident.timeline.unshift({ id: randomUUID(), at: now, kind: "pull-request",
      label: "PR merged. Incident closed", detail: incident.closure.note });
    incident.timeline = incident.timeline.slice(0, 60);
  } else {
    incident.state = "active";
    incident.status = "triaged";
  }
}
