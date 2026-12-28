import { totalRunCostUsd, type IncidentDetail } from "@faultline/contracts";
import { attentionInvestigation, incidentAttention } from "./incident-attention.js";
import { projectIncidentRepositoryDetail } from "./incident-repository-projection.js";
import { investigationsForIncident } from "./store-combined-incidents.js";
import type { StoreContext } from "./store-context.js";
import { projectIncidentActions } from "./store-incident-corrections.js";
import { manualStartFor } from "./store-work-helpers.js";

/**
 * The drawer's incident projection: the incident, the run that governs it
 * (its own or one it was combined into), cluster totals, allowed
 * corrections, and manual-start eligibility.
 */
export async function projectIncidentDetail(
  context: StoreContext,
  id: string,
  organizationId: string,
): Promise<IncidentDetail | undefined> {
  const data = await context.readConsoleDetail({
    organizationId,
    incidentId: id,
  });
  const incident = data.incidents.find((candidate) =>
    candidate.id === id && candidate.organizationId === organizationId);
  if (!incident) return undefined;
  const investigations = investigationsForIncident(
    data.jobs,
    incident.id,
    organizationId,
    incident.combinedInvestigation?.jobId ?? null,
  );
  const investigation = attentionInvestigation(investigations);
  const estimatedCostUsd = totalRunCostUsd(investigations.filter((job) => job.incidentId === incident.id));
  return {
    incident,
    ...(estimatedCostUsd !== undefined ? { estimatedCostUsd } : {}),
    attention: incidentAttention(incident, investigation),
    ...(investigation ? { investigation } : {}),
    ...(data.linkedDuplicateCount
      ? {
          aggregateOccurrences: incident.occurrences + data.linkedDuplicateOccurrences,
          linkedDuplicateCount: data.linkedDuplicateCount,
        }
      : {}),
    actions: projectIncidentActions(data, incident,
      data.linkedDuplicateCount > 0 || data.combinedIncidentCount > 0),
    manualStart: manualStartFor(incident, investigation),
    ...projectIncidentRepositoryDetail(
      data,
      organizationId,
      incident,
      investigation,
    ),
  };
}
