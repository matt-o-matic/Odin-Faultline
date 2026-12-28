import { describe, expect, it } from "vitest";
import type { WorktreeManifest } from "@faultline/contracts";
import { buildReports, manifestComplexity, type ReportJob, type ReportsDocument } from "./reports.js";

const capturedAt = "2026-09-20T12:00:00.000Z";
const mergedAt = "2026-09-21T12:00:00.000Z";
const manifest: WorktreeManifest = { capturedAt, files: [{ path: "src/binary-parser.ts", state: "modified" }], preexistingFiles: [],
  diffSummary: " src/binary-parser.ts | 10 +++++-----\n 1 file changed, 5 insertions(+), 5 deletions(-)" };

export function reportJob(overrides: Partial<ReportJob> = {}): ReportJob {
  return { id: "job_one", incidentId: "inc_one", createdAt: capturedAt, repositorySlug: "owner/repo", manifest,
    engineWorkspace: { stationId: "agt_executor" }, claimedBy: "agt_lease",
    cost: { estimatedUsd: 2, sessions: [{ sessionId: "session_one", modelId: "model-one", estimatedUsd: 2,
      usage: { requests: 1, inputTokens: 10, outputTokens: 5, cachedInputTokens: 0, cacheWriteTokens: 0,
        reasoningOutputTokens: 0, fromSequence: 1, throughSequence: 2 } }] },
    t3Sessions: [{ sessionId: "session_one", modelId: "model-one", reasoningEffort: "high", routeSelectionId: "route_initial" }],
    engineRoutes: [{ engineSessionId: "session_one", selection: { selectionId: "route_initial", modelId: "model-one", reasoningEffort: "high" } }],
    followUps: { count: 3, status: "complete", observedAt: mergedAt, mergedAt, sessions: [] },
    providerReferences: [{ organizationId: "org_one", adapterId: "github", kind: "pull-request", externalId: "1", status: "MERGED", mergedAt,
      url: "https://github.com/owner/repo/pull/1" }], ...overrides };
}
export function reportDocument(jobs = [reportJob()]): ReportsDocument {
  return { incidents: [{ id: "inc_one", title: "One", firstSeenAt: capturedAt, sourceId: "src_one", sourceLabel: "email", repository: "owner/repo" }],
    jobs, agents: [{ id: "agt_executor", deviceId: "dvc_executor", displayName: "Executor" }], truncated: false };
}

describe("report observations", () => {
  it("counts replacement lines once each and buckets exact boundaries", () => {
    expect(manifestComplexity(manifest)).toMatchObject({ score: 35, band: "low", additions: 5, deletions: 5, files: 1 });
    for (const [score, band] of [[149, "low"], [150, "medium"], [599, "medium"], [600, "high"], [1999, "high"], [2000, "xhigh"]] as const) {
      expect(manifestComplexity({ ...manifest, diffSummary: `1 file changed, ${score - 25} insertions(+)` })).toMatchObject({ score, band });
    }
  });
  it("does not invent zero line counts for incomplete, binary or untracked evidence", () => {
    expect(manifestComplexity(undefined)).toBeNull();
    expect(manifestComplexity({ ...manifest, diffSummary: "src/fix.ts | 10 +++++" })).toBeNull();
    expect(manifestComplexity({ ...manifest, diffSummary: "image.png | Bin 0 -> 24 bytes\n1 file changed" })).toBeNull();
    expect(manifestComplexity({ ...manifest, files: [{ path: "new.ts", state: "untracked" }] })).toBeNull();
    expect(manifestComplexity({ ...manifest, files: [...manifest.files, { path: "other.ts", state: "added" }] })).toBeNull();
  });
  it("includes earlier turns retained as preexisting files in the task-baseline diff", () => {
    expect(manifestComplexity({ ...manifest, preexistingFiles: manifest.files })).toMatchObject({ score: 35, files: 1 });
    expect(buildReports(reportDocument([reportJob({ manifest: { ...manifest, preexistingFiles: manifest.files } })])).runs[0]!.landscapeExclusion).toBeNull();
  });
  it("projects actual sessions and owning execution device without exposing artifacts", () => {
    const report = buildReports(reportDocument(), mergedAt);
    expect(report.runs[0]).toMatchObject({ costUsd: 2, costComplete: true, deviceId: "dvc_executor", followUps: 3,
      followUpsComplete: true, landscapeExclusion: null, complexity: { score: 35 } });
    expect(report.runs[0]).not.toHaveProperty("manifest");
    expect(JSON.stringify(report)).not.toContain("src/binary-parser.ts");
  });
  it("keeps unknown costs and effort missing and excludes mixed model/effort tasks", () => {
    const missing = reportJob({ cost: undefined, t3Sessions: undefined });
    expect(buildReports(reportDocument([missing])).runs[0]).toMatchObject({ costUsd: null, costComplete: false, landscapeExclusion: "Actual model or effort unavailable" });
    const mixed = reportJob();
    mixed.t3Sessions!.push({ sessionId: "session_two", modelId: "model-two", reasoningEffort: "high", routeSelectionId: "route_other" });
    expect(buildReports(reportDocument([mixed])).runs[0]!.landscapeExclusion).toBe("Mixed model or thinking effort");
  });
  it("detects a same-session switch back by changed route identity", () => {
    const changed = reportJob({ t3Sessions: [{ sessionId: "session_one", modelId: "model-one", reasoningEffort: "high", routeSelectionId: "route_changed" }] });
    const run = buildReports(reportDocument([changed])).runs[0]!;
    expect(run.sessions[0]).toMatchObject({ modelId: "Unknown (model changed within session)", effort: null, estimatedUsd: 2 });
    expect(run.landscapeExclusion).not.toBeNull();
  });
  it("does not call costs complete when a known same-model session has no usage", () => {
    const job = reportJob();
    job.engineRoutes!.push({ engineSessionId: "session_missing", selection: { selectionId: "route_missing", modelId: "model-one", reasoningEffort: "high" } });
    expect(buildReports(reportDocument([job])).runs[0]).toMatchObject({ costUsd: 2, costComplete: false, landscapeExclusion: "Incomplete investigation cost" });
  });
  it("requires follow-up count cut off at the confirmed merge and unique global PR ownership", () => {
    const stale = reportJob({ followUps: { status: "complete", count: 3, observedAt: mergedAt, sessions: [] } });
    expect(buildReports(reportDocument([stale])).runs[0]!.landscapeExclusion).toBe("Incomplete follow-ups before merge");
    const document = reportDocument();
    document.prOwners = [{ key: "github:https://github.com/owner/repo/pull/1", count: 2 }];
    expect(buildReports(document).runs[0]!.landscapeExclusion).toBe("PR shared by multiple investigations");
  });

  it("distinguishes a recorded merge missing timing from open, closed, and missing PRs", () => {
    const job = reportJob();
    delete job.providerReferences[0]!.mergedAt;
    expect(buildReports(reportDocument([job])).runs[0]).toMatchObject({
      followUpsComplete: false, landscapeExclusion: "Merged; merge timestamp unavailable",
      pullRequests: [{ status: "MERGED", mergedAt: null }],
    });
    job.providerReferences[0]!.status = "OPEN";
    expect(buildReports(reportDocument([job])).runs[0]!.landscapeExclusion).toBe("PR not merged");
    job.providerReferences[0]!.status = "CLOSED";
    expect(buildReports(reportDocument([job])).runs[0]!.landscapeExclusion).toBe("PR closed without merge");
    job.providerReferences = [];
    expect(buildReports(reportDocument([job])).runs[0]!.landscapeExclusion).toBe("No linked PR");
  });
});
