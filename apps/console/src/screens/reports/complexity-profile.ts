import type { ReportRun, ReportsResponse } from "../../api-reports.js";
import { effortMarker } from "./landscape-format.js";
import { comparisonExclusion, filterReports, prOwners, routeKey, type ReportFilters } from "./report-data.js";

/** `tiers` are the complexity v1 bands; `fine` splits each of them at fixed boundaries into ten bands. */
export type BandScheme = "tiers" | "fine";
export interface ComplexityBand {
  key: string;
  /** The complexity v1 tier containing the band. */
  tier: "low" | "medium" | "high" | "xhigh";
  /** Inclusive lower bound of the integer score. */
  min: number;
  /** Exclusive upper bound; null is unbounded. */
  max: number | null;
}
export type ProfileStatistic = "median" | "mean";

export const tierOf = (score: number): ComplexityBand["tier"] => score < 150 ? "low" : score < 600 ? "medium" : score < 2_000 ? "high" : "xhigh";
const tierNames = { low: "Low", medium: "Medium", high: "High", xhigh: "XHigh" } as const;
const bandsFrom = (edges: number[], keyOf: (min: number) => string) => edges.map((min, index): ComplexityBand => ({ key: keyOf(min), tier: tierOf(min), min, max: edges[index + 1] ?? null }));

export const complexityBands: Record<BandScheme, ComplexityBand[]> = {
  tiers: bandsFrom([0, 150, 600, 2_000], tierOf),
  // Every v1 tier boundary is kept, so each fine band sits inside exactly one tier.
  fine: bandsFrom([0, 50, 100, 150, 300, 600, 1_000, 2_000, 4_000, 8_000], (min) => `from-${min}`),
};

const count = (value: number) => value.toLocaleString("en-US");
export const bandRange = (band: ComplexityBand) => band.max === null ? `${count(band.min)}+` : `${count(band.min)}–${count(band.max - 1)}`;
export const bandLabel = (band: ComplexityBand, scheme: BandScheme) => scheme === "tiers" ? `${tierNames[band.tier]} · ${bandRange(band)}` : bandRange(band);
export const tierName = (band: ComplexityBand) => tierNames[band.tier];
export const inBand = (band: ComplexityBand, score: number) => score >= band.min && (band.max === null || score < band.max);

/** Submitted prompts: the initial prompt plus every follow-up. Only call for runs with complete follow-ups. */
export const turnsOf = (run: ReportRun) => run.followUps! + 1;

export interface Distribution { mean: number; median: number; p25: number; p75: number; min: number; max: number }
/** Linear-interpolation quantile (the common "type 7" definition) of sorted values. */
function quantile(sorted: number[], q: number) {
  const position = (sorted.length - 1) * q, low = Math.floor(position), high = Math.ceil(position);
  return sorted[low]! + (sorted[high]! - sorted[low]!) * (position - low);
}
export function distribution(values: number[]): Distribution | null {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return { mean: values.reduce((sum, value) => sum + value, 0) / values.length, median: quantile(sorted, 0.5), p25: quantile(sorted, 0.25), p75: quantile(sorted, 0.75), min: sorted[0]!, max: sorted.at(-1)! };
}

/** Bands with fewer tasks are flagged, and outliers are only tested from this many tasks upward. */
export const smallSample = 5;

export interface ProfileBand {
  band: ComplexityBand;
  tasks: ReportRun[];
  score: Distribution | null;
  cost: Distribution | null;
  turns: Distribution | null;
  totalCost: number;
  zeroCost: number;
  /** Task id → measures outside the band's Tukey fences (1.5 × IQR). */
  outliers: Map<string, Array<"cost" | "turns">>;
}
export interface ComplexityProfile {
  bands: ProfileBand[];
  /** Runs in the cohort that used the selected model and effort in any session. */
  involved: number;
  eligible: number;
  exclusions: Array<{ reason: string; count: number }>;
  /** Runs using the route that have no usable change-size evidence, whatever their primary exclusion. */
  missingComplexity: number;
  /** Runs that used the selected model without a reported effort; they cannot be attributed to the selected effort. */
  unknownEffort: number;
}

function fences(values: Distribution) {
  const spread = (values.p75 - values.p25) * 1.5;
  return (value: number) => value < values.p25 - spread || value > values.p75 + spread;
}

export function complexityProfile(runs: ReportRun[], route: { model: string; effort: string }, scheme: BandScheme): ComplexityProfile {
  const owners = prOwners(runs);
  const bands = complexityBands[scheme].map((band) => ({ band, tasks: [] as ReportRun[] }));
  const excluded = new Map<string, number>();
  let involved = 0, unknownEffort = 0, missingComplexity = 0;
  for (const run of runs) {
    if (!run.sessions.some((session) => session.modelId === route.model && session.effort === route.effort)) {
      if (run.sessions.some((session) => session.modelId === route.model && session.effort === null)) unknownEffort++;
      continue;
    }
    involved++;
    if (!run.complexity) missingComplexity++;
    const reason = comparisonExclusion(run, owners);
    if (reason) { excluded.set(reason, (excluded.get(reason) ?? 0) + 1); continue; }
    bands.find(({ band }) => inBand(band, run.complexity!.score))?.tasks.push(run);
  }
  return {
    bands: bands.map(({ band, tasks }) => {
      const cost = distribution(tasks.map((task) => task.costUsd!)), turns = distribution(tasks.map(turnsOf));
      const outliers = new Map<string, Array<"cost" | "turns">>();
      if (tasks.length >= smallSample) {
        const costOutside = fences(cost!), turnsOutside = fences(turns!);
        for (const task of tasks) {
          const measures = [...(costOutside(task.costUsd!) ? ["cost" as const] : []), ...(turnsOutside(turnsOf(task)) ? ["turns" as const] : [])];
          if (measures.length) outliers.set(task.id, measures);
        }
      }
      return { band, tasks, score: distribution(tasks.map((task) => task.complexity!.score)), cost, turns,
        totalCost: tasks.reduce((sum, task) => sum + task.costUsd!, 0), zeroCost: tasks.filter((task) => task.costUsd === 0).length, outliers };
    }),
    involved,
    eligible: bands.reduce((sum, { tasks }) => sum + tasks.length, 0),
    exclusions: [...excluded].map(([reason, total]) => ({ reason, count: total })).sort((a, b) => b.count - a.count || a.reason.localeCompare(b.reason)),
    missingComplexity,
    unknownEffort,
  };
}

export interface RouteOption { key: string; model: string; effort: string; involved: number; eligible: number }
/** Every exact model and reported effort in the cohort, with how many runs used it and how many are comparable. */
export function profileRoutes(runs: ReportRun[]): RouteOption[] {
  const owners = prOwners(runs);
  const options = new Map<string, RouteOption>();
  for (const run of runs) {
    const eligible = comparisonExclusion(run, owners) === null;
    for (const session of new Map(run.sessions.filter((item) => item.effort !== null).map((item) => [routeKey(item.modelId, item.effort), item])).values()) {
      const key = routeKey(session.modelId, session.effort);
      const option = options.get(key) ?? { key, model: session.modelId, effort: session.effort!, involved: 0, eligible: 0 };
      option.involved++;
      // An eligible run has exactly one route, so it can only count here.
      if (eligible) option.eligible++;
      options.set(key, option);
    }
  }
  return [...options.values()].sort((a, b) => a.model.localeCompare(b.model) || effortMarker(a.effort).order - effortMarker(b.effort).order || a.effort.localeCompare(b.effort));
}

/** Keep a still-available choice, then a single route from the shared model/effort filter, then the largest comparable route. */
export function defaultRoute(options: RouteOption[], current: string | undefined, sharedFilter: string[] | undefined): string | undefined {
  if (current && options.some((option) => option.key === current)) return current;
  if (sharedFilter?.length === 1 && options.some((option) => option.key === sharedFilter[0])) return sharedFilter[0];
  return [...options].sort((a, b) => b.eligible - a.eligible || b.involved - a.involved)[0]?.key;
}

/** The profile picks one route itself and uses complexity as its axis, so the shared route and complexity filters do not apply. */
export const profileCohort = (data: ReportsResponse, filters: ReportFilters) => filterReports(data, { ...filters, route: undefined, complexity: undefined }).runs;
