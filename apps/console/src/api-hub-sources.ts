import type { ApiRequestInit } from "./api-activity.js";
import { request } from "./api.js";

export interface HubSourceSummary {
  id: string;
  label: string;
  adapterId: "email" | "azure-devops" | "odin";
  detail: string;
  status: "online" | "idle" | "offline" | "disabled" | "paused";
  configurationPath: string;
  lastActivityAt?: string;
}

export function fetchHubSourceSummaries(apiOptions: ApiRequestInit = {}): Promise<{
  sources: HubSourceSummary[];
}> {
  return request("/api/configuration/hub-sources", apiOptions);
}
