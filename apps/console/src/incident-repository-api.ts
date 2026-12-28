import type { Incident } from "@faultline/contracts";
import { request } from "./api.js";

export function setIncidentRepositoryOverride(
  incidentId: string,
  repositorySlug: string | null,
): Promise<Incident> {
  return request(`/api/incidents/${encodeURIComponent(incidentId)}/repository`, {
    method: "PATCH",
    body: JSON.stringify({ repositorySlug }),
  });
}
