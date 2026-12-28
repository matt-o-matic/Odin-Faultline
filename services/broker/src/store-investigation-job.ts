import { randomUUID } from "node:crypto";
import {
  incidentRepositorySlug,
  type Incident,
  type InvestigationJob,
} from "@faultline/contracts";

export function queuedInvestigationJob(
  incident: Incident,
  priority: InvestigationJob["priority"],
  reason: InvestigationJob["promotionReason"],
  now: string,
): InvestigationJob {
  return {
    id: `job_${randomUUID()}`,
    organizationId: incident.organizationId,
    correlationId: incident.correlationId,
    traceId: incident.traceId,
    incidentId: incident.id,
    repositorySlug: incidentRepositorySlug(incident),
    state: "queued",
    autoBabysitPr: true,
    attempts: 0,
    createdAt: now,
    updatedAt: now,
    priority,
    promotionReason: reason,
    engineRoutes: [],
    providerReferences: incident.azureDevOps
      ? [{
          organizationId: incident.organizationId,
          adapterId: "azure-devops",
          kind: "work-item",
          externalId: String(incident.azureDevOps.workItemId),
          url: incident.azureDevOps.workItemUrl,
          status: incident.azureDevOps.remoteState,
          title: incident.title,
        }]
      : [],
    duplicateCandidates: [],
  };
}
