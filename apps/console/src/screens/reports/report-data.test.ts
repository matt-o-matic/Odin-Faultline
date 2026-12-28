import { describe, expect, it } from "vitest";
import type { ReportRun, ReportsResponse } from "../../api-reports.js";
import { filterReports, groupedReports, landscapePoints, reportPeriodDates, routeIncludes, routeKey, summarizeReports } from "./report-data.js";

function fixture(): ReportsResponse {
  const run: ReportRun = { id: "run1", incidentId: "i1", incidentIds: ["i1", "i2"], createdAt: "2026-09-01T00:00:00Z", repository: "repo-old", deviceId: "d1", deviceLabel: "Laptop", sessions: [{ sessionId: "s1", modelId: "model1", effort: "high", estimatedUsd: 3 }], costUsd: 3, costComplete: true, followUps: 2, followUpsComplete: true, pullRequests: [{ key: "repo/1", url: "https://example.com/1", status: "MERGED", mergedAt: "2026-09-02T00:00:00Z" }], complexity: { score: 100, band: "low", additions: 30, deletions: 20, files: 2, capturedAt: "2026-09-01T12:00:00Z", basis: "retained-manifest" }, landscapeExclusion: null };
  return { generatedAt: "2026-09-03T00:00:00Z", dateBasis: "incident-first-seen", coverage: { incidentLimit: 2000, runLimit: 5000, truncated: false, notes: [] }, incidents: [{ id: "i1", title: "One", firstSeenAt: "2026-09-01T00:00:00Z", sourceId: "source1", sourceLabel: "Email", repository: "repo-new" }, { id: "i2", title: "Two", firstSeenAt: "2026-09-02T00:00:00Z", sourceId: "source2", sourceLabel: "Email", repository: "repo-old" }], runs: [run] };
}

describe("report cohorts", () => {
  it.each([
    ["Last Week", "2026-09-28T04:30:00Z", "2026-09-21", "2026-09-27"],
    ["Last Week", "2026-01-04T12:00:00Z", "2025-12-22", "2025-12-28"],
    ["Last Month", "2024-03-31T12:00:00Z", "2024-02-01", "2024-02-29"],
    ["Last Quarter", "2026-09-28T04:30:00Z", "2026-04-01", "2026-06-30"],
    ["Last Quarter", "2026-01-01T00:00:00Z", "2025-10-01", "2025-12-31"],
    ["Last Year", "2026-09-28T04:30:00Z", "2025-01-01", "2025-12-31"],
    ["MTD", "2026-09-28T04:30:00Z", "2026-09-01", "2026-09-28"],
    ["YTD", "2026-09-28T04:30:00Z", "2026-01-01", "2026-09-28"],
  ] as const)("resolves %s at %s using UTC calendar boundaries", (period, now, from, to) => {
    expect(reportPeriodDates(period, new Date(now))).toEqual({ from, to });
  });
  it("uses OR within a category, AND across categories, and treats no selected values as empty", () => {
    const data = fixture();
    expect(filterReports(data, { source: ["source1", "source2"], route: [routeKey("model1", "high"), routeKey("other", "low")] }).runs).toHaveLength(1);
    expect(filterReports(data, { source: ["source1"], device: ["other"] }).incidents).toHaveLength(0);
    expect(filterReports(data, { route: [] }).runs).toHaveLength(0);
    expect(filterReports(data, { repository: ["repo-old"] }).incidents).toHaveLength(2);
    expect(filterReports(data, { repository: ["repo-new"] }).runs).toHaveLength(0);
  });

  it("filters exact model and effort pairs and restricts spend to the selected pairs", () => {
    const data = fixture();
    data.runs[0]!.sessions.push({ sessionId: "s2", modelId: "model1", effort: "low", estimatedUsd: 2 }, { sessionId: "s3", modelId: "model2", effort: null, estimatedUsd: 5 });
    expect(filterReports(data, { route: [routeKey("model1", "medium")] }).runs).toHaveLength(0);
    expect(filterReports(data, { route: [routeKey("model2", null)] }).runs).toHaveLength(1);
    expect(summarizeReports(data.incidents, data.runs, routeIncludes([routeKey("model1", "high"), routeKey("model2", null)])).cost).toBe(8);
    const byModel = groupedReports(data.incidents, data.runs, "model", routeIncludes([routeKey("model1", "low")]));
    expect(byModel.map((row) => [row.key, row.cost])).toEqual([["model1", 2]]);
  });

  it("preserves source identity and allocates shared investigation cost only once", () => {
    const data = fixture();
    const rows = groupedReports(data.incidents, data.runs, "source");
    expect(rows).toHaveLength(2);
    expect(rows.map((row) => row.key)).toEqual(["source1", "source2"]);
    expect(rows.reduce((sum, row) => sum + row.cost, 0)).toBe(3);
    expect(rows.reduce((sum, row) => sum + row.incidents, 0)).toBe(2);
    expect(groupedReports(data.incidents, data.runs, "repository")[0]?.key).toBe("repo-old");
  });

  it("groups date cohorts in UTC even when the source timestamp contains an offset", () => {
    const data = fixture();
    data.incidents[0]!.firstSeenAt = "2026-09-29T01:00:00+02:00";
    expect(groupedReports(data.incidents, data.runs, "date").find((row) => row.cost === 3)?.key).toBe("2026-09-28");
  });

  it("does not turn missing cost or follow-ups into measured zero", () => {
    const data = fixture();
    data.runs[0]!.sessions = [];
    data.runs[0]!.costComplete = false;
    data.runs[0]!.costUsd = null;
    data.runs[0]!.followUps = null;
    data.runs[0]!.followUpsComplete = false;
    expect(summarizeReports(data.incidents, data.runs)).toMatchObject({ pricedSessions: 0, completeCostRuns: 0, knownFollowUps: 0 });
  });

  it("deduplicates merged PRs and rejects a merge timestamp on an open PR", () => {
    const data = fixture();
    const extra = structuredClone(data.runs[0]!); extra.id = "run2";
    expect(summarizeReports(data.incidents, [...data.runs, extra]).merged).toBe(1);
    data.runs[0]!.pullRequests[0]!.status = "OPEN";
    expect(summarizeReports(data.incidents, data.runs).merged).toBe(0);
  });

  it("counts recorded merges without timestamps and reports duration coverage separately", () => {
    const data = fixture();
    const historical = structuredClone(data.runs[0]!);
    historical.id = "historical";
    historical.pullRequests[0]!.key = "repo/2";
    historical.pullRequests[0]!.mergedAt = null;
    const closed = structuredClone(historical);
    closed.id = "closed";
    closed.pullRequests[0]!.key = "repo/3";
    closed.pullRequests[0]!.status = "CLOSED";
    expect(summarizeReports(data.incidents, [...data.runs, historical, closed])).toMatchObject({
      merged: 2, timedMerges: 1, mergeTime: 86_400_000,
    });
    const duplicate = structuredClone(data.runs[0]!);
    duplicate.pullRequests[0]!.mergedAt = null;
    expect(summarizeReports(data.incidents, [...data.runs, duplicate])).toMatchObject({ merged: 1, timedMerges: 1 });
    expect(summarizeReports(data.incidents, [historical])).toMatchObject({ merged: 1, timedMerges: 0, mergeTime: null });
  });
});

describe("model landscape", () => {
  it("averages the identical tasks on all axes and filters complexity before aggregation", () => {
    const data = fixture();
    const extra = structuredClone(data.runs[0]!); extra.id = "run2"; extra.pullRequests[0]!.key = "repo/2"; extra.costUsd = 9; extra.followUps = 6; extra.complexity!.score = 800; extra.complexity!.band = "high";
    const points = landscapePoints([...data.runs, extra], {}).points;
    expect(points).toHaveLength(1);
    expect(points[0]).toMatchObject({ complexity: 450, cost: 6, followUps: 4 });
    expect(landscapePoints([...data.runs, extra], { complexity: ["low"] }).points[0]).toMatchObject({ complexity: 100, cost: 3, followUps: 2 });
    expect(landscapePoints(data.runs, { route: [] }).points).toHaveLength(0);
  });

  it("excludes shared PR ownership and mixed model/effort tasks", () => {
    const data = fixture();
    const extra = structuredClone(data.runs[0]!); extra.id = "run2";
    expect(landscapePoints([...data.runs, extra], {}).points).toHaveLength(0);
    data.runs[0]!.sessions.push({ sessionId: "s2", modelId: "other", effort: "high", estimatedUsd: 1 });
    expect(landscapePoints(data.runs, {}).exclusions[0]?.reason).toBe("Mixed or unknown model / effort");
  });
});
