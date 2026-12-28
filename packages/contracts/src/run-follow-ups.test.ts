import { describe, expect, it } from "vitest";
import { mergeRunFollowUps, type RunFollowUpSession } from "./run-follow-ups.js";
import type { InvestigationJob } from "./runtime.js";

const now = "2026-09-27T20:00:00.000Z";
const mergedAt = "2026-09-27T19:00:00.000Z";
const session = (sessionId: string, count: number, cutoff?: string): RunFollowUpSession => ({
  sessionId, adapterId: "t3", count, status: "complete", observedAt: now, ...(cutoff ? { mergedAt: cutoff } : {}),
});
const job = (): Pick<InvestigationJob, "providerReferences" | "engineSessionId" | "engineId" | "followUps"> => ({
  providerReferences: [], engineSessionId: "first", engineId: "t3",
});
const pr = (cutoff?: string): InvestigationJob["providerReferences"][number] => ({
  organizationId: "org_test", adapterId: "github", kind: "pull-request", externalId: "1",
  url: "https://github.com/acme/api/pull/1", status: "MERGED", ...(cutoff ? { mergedAt: cutoff } : {}),
});

describe("run follow-ups", () => {
  it("accepts the first Device observation even though it predates the broker's placeholder", () => {
    const run = job();
    const receivedAt = "2026-09-27T20:00:00.125Z";
    expect(mergeRunFollowUps(run, [session("first", 1)], receivedAt))
      .toMatchObject({ count: 0, status: "complete", sessions: [session("first", 1)] });
    run.followUps = mergeRunFollowUps(run, [], receivedAt);
    expect(mergeRunFollowUps(run, [session("first", 1)], receivedAt))
      .toMatchObject({ count: 0, status: "complete", sessions: [session("first", 1)] });
  });

  it("still rejects observations older than an already recorded count", () => {
    const run = job();
    run.followUps = mergeRunFollowUps(run, [session("first", 3)], now);
    expect(mergeRunFollowUps(run, [{ ...session("first", 1), observedAt: mergedAt }], "2026-09-27T20:00:01.000Z"))
      .toMatchObject({ count: 2, status: "complete", sessions: [session("first", 3)] });
  });

  it("deduplicates reports, preserves sessions and subtracts the initial prompt only once", () => {
    const run = job();
    run.followUps = mergeRunFollowUps(run, [session("first", 3)], now);
    run.followUps = mergeRunFollowUps(run, [session("first", 3)], now);
    expect(run.followUps).toMatchObject({ count: 2, status: "complete" });
    run.engineSessionId = "second";
    run.followUps = mergeRunFollowUps(run, [session("second", 2)], now);
    expect(run.followUps).toMatchObject({ count: 4, status: "complete" });
    expect(run.followUps.sessions).toHaveLength(2);
  });

  it("does not report missing legacy history as zero or omit prior routed sessions", () => {
    const run = job();
    expect(mergeRunFollowUps(run, [], now)).toMatchObject({ status: "unavailable" });
    expect(mergeRunFollowUps(run, [], now).count).toBeUndefined();
    const result = mergeRunFollowUps({ ...run, engineSessionId: "second", codexThreadId: "legacy",
      engineRoutes: [{ engineSessionId: "first", selection: { adapterId: "t3" } }] as InvestigationJob["engineRoutes"] },
    [session("second", 3)], now);
    expect(result).toMatchObject({ count: 2, status: "partial" });
  });

  it("invalidates live counts at merge and only accepts summaries cut at actual merge time", () => {
    const run = job();
    run.followUps = mergeRunFollowUps(run, [session("first", 10)], now);
    run.providerReferences = [pr()];
    expect(mergeRunFollowUps(run, [], now)).toMatchObject({ status: "unavailable" });
    run.providerReferences = [pr(mergedAt)];
    run.followUps = mergeRunFollowUps(run, [session("first", 3, mergedAt)], now);
    expect(run.followUps).toMatchObject({ count: 2, status: "complete", mergedAt });
    expect(mergeRunFollowUps(run, [session("first", 20)], now)).toMatchObject({ count: 2, status: "complete", mergedAt });
    run.engineSessionId = "postmerge";
    expect(mergeRunFollowUps(run, [session("postmerge", 2)], now)).toBe(run.followUps);
    expect(mergeRunFollowUps(run, [{ ...session("first", 0, mergedAt), status: "unavailable" }], now)).toBe(run.followUps);
  });

  it("preserves observed effort as a lower bound if a snapshot rewinds or a read fails", () => {
    const run = job();
    run.followUps = mergeRunFollowUps(run, [session("first", 5)], now);
    expect(mergeRunFollowUps(run, [session("first", 2)], now)).toMatchObject({ count: 4, status: "partial" });
    expect(mergeRunFollowUps(run, [{ ...session("first", 99), status: "unavailable" }], now))
      .toMatchObject({ count: 4, status: "partial" });
  });

  it("does not silently claim complete history after reaching the summary limit", () => {
    const run = job();
    run.followUps = mergeRunFollowUps(run, Array.from({ length: 101 }, (_, index) => session(`s${index}`, 1)), now);
    expect(run.followUps).toMatchObject({ status: "partial", historyTruncated: true });
    run.engineSessionId = "s100";
    expect(mergeRunFollowUps(run, [], now)).toMatchObject({ status: "partial", historyTruncated: true });
  });
});
