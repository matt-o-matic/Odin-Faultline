import { describe, expect, it } from "vitest";
import type { ReportRun, ReportsResponse } from "../../api-reports.js";
import { bandLabel, bandRange, complexityBands, complexityProfile, defaultRoute, distribution, inBand, profileCohort, profileRoutes, tierOf, turnsOf } from "./complexity-profile.js";
import { landscapePoints, routeKey } from "./report-data.js";

let sequence = 0;
function task(score: number, overrides: Partial<ReportRun> = {}, model = "opus", effort: string | null = "high"): ReportRun {
  const id = `run${++sequence}`;
  return { id, incidentId: "i1", incidentIds: ["i1"], createdAt: "2026-09-01T00:00:00Z", repository: "repo", deviceId: "d1", deviceLabel: "Laptop",
    sessions: [{ sessionId: `s${sequence}`, modelId: model, effort, estimatedUsd: 2 }], costUsd: 2, costComplete: true, followUps: 1, followUpsComplete: true,
    pullRequests: [{ key: `repo/${id}`, url: `https://example.com/${id}`, status: "MERGED", mergedAt: "2026-09-02T00:00:00Z" }],
    complexity: { score, band: tierOf(score), additions: score, deletions: 0, files: 1, capturedAt: "2026-09-01T12:00:00Z", basis: "retained-manifest" },
    landscapeExclusion: null, ...overrides };
}
const opusHigh = { model: "opus", effort: "high" };
const band = (score: number, scheme: "tiers" | "fine") => complexityBands[scheme].find((item) => inBand(item, score))!;

describe("complexity bands", () => {
  it("uses the v1 tier boundaries with an inclusive lower and exclusive upper bound", () => {
    expect([0, 149, 150, 599, 600, 1_999, 2_000, 1_000_000].map((score) => band(score, "tiers").key))
      .toEqual(["low", "low", "medium", "medium", "high", "high", "xhigh", "xhigh"]);
    expect(complexityBands.tiers.map(bandRange)).toEqual(["0–149", "150–599", "600–1,999", "2,000+"]);
    expect(bandLabel(complexityBands.tiers[1]!, "tiers")).toBe("Medium · 150–599");
  });

  it("splits each tier into ten fixed, contiguous bands without crossing a tier boundary", () => {
    const fine = complexityBands.fine;
    expect(fine).toHaveLength(10);
    expect(fine.map(bandRange)).toEqual(["0–49", "50–99", "100–149", "150–299", "300–599", "600–999", "1,000–1,999", "2,000–3,999", "4,000–7,999", "8,000+"]);
    fine.forEach((item, index) => {
      if (index) expect(item.min).toBe(fine[index - 1]!.max);
      expect(tierOf(item.min)).toBe(item.tier);
      if (item.max !== null) expect(tierOf(item.max - 1)).toBe(item.tier);
    });
    expect([49, 50, 299, 300, 7_999, 8_000].map((score) => bandRange(band(score, "fine")))).toEqual(["0–49", "50–99", "150–299", "300–599", "4,000–7,999", "8,000+"]);
  });
});

describe("band statistics", () => {
  it("computes interpolated quartiles and returns nothing for an empty band", () => {
    expect(distribution([4, 1, 3, 2])).toEqual({ mean: 2.5, median: 2.5, p25: 1.75, p75: 3.25, min: 1, max: 4 });
    expect(distribution([7])).toMatchObject({ median: 7, p25: 7, p75: 7 });
    expect(distribution([])).toBeNull();
  });

  it("counts turns as the initial prompt plus follow-ups", () => {
    expect(turnsOf(task(100, { followUps: 0 }))).toBe(1);
    expect(turnsOf(task(100, { followUps: 3 }))).toBe(4);
  });
});

describe("complexity profile", () => {
  it("keeps model and effort fixed and bands only comparable tasks", () => {
    const runs = [task(40), task(140, { costUsd: 4, followUps: 3 }), task(700), task(700, {}, "opus", "low"), task(700, {}, "sol", "high")];
    const profile = complexityProfile(runs, opusHigh, "tiers");
    expect(profile).toMatchObject({ involved: 3, eligible: 3, exclusions: [], unknownEffort: 0, missingComplexity: 0 });
    expect(profile.bands.map((item) => item.tasks.length)).toEqual([2, 0, 1, 0]);
    expect(profile.bands[0]).toMatchObject({ cost: { median: 3, mean: 3 }, turns: { median: 3, mean: 3, min: 2, max: 4 }, score: { median: 90 }, totalCost: 6 });
    expect(profile.bands[1]).toMatchObject({ score: null, cost: null, turns: null, totalCost: 0 });
    expect(complexityProfile(runs, opusHigh, "fine").bands.map((item) => item.tasks.length)).toEqual([1, 0, 1, 0, 0, 1, 0, 0, 0, 0]);
  });

  it("matches the model landscape cohort for the same route", () => {
    const runs = [task(40), task(900), task(900, { followUpsComplete: false }), task(3_000, { complexity: null }), task(90, {}, "opus", "low")];
    const landscape = landscapePoints(runs, {}).points.find((point) => point.model === "opus" && point.effort === "high")!;
    expect(complexityProfile(runs, opusHigh, "fine").eligible).toBe(landscape.tasks.length);
  });

  it("reports unknown effort, mixed routes, missing evidence and unmerged runs instead of plotting them", () => {
    const mixed = task(100); mixed.sessions.push({ sessionId: "x", modelId: "opus", effort: "low", estimatedUsd: 1 });
    const runs = [
      task(100),
      task(100, {}, "opus", null),
      mixed,
      task(100, { complexity: null }),
      task(100, { costComplete: false, costUsd: null }),
      task(100, { pullRequests: [], landscapeExclusion: "No linked PR" }),
      task(100, { complexity: null, landscapeExclusion: "PR closed without merge" }),
    ];
    const profile = complexityProfile(runs, opusHigh, "tiers");
    expect(profile).toMatchObject({ involved: 6, eligible: 1, unknownEffort: 1, missingComplexity: 2 });
    expect(Object.fromEntries(profile.exclusions.map((item) => [item.reason, item.count]))).toEqual({
      "Mixed or unknown model / effort": 1, "Missing change-size coverage": 1, "Incomplete cost coverage": 1, "No linked PR": 1, "PR closed without merge": 1,
    });
  });

  it("keeps zero cost as measured and flags outliers only in bands large enough to test", () => {
    const runs = [task(100, { costUsd: 0 }), ...[1, 1.1, 1.2, 1.3].map((costUsd) => task(110, { costUsd })), task(120, { costUsd: 50, followUps: 0 })];
    const [low] = complexityProfile(runs, opusHigh, "tiers").bands;
    expect(low).toMatchObject({ zeroCost: 1, cost: { min: 0, max: 50 } });
    expect([...low!.outliers]).toEqual([[runs[0]!.id, ["cost"]], [runs[5]!.id, ["cost", "turns"]]]);
    expect(complexityProfile(runs.slice(1, 5), opusHigh, "tiers").bands[0]!.outliers.size).toBe(0);
  });

  it("treats a PR shared by two runs in the cohort as not comparable", () => {
    const first = task(100), second = task(100);
    second.pullRequests = structuredClone(first.pullRequests);
    expect(complexityProfile([first, second], opusHigh, "tiers").exclusions).toEqual([{ reason: "PR linked to multiple investigations", count: 2 }]);
  });
});

describe("profile route selection", () => {
  it("lists exact reported routes with comparable and total counts", () => {
    const mixed = task(100); mixed.sessions.push({ sessionId: "x", modelId: "opus", effort: "xhigh", estimatedUsd: 1 });
    const options = profileRoutes([task(100), task(200), mixed, task(100, {}, "opus", null), task(100, { complexity: null }, "opus", "low")]);
    expect(options.map(({ model, effort, involved, eligible }) => [model, effort, involved, eligible])).toEqual([["opus", "low", 1, 0], ["opus", "high", 3, 2], ["opus", "xhigh", 1, 0]]);
  });

  it("keeps the current choice, then a single shared filter route, then the largest comparable route", () => {
    const options = profileRoutes([task(100), task(100), task(100, {}, "sol", "low")]);
    expect(defaultRoute(options, routeKey("sol", "low"), undefined)).toBe(routeKey("sol", "low"));
    expect(defaultRoute(options, routeKey("gone", "low"), [routeKey("sol", "low")])).toBe(routeKey("sol", "low"));
    expect(defaultRoute(options, undefined, [routeKey("sol", "low"), routeKey("opus", "high")])).toBe(routeKey("opus", "high"));
    expect(defaultRoute([], undefined, undefined)).toBeUndefined();
  });

  it("applies the shared source, repository and device filters but not the route or complexity filters", () => {
    const runs = [task(100, { repository: "a", deviceId: "d1" }), task(100, { repository: "b", deviceId: "d2" })];
    const data: ReportsResponse = { generatedAt: "2026-09-03T00:00:00Z", dateBasis: "incident-first-seen", coverage: { incidentLimit: 2000, runLimit: 5000, truncated: false, notes: [] },
      incidents: [{ id: "i1", title: "One", firstSeenAt: "2026-09-01T00:00:00Z", sourceId: "source1", sourceLabel: "Email", repository: "a" }], runs };
    expect(profileCohort(data, { repository: ["a"] }).map((run) => run.id)).toEqual([runs[0]!.id]);
    expect(profileCohort(data, { device: ["d2"] }).map((run) => run.id)).toEqual([runs[1]!.id]);
    expect(profileCohort(data, { source: ["other"] })).toEqual([]);
    expect(profileCohort(data, { route: [], complexity: [] })).toHaveLength(2);
  });
});
