import { describe, expect, it } from "vitest";
import type { ReportRun } from "../../api-reports.js";
import { effortMarker, formatTick, modelColor, niceTicks, pointSummary } from "./landscape-format.js";
import type { LandscapePoint } from "./report-data.js";

describe("landscape scales", () => {
  it("rounds axis maxima up to readable steps that start at zero", () => {
    expect(niceTicks(3.47)).toEqual([0, 1, 2, 3, 4]);
    expect(niceTicks(1_234)).toEqual([0, 500, 1_000, 1_500]);
    expect(niceTicks(5.2, 3)).toEqual([0, 2, 4, 6]);
    expect(niceTicks(0)).toEqual([0, 0.25, 0.5, 0.75, 1]);
  });

  it("formats cost and count ticks compactly", () => {
    expect(formatTick(2.5, "cost")).toBe("$2.50");
    expect(formatTick(3, "cost")).toBe("$3");
    expect(formatTick(1_500, "complexity")).toBe("1.5k");
    expect(formatTick(0.5, "followUps")).toBe("0.5");
  });
});

describe("landscape identity", () => {
  it("keeps a model's color when other models are filtered out and folds past eight slots", () => {
    const models = ["a", "b", "c", "d", "e", "f", "g", "h", "i"];
    expect(modelColor("c", models, "dark")).toBe(modelColor("c", models, "dark"));
    expect(modelColor("c", models, "dark")).not.toBe(modelColor("b", models, "dark"));
    expect(modelColor("i", models, "dark")).toBe(modelColor("unknown", models, "dark"));
  });

  it("maps each effort to a distinct marker with a fallback for unrecognized efforts", () => {
    const shapes = ["low", "medium", "high", "xhigh", "max"].map((effort) => effortMarker(effort).shape);
    expect(new Set(shapes).size).toBe(5);
  });
});

describe("pointSummary", () => {
  const task = (id: string, score: number, followUps: number, repository: string, createdAt: string) => ({
    id, incidentId: `incident-${id}`, incidentIds: [], createdAt, repository, deviceId: "d", deviceLabel: "D", sessions: [],
    costUsd: 1, costComplete: true, followUps, followUpsComplete: true, pullRequests: [], landscapeExclusion: null,
    complexity: { score, band: score < 150 ? "low" : "medium", additions: score, deletions: 0, files: 0, capturedAt: createdAt, basis: "retained-manifest" as const },
  }) satisfies ReportRun;

  it("summarizes the exact tasks behind a point, newest first", () => {
    const tasks = [task("1", 100, 0, "org/b", "2026-09-01"), task("2", 400, 3, "org/a", "2026-09-03"), task("3", 200, 1, "org/c", "2026-09-02"), task("4", 120, 2, "org/a", "2026-08-30")];
    const point: LandscapePoint = { key: "k", model: "claude-opus-5-5", effort: "xhigh", complexity: 205, cost: 1.5, followUps: 1.5, tasks };
    const summary = pointSummary(point, (run) => `Title ${run.id}`);
    expect(summary.title).toBe("claude-opus-5-5 · XHigh effort");
    expect(summary.smallSample).toBe(true);
    expect(summary.complexity).toContain("100–400");
    expect(summary.bands).toBe("2 Low · 2 Medium");
    expect(summary.cost).toContain("$6.00 total");
    expect(summary.followUps).toContain("0–3");
    expect(summary.repositories).toBe("org/a, org/b +1");
    expect(summary.examples).toEqual(["Title 2", "Title 3", "Title 1"]);
    expect(summary.more).toBe(1);
  });
});
