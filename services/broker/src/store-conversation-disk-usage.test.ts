import { InvestigationJobSchema } from "@faultline/contracts";
import { expect, it } from "vitest";
import { applyConversationJobUpdate } from "./store-conversation-update.js";

it("preserves sampled disk allocation across progress updates for the same worktree", () => {
  const now = new Date().toISOString();
  const workspace = { status: "retained" as const, stationId: "dev_test", retainedAt: now, baselineRevision: "a".repeat(40) };
  const job = InvestigationJobSchema.parse({
    id: "job_disk", organizationId: "org_test", correlationId: "cor_test", traceId: "trace_test",
    incidentId: "inc_test", state: "running-engine", createdAt: now, updatedAt: now,
    engineWorkspace: { ...workspace, diskUsageBytes: 1234, diskUsageObservedAt: now },
  });
  applyConversationJobUpdate(job, { state: "running-engine", engineWorkspace: workspace });
  expect(job.engineWorkspace).toMatchObject({ diskUsageBytes: 1234, diskUsageObservedAt: now });
  applyConversationJobUpdate(job, { state: "running-engine", engineWorkspace: { ...workspace, baselineRevision: "b".repeat(40) } });
  expect(job.engineWorkspace?.diskUsageBytes).toBeUndefined();
});
