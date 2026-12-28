import type {
  InvestigationJob,
  InvestigationLaunchOptions,
  InvestigationLaunchRequest,
} from "@faultline/contracts";
import { request } from "./api.js";
import type { ApiRequestInit } from "./api-activity.js";

export function fetchInvestigationLaunchOptions(
  incidentId: string,
  jobId?: string,
  apiOptions: ApiRequestInit = {},
): Promise<InvestigationLaunchOptions> {
  const query = jobId
    ? `?jobId=${encodeURIComponent(jobId)}`
    : "";
  return request(
    `/api/incidents/${encodeURIComponent(incidentId)}/investigation-launch-options${query}`,
    apiOptions,
  );
}

export function queueInvestigation(
  incidentId: string,
  input: InvestigationLaunchRequest,
): Promise<InvestigationJob> {
  return request(`/api/incidents/${encodeURIComponent(incidentId)}/jobs`, {
    method: "POST",
    body: JSON.stringify(input),
  });
}

export function retryInvestigation(
  runId: string,
  input: InvestigationLaunchRequest,
): Promise<InvestigationJob> {
  return request(`/api/jobs/${encodeURIComponent(runId)}/retry`, {
    method: "POST",
    body: JSON.stringify(input),
  });
}
