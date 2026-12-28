import type { IncidentAttention, IncidentState, IncidentStatus, JobState, RunMode } from "@faultline/contracts";
import type { IncidentSort, ListSortDirection, RunSort } from "./list-sort.js";

export interface IncidentListOptions {
  attention?: boolean;
  attentionReason?: IncidentAttention["reason"];
  operatorHoldOnly?: boolean;
  sourceId?: string;
  repositoryId?: string;
  organizationId?: string;
  page: number;
  pageSize: number;
  query?: string;
  states?: IncidentState[];
  statuses?: IncidentStatus[];
  sort: IncidentSort;
  /** Direction for a column sort; presets keep their own. */
  direction?: ListSortDirection;
  from?: string;
  to?: string;
}

export interface JobListOptions {
  modes?: RunMode[];
  incidentId?: string;
  developerId?: string;
  repositoryId?: string;
  ids?: string[];
  workspace?: "retained" | "cleanup-pending" | "removed" | "missing" | "unknown";
  organizationId?: string;
  page: number;
  pageSize: number;
  query?: string;
  states?: JobState[];
  archived?: "exclude" | "only" | "include";
  /** Also list runs no engine has started yet, such as queued runs. */
  includeUnstarted?: boolean;
  sort: RunSort;
  /** Direction for a column sort; presets keep their own. */
  direction?: ListSortDirection;
}
