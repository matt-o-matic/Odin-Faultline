import type { ReportIncident, ReportRun, ReportsResponse } from "../../api-reports.js";

export type FilterKey = "source" | "repository" | "device" | "route" | "complexity";
export type ReportFilters = Partial<Record<FilterKey, string[]>>;
export type ReportGroup = "date" | "source" | "repository" | "device" | "model";
export const reportPeriods = ["Last Week", "Last Month", "Last Quarter", "Last Year", "MTD", "YTD"] as const;
export function reportPeriodDates(period: typeof reportPeriods[number], now = new Date()) {
  const year = now.getUTCFullYear(), month = now.getUTCMonth(), day = now.getUTCDate();
  let from = new Date(Date.UTC(year, month, day));
  let to = new Date(from);
  switch (period) {
    case "Last Week": {
      const monday = day - (now.getUTCDay() + 6) % 7;
      from = new Date(Date.UTC(year, month, monday - 7));
      to = new Date(Date.UTC(year, month, monday - 1));
      break;
    }
    case "Last Month": from = new Date(Date.UTC(year, month - 1, 1)); to = new Date(Date.UTC(year, month, 0)); break;
    case "Last Quarter": {
      const quarter = Math.floor(month / 3) * 3;
      from = new Date(Date.UTC(year, quarter - 3, 1)); to = new Date(Date.UTC(year, quarter, 0)); break;
    }
    case "Last Year": from = new Date(Date.UTC(year - 1, 0, 1)); to = new Date(Date.UTC(year - 1, 11, 31)); break;
    case "MTD": from = new Date(Date.UTC(year, month, 1)); break;
    case "YTD": from = new Date(Date.UTC(year, 0, 1)); break;
  }
  return { from: from.toISOString().slice(0, 10), to: to.toISOString().slice(0, 10) };
}
export interface LandscapePoint {
  key: string;
  model: string;
  effort: string;
  complexity: number;
  cost: number;
  followUps: number;
  tasks: ReportRun[];
}

function includes(selected: string[] | undefined, value: string): boolean {
  return selected === undefined || selected.includes(value);
}

type Session = ReportRun["sessions"][number];
/** A model + effort filter value. Sessions without a reported effort use an empty effort. */
export const routeKey = (model: string, effort: string | null) => JSON.stringify([model, effort ?? ""]);
export const routeIncludes = (routes: string[] | undefined) => (session: Session) => includes(routes, routeKey(session.modelId, session.effort));

export function filterReports(data: ReportsResponse, filters: ReportFilters): { incidents: ReportIncident[]; runs: ReportRun[] } {
  let incidents = data.incidents.filter((incident) => includes(filters.source, incident.sourceId));
  const ids = new Set(incidents.map((incident) => incident.id));
  const runs = data.runs.filter((run) => [run.incidentId, ...run.incidentIds].some((id) => ids.has(id))
    && includes(filters.repository, run.repository)
    && includes(filters.device, run.deviceId)
    && (filters.route === undefined || run.sessions.some(routeIncludes(filters.route))));
  if (filters.device !== undefined || filters.route !== undefined || filters.repository !== undefined) {
    const runIncidentIds = new Set(runs.flatMap((run) => [run.incidentId, ...run.incidentIds]));
    incidents = incidents.filter((incident) => runIncidentIds.has(incident.id) || (filters.device === undefined && filters.route === undefined && includes(filters.repository, incident.repository) && !data.runs.some((run) => run.incidentId === incident.id || run.incidentIds.includes(incident.id))));
  }
  return { incidents, runs };
}

/** Spend counts only sessions accepted by `include`, so a model/effort filter restricts cost to those routes. */
export function summarizeReports(incidents: ReportIncident[], runs: ReportRun[], include: (session: Session) => boolean = () => true) {
  const requests = new Map<string, ReportRun["pullRequests"][number]>();
  for (const run of runs) for (const pr of run.pullRequests) {
    if (pr.status.toLowerCase() === "merged" && !requests.get(pr.key)?.mergedAt) requests.set(pr.key, pr);
  }
  const durations = [...requests.values()].flatMap((pr) => {
    if (!pr.mergedAt) return [];
    const starts = runs.filter((run) => run.pullRequests.some((candidate) => candidate.key === pr.key)).map((run) => Date.parse(run.createdAt));
    const elapsed = Date.parse(pr.mergedAt!) - Math.min(...starts);
    return elapsed >= 0 && Number.isFinite(elapsed) ? [elapsed] : [];
  });
  const priced = runs.flatMap((run) => run.sessions.filter((session) => include(session) && session.estimatedUsd !== null));
  return {
    incidents: incidents.length,
    runs: runs.length,
    cost: priced.reduce((total, session) => total + session.estimatedUsd!, 0),
    pricedSessions: priced.length,
    unpricedSessions: runs.flatMap((run) => run.sessions.filter((session) => include(session) && session.estimatedUsd === null)).length,
    merged: requests.size,
    timedMerges: durations.length,
    followUps: runs.reduce((total, run) => total + (run.followUps ?? 0), 0),
    knownFollowUps: runs.filter((run) => run.followUps !== null).length,
    completeCostRuns: runs.filter((run) => run.costComplete).length,
    completeFollowUps: runs.filter((run) => run.followUpsComplete).length,
    mergeTime: durations.length ? durations.reduce((sum, value) => sum + value, 0) / durations.length : null,
  };
}

/** How many runs in a cohort link each PR; a comparable task must own its PR alone. */
export function prOwners(runs: ReportRun[]) {
  const owners = new Map<string, number>();
  for (const run of runs) for (const pr of run.pullRequests) owners.set(pr.key, (owners.get(pr.key) ?? 0) + 1);
  return owners;
}

/** The single comparable-task rule shared by every model comparison; null means the run is eligible. */
export function comparisonExclusion(run: ReportRun, owners: Map<string, number>): string | null {
  const routes = new Set(run.sessions.map((session) => JSON.stringify([session.modelId, session.effort])));
  return run.landscapeExclusion
    ?? (!run.complexity ? "Missing change-size coverage" : null)
    ?? (routes.size !== 1 || !run.sessions[0]?.effort ? "Mixed or unknown model / effort" : null)
    ?? (!run.costComplete || run.costUsd === null ? "Incomplete cost coverage" : null)
    ?? (!run.followUpsComplete || run.followUps === null ? "Incomplete follow-up history" : null)
    ?? (run.pullRequests.length !== 1 || run.pullRequests[0]?.status.toLowerCase() !== "merged" ? "Requires one merged PR" : null)
    ?? (!run.pullRequests[0]?.mergedAt ? "Merged; merge timestamp unavailable" : null)
    ?? (owners.get(run.pullRequests[0]!.key) !== 1 ? "PR linked to multiple investigations" : null);
}

export function landscapePoints(runs: ReportRun[], filters: ReportFilters): { points: LandscapePoint[]; exclusions: Array<{ reason: string; count: number }> } {
  const grouped = new Map<string, LandscapePoint>();
  const excluded = new Map<string, number>();
  const owners = prOwners(runs);
  for (const run of runs) {
    if (run.complexity && !includes(filters.complexity, run.complexity.band)) continue;
    const routes = new Set(run.sessions.map((session) => JSON.stringify([session.modelId, session.effort])));
    const first = run.sessions[0];
    if (first?.effort && routes.size === 1 && !includes(filters.route, routeKey(first.modelId, first.effort))) continue;
    const reason = comparisonExclusion(run, owners);
    if (reason) { excluded.set(reason, (excluded.get(reason) ?? 0) + 1); continue; }
    const key = JSON.stringify([first!.modelId, first!.effort]);
    let point = grouped.get(key);
    if (!point) {
      point = { key, model: first!.modelId, effort: first!.effort!, complexity: 0, cost: 0, followUps: 0, tasks: [] };
      grouped.set(key, point);
    }
    point.tasks.push(run);
    point.complexity += run.complexity!.score;
    point.cost += run.costUsd!;
    point.followUps += run.followUps!;
  }
  return {
    points: [...grouped.values()].map((point) => ({ ...point, complexity: point.complexity / point.tasks.length, cost: point.cost / point.tasks.length, followUps: point.followUps / point.tasks.length })),
    exclusions: [...excluded].map(([reason, count]) => ({ reason, count })),
  };
}

export function groupedReports(incidents: ReportIncident[], runs: ReportRun[], group: ReportGroup, include: (session: Session) => boolean = () => true) {
  const groups = new Map<string, { label: string; incidents: Map<string, ReportIncident>; runs: Map<string, ReportRun> }>();
  const add = (key: string, label: string, incident?: ReportIncident, run?: ReportRun) => {
    let value = groups.get(key);
    if (!value) { value = { label, incidents: new Map(), runs: new Map() }; groups.set(key, value); }
    if (incident) value.incidents.set(incident.id, incident);
    if (run) value.runs.set(run.id, run);
  };
  const incidentById = new Map(incidents.map((incident) => [incident.id, incident]));
  for (const incident of incidents) {
    if (group === "date") add(new Date(incident.firstSeenAt).toISOString().slice(0, 10), new Date(incident.firstSeenAt).toISOString().slice(0, 10), incident);
    if (group === "source") add(incident.sourceId, `${incident.sourceLabel} · ${incident.sourceId}`, incident);
    if (group === "repository" && !runs.some((run) => run.incidentId === incident.id || run.incidentIds.includes(incident.id))) add(incident.repository, incident.repository || "Unknown repository", incident);
  }
  for (const run of runs) {
    const members = [...new Set([run.incidentId, ...run.incidentIds])].flatMap((id) => incidentById.get(id) ? [incidentById.get(id)!] : []);
    const owner = incidentById.get(run.incidentId) ?? members[0];
    if (!owner) continue;
    if (group === "date") add(new Date(owner.firstSeenAt).toISOString().slice(0, 10), new Date(owner.firstSeenAt).toISOString().slice(0, 10), undefined, run);
    if (group === "source") add(owner.sourceId, `${owner.sourceLabel} · ${owner.sourceId}`, undefined, run);
    if (group === "repository") for (const member of members) add(run.repository, run.repository || "Unknown repository", member, run);
    if (group === "device") for (const member of members) add(run.deviceId, `${run.deviceLabel || "Unknown device"}${run.deviceLabel !== run.deviceId ? ` · ${run.deviceId}` : ""}`, member, run);
    if (group === "model") for (const model of new Set(run.sessions.filter(include).map((session) => session.modelId))) for (const member of members) add(model, model, member, run);
  }
  return [...groups].map(([key, value]) => ({ key, label: value.label, ...summarizeReports([...value.incidents.values()], [...value.runs.values()], group === "model" ? (session) => session.modelId === key && include(session) : include) }));
}
