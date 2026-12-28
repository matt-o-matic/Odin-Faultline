import { rm } from "node:fs/promises";
import { afterEach, expect, it, vi } from "vitest";
import { activeTestAgent, claimedTestJob, temporaryTestStore } from "./approval-test-fixtures.js";

const directories: string[] = [];
afterEach(async () => {
  vi.useRealTimers();
  await Promise.all(directories.splice(0).map(directory => rm(directory, { recursive: true, force: true })));
});

it.each(["follow-up", "verification"])("gives a new %s its own budget but preserves charges when the same action is reclaimed", async action => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const started = Date.parse("2026-09-20T12:00:00Z");
  vi.setSystemTime(started);
  const store = await temporaryTestStore(directories);
  const agent = await activeTestAgent(store);
  const job = await claimedTestJob(store, agent);
  vi.setSystemTime(started + 120 * 60_000);
  await store.updateJob(job.id, {
    state: "failed", engineId: "codex", engineSessionId: "thread_retained", engineSessionResumable: true,
    engineWorkspace: { status: "retained", stationId: agent.id, retainedAt: new Date().toISOString(), baselineRevision: "a".repeat(40) },
    providerReferences: [{ organizationId: agent.organizationId, adapterId: "github", kind: "pull-request",
      externalId: "81", url: "https://github.com/acme/payments/pull/81", status: "OPEN" }],
  });
  expect((await store.getJob(job.id, agent.organizationId))?.executionChargedMilliseconds).toBe(120 * 60_000);
  if (action === "follow-up") {
    await store.queueEngineFollowUp(agent.organizationId, job.id, "operator", "Address the review.");
  } else {
    await store.queueVerificationResume(agent.organizationId, job.id, "operator");
  }
  const claimed = await store.claimNextJob(agent.id, new Set(["acme/payments"]), agent.organizationId);
  expect(claimed?.executionChargedMilliseconds).toBe(0);
  expect(claimed?.engineSessionId).toBe("thread_retained");
  vi.setSystemTime(Date.now() + 10_000);
  await store.updateJob(job.id, { state: "queued" });
  const reclaimed = await store.claimNextJob(agent.id, new Set(["acme/payments"]), agent.organizationId);
  expect(reclaimed?.executionChargedMilliseconds).toBe(10_000);
});
