import { emptyT3Usage, InvestigationJobSchema, T3SessionReferenceSchema } from "@faultline/contracts";
import { expect, it } from "vitest";
import { applyConversationJobUpdate } from "./store-conversation-update.js";

const now = "2026-09-27T04:00:00.000Z";

function session(usage?: ReturnType<typeof emptyT3Usage>) {
  return T3SessionReferenceSchema.parse({
    sessionId: "faultline_thread", environmentId: "env", projectId: "project", threadId: "faultline_thread",
    adapterId: "t3", accountId: "claudeAgent", modelId: "claude-opus-5-5", worktreePath: "/tmp/worktree",
    routeSelectionId: "route_1", status: "running", active: true, cursor: 90, startedAt: now,
    ...(usage ? { usage } : {}),
  });
}

it("prices reported session usage and keeps it when a station omits usage", () => {
  const job = InvestigationJobSchema.parse({
    id: "job_cost", organizationId: "org_test", correlationId: "cor_test", traceId: "trace_test",
    incidentId: "inc_test", state: "running-engine", createdAt: now, updatedAt: now,
  });
  const usage = { ...emptyT3Usage(), requests: 3, inputTokens: 1_000_000, cachedInputTokens: 1_000_000, outputTokens: 100_000, throughSequence: 80 };
  applyConversationJobUpdate(job, { state: "running-engine", t3Sessions: [session(usage)] });
  // 1M cached × $0.20 + 0.1M output × $20
  expect(job.cost?.estimatedUsd).toBeCloseTo(2.2);

  applyConversationJobUpdate(job, { state: "running-engine", t3Sessions: [session()] });
  expect(job.t3Sessions?.[0]?.usage).toEqual(usage);
  expect(job.cost?.estimatedUsd).toBeCloseTo(2.2);

  applyConversationJobUpdate(job, { state: "running-engine", t3Sessions: [session({
    ...emptyT3Usage(80), requests: 1, inputTokens: 500_000, cachedInputTokens: 500_000, throughSequence: 95,
  })] });
  expect(job.t3Sessions?.[0]?.usage).toMatchObject({ requests: 4, fromSequence: 0, throughSequence: 95 });
  expect(job.cost?.estimatedUsd).toBeCloseTo(2.3);
  expect(job.cost?.sessions).toHaveLength(1);
});
