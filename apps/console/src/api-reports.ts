import { request } from "./api.js";

export interface ReportIncident {
  id: string;
  title: string;
  firstSeenAt: string;
  sourceId: string;
  sourceLabel: string;
  repository: string;
}
export interface ReportRun {
  id: string;
  incidentId: string;
  incidentIds: string[];
  createdAt: string;
  repository: string;
  deviceId: string;
  deviceLabel: string;
  sessions: Array<{ sessionId: string; modelId: string; effort: string | null; estimatedUsd: number | null }>;
  costUsd: number | null;
  costComplete: boolean;
  followUps: number | null;
  followUpsComplete: boolean;
  pullRequests: Array<{ key: string; url: string; mergedAt: string | null; status: string }>;
  complexity: { score: number; band: string; additions: number; deletions: number; files: number; capturedAt: string; basis: "retained-manifest" } | null;
  landscapeExclusion: string | null;
}
export interface ReportsResponse {
  generatedAt: string;
  dateBasis: "incident-first-seen";
  coverage: { incidentLimit: number; runLimit: number; truncated: boolean; notes: string[] };
  incidents: ReportIncident[];
  runs: ReportRun[];
}

export function fetchReports(from: string, to: string, signal?: AbortSignal): Promise<ReportsResponse> {
  const params = new URLSearchParams();
  if (from) params.set("from", from);
  if (to) params.set("to", to);
  return request(`/api/reports?${params}`, { signal });
}
