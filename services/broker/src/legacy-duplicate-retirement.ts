import { randomUUID } from "node:crypto";
import type { InvestigationJob } from "@faultline/contracts";
import { appendAudit, type BrokerData } from "./store-data.js";

export const DUPLICATE_CLASSIFICATION_CAPABILITY =
  "engine.classification.duplicate";

function activeDeveloperStations(data: BrokerData, organizationId: string) {
  return data.agents.filter((agent) =>
    agent.organizationId === organizationId
    && agent.type === "developer"
    && agent.status === "active");
}

export function capableActiveDeveloperStations(
  data: BrokerData,
  organizationId: string,
) {
  return activeDeveloperStations(data, organizationId).filter((agent) =>
    agent.capabilities.some((capability) =>
      capability.id === DUPLICATE_CLASSIFICATION_CAPABILITY));
}

/**
 * The plan §8 retirement condition: every active developer station
 * advertises duplicate classification. An empty fleet is not
 * converged — retirement never runs with nobody to do the work.
 */
export function developerFleetConverged(
  data: BrokerData,
  organizationId: string,
): boolean {
  const active = activeDeveloperStations(data, organizationId);
  return active.length > 0 && active.every((agent) =>
    agent.capabilities.some((capability) =>
      capability.id === DUPLICATE_CLASSIFICATION_CAPABILITY));
}

/**
 * Retires held legacy possible-duplicate reviews by requeuing them
 * through the claim-time gate, which re-adjudicates under the new
 * rules: an exact open match still retires as a duplicate, a resolved
 * match parks as a recurrence decision, and mere title similarity
 * proceeds to investigation. No bespoke migration logic — the same
 * machinery every run flows through.
 */
export function retireLegacyDuplicateHolds(
  data: BrokerData,
  organizationId: string,
  actor: string,
  now: string,
): InvestigationJob[] {
  const retired: InvestigationJob[] = [];
  for (const job of data.jobs) {
    if (
      job.organizationId !== organizationId
      || job.state !== "possible-duplicate"
      || job.archivedAt
    ) continue;
    job.state = "queued";
    job.claimedBy = undefined;
    job.leasedAt = undefined;
    job.leaseExpiresAt = undefined;
    job.updatedAt = now;
    job.message =
      "Semantic clustering is active; this legacy duplicate review was requeued for re-evaluation at the claim-time gate.";
    const incident = data.incidents.find((candidate) =>
      candidate.id === job.incidentId
      && candidate.organizationId === organizationId);
    if (incident) {
      incident.state = "open";
      incident.status = "queued";
      incident.timeline.unshift({
        id: randomUUID(),
        at: now,
        kind: "status",
        label: "Legacy duplicate review retired",
        detail: "Requeued for re-evaluation under semantic clustering.",
      });
      incident.timeline = incident.timeline.slice(0, 60);
    }
    retired.push(job);
  }
  if (retired.length) {
    appendAudit(data, {
      organizationId,
      actor,
      action: "investigation.legacy-duplicate.retire",
      targetType: "organization",
      targetId: organizationId,
      reason: `${retired.length} held review(s) requeued`,
      outcome: "succeeded",
    });
  }
  return retired;
}
