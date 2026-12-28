import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { T3SessionReferenceSchema, type InvestigationJob } from "@faultline/contracts";
import { applyConversationJobUpdate } from "./store-conversation-update.js";
import { emptyData } from "./store-data.js";

const now = "2026-09-27T20:00:00.000Z";
const session = (id: string, count?: number) => T3SessionReferenceSchema.parse({
  sessionId: id, threadId: id, environmentId: "environment", projectId: "project", adapterId: "t3",
  accountId: "account", modelId: "model", worktreePath: "/worktree", routeSelectionId: "route",
  status: "completed", active: true, cursor: 10, startedAt: now,
  ...(count !== undefined ? { promptCount: { count, status: "complete", observedAt: now } } : {}),
});

describe("conversation follow-up persistence", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-09-27T20:00:00.125Z"));
  });
  afterEach(() => vi.useRealTimers());

  it("records the first real snapshot received after its Device observation time", () => {
    const job = { id: "job_test", organizationId: "org_test", updatedAt: now, providerReferences: [] } as unknown as InvestigationJob;
    applyConversationJobUpdate(job, { state: "complete", engineSessionId: "first", engineId: "t3", t3Sessions: [session("first", 1)] }, emptyData());
    expect(job.followUps).toMatchObject({ count: 0, status: "complete",
      sessions: [{ sessionId: "first", count: 1, observedAt: now, status: "complete" }] });
  });

  it("retains per-session totals when the compact job drops old sessions, without counting repeated syncs", () => {
    const job = { id: "job_test", organizationId: "org_test", updatedAt: now, providerReferences: [] } as unknown as InvestigationJob;
    const data = emptyData();
    applyConversationJobUpdate(job, { state: "complete", engineSessionId: "first", engineId: "t3", t3Sessions: [session("first", 3)] }, data);
    applyConversationJobUpdate(job, { state: "complete", engineSessionId: "second", t3Sessions: [session("second", 2)] }, data);
    applyConversationJobUpdate(job, { state: "complete", t3Sessions: [session("second", 2)] }, data);
    expect(job.t3Sessions?.map((value) => value.sessionId)).toEqual(["second"]);
    expect(data.t3SessionRecords).toHaveLength(2);
    expect(job.followUps).toMatchObject({ count: 4, status: "complete" });
    expect(job.followUps?.sessions.map((value) => value.sessionId)).toEqual(["first", "second"]);
  });

  it("keeps an older archived session without metrics visible as missing history", () => {
    const job = { id: "job_test", organizationId: "org_test", updatedAt: now, providerReferences: [] } as unknown as InvestigationJob;
    const data = emptyData();
    data.t3SessionRecords.push({ organizationId: job.organizationId, jobId: job.id,
      session: session("legacy"), createdAt: now, updatedAt: now });
    applyConversationJobUpdate(job, { state: "complete", engineSessionId: "current", engineId: "t3", t3Sessions: [session("current", 3)] }, data);
    expect(job.followUps).toMatchObject({ count: 2, status: "partial" });
    expect(job.followUps?.sessions.find((value) => value.sessionId === "legacy")?.status).toBe("unavailable");
  });
});
