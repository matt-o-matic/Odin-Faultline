/**
 * Column sorting for the paginated incident and run lists. Presets keep
 * their fixed direction; a column sort takes the requested direction.
 */
export type ListSortDirection = "asc" | "desc";

export const INCIDENT_SORTS = [
  "newest", "oldest", "occurrences", "priority", "attention",
  "title", "service", "agent", "status", "state", "lastSeen", "cost",
] as const;
export type IncidentSort = (typeof INCIDENT_SORTS)[number];

export const RUN_SORTS = [
  "newest", "oldest", "priority",
  "investigation", "repository", "state", "station", "activity", "cost",
] as const;
export type RunSort = (typeof RUN_SORTS)[number];

export function parseListSort<T extends string>(
  query: Record<string, string | undefined>,
  allowed: readonly T[],
): { sort: T; direction?: ListSortDirection } {
  const sort = allowed.includes(query.sort as T) ? query.sort as T : allowed[0]!;
  const direction = query.direction === "asc" || query.direction === "desc"
    ? query.direction
    : undefined;
  return { sort, ...(direction ? { direction } : {}) };
}

function sqlDirection(direction: ListSortDirection | undefined, fallback: ListSortDirection): string {
  return (direction ?? fallback) === "asc" ? "ASC" : "DESC";
}

/** The estimated API cost of every run of an incident. */
export const incidentCostSql = `(SELECT sum((cost_job.document#>>'{cost,estimatedUsd}')::numeric)
      FROM faultline_jobs cost_job
      WHERE cost_job.organization_id = incident.organization_id
        AND cost_job.document->>'incidentId' = incident.id)`;

// Columns whose first click sorts the largest or latest value first.
const DESCENDING_FIRST = new Set(["lastSeen", "activity", "cost"]);

/** The ORDER BY for an incident column, or undefined for a preset. */
export function incidentColumnOrderSql(
  sort: IncidentSort,
  direction: ListSortDirection | undefined,
): string | undefined {
  const expression = {
    title: "lower(COALESCE(incident.document->>'canonicalTitle', incident.document->>'title'))",
    service: "lower(incident.document#>>'{error,service}')",
    status: "incident.document->>'status'",
    state: "incident.document->>'state'",
    lastSeen: "incident.document->>'lastSeenAt'",
    agent: `lower((SELECT agent.document->>'displayName' FROM faultline_agents agent
      WHERE agent.organization_id = incident.organization_id
        AND agent.id = COALESCE(attention_job.document->>'claimedBy', attention_job.document#>>'{engineWorkspace,stationId}')))`,
    cost: incidentCostSql,
  }[sort as string];
  if (!expression) return undefined;
  const order = sqlDirection(direction, DESCENDING_FIRST.has(sort) ? "desc" : "asc");
  return `${expression} ${order} NULLS LAST, incident.id ASC`;
}

/** The ORDER BY for a run column, or undefined for a preset. */
export function runColumnOrderSql(
  sort: RunSort,
  direction: ListSortDirection | undefined,
): string | undefined {
  const expression = {
    investigation: "lower(COALESCE(incident.document->>'canonicalTitle', incident.document->>'title'))",
    repository: "lower(COALESCE(job.document->>'repositorySlug', incident.document#>>'{repositoryOverride,slug}', incident.document#>>'{error,repository,slug}'))",
    state: "job.document->>'state'",
    activity: "COALESCE(job.document->>'lastActivityAt', job.document->>'updatedAt')",
    station: `lower((SELECT agent.document->>'displayName' FROM faultline_agents agent
      WHERE agent.organization_id = job.organization_id
        AND agent.id = COALESCE(job.document#>>'{engineWorkspace,stationId}', job.document->>'claimedBy')))`,
    cost: "(job.document#>>'{cost,estimatedUsd}')::numeric",
  }[sort as string];
  if (!expression) return undefined;
  const order = sqlDirection(direction, DESCENDING_FIRST.has(sort) ? "desc" : "asc");
  return `${expression} ${order} NULLS LAST, job.id ASC`;
}

type SortValue = string | number | undefined;

/** The direction a column sorts in when the request names none. */
export function defaultColumnDirection(sort: string): ListSortDirection {
  return DESCENDING_FIRST.has(sort) ? "desc" : "asc";
}

/** Compares two rows' column values for the in-memory store; empty values sort last. */
export function compareColumn(
  left: SortValue,
  right: SortValue,
  direction: ListSortDirection,
): number {
  const leftEmpty = left === undefined || left === "";
  const rightEmpty = right === undefined || right === "";
  if (leftEmpty || rightEmpty) return leftEmpty === rightEmpty ? 0 : leftEmpty ? 1 : -1;
  const factor = direction === "asc" ? 1 : -1;
  return factor * (typeof left === "number" && typeof right === "number"
    ? left - right
    : String(left).toLowerCase().localeCompare(String(right).toLowerCase()));
}
