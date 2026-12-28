import type { IncidentState, IncidentStatus } from "@faultline/contracts";

export const incidentStates: IncidentState[] = [
  "open", "active", "blocked", "closed",
];
export const incidentStatuses: IncidentStatus[] = [
  "new", "triaged", "acknowledged", "queued",
  "investigating", "known", "resolved", "failed",
];
