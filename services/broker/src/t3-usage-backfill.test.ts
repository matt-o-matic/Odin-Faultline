import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_ORGANIZATION_ID, emptyT3Usage, T3SessionReferenceSchema } from "@faultline/contracts";
import { afterEach, expect, it } from "vitest";
import { BrokerStore } from "./store.js";
import { usageByThread } from "./t3-usage-backfill.js";

const directories: string[] = [];
afterEach(async () => {
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

it("records exported usage on the matching run's session and prices the run", async () => {
  const directory = await mkdtemp(join(tmpdir(), "faultline-usage-"));
  directories.push(directory);
  const store = new BrokerStore(join(directory, "store.json"));
  await store.initialize();
  const recorded = await store.recordError({
    organizationId: DEFAULT_ORGANIZATION_ID, source: "flat-file", service: "payments", environment: "production",
    severity: "error", message: "Settlement timed out", occurredAt: "2026-07-24T18:00:00.000Z",
    repository: { slug: "acme/payments" }, attributes: {},
  });
  const job = await store.createJob(recorded.incident.id, DEFAULT_ORGANIZATION_ID);
  // The station reported only the requests after it started counting.
  await store.updateJob(job!.id, {
    state: "complete", engineId: "t3", engineSessionId: "faultline_thread",
    t3Sessions: [T3SessionReferenceSchema.parse({
      sessionId: "faultline_thread", environmentId: "env", projectId: "project", threadId: "faultline_thread",
      adapterId: "t3", accountId: "codex", modelId: "gpt-6-sol", worktreePath: "/tmp/worktree",
      routeSelectionId: "route", status: "completed", active: true, cursor: 30, startedAt: "2026-09-27T04:00:00.000Z",
      usage: { ...emptyT3Usage(20), requests: 1, inputTokens: 1_000, outputTokens: 100_000, throughSequence: 30 },
    })],
  });
  const request = (sequence: number, outputTokens: number) => ({
    threadId: "faultline_thread", sequence,
    payload: { lastInputTokens: 1_000, lastCachedInputTokens: 0, lastOutputTokens: outputTokens },
  });
  const usage = usageByThread([request(30, 100_000), request(10, 900_000), { ...request(5, 1), threadId: "faultline_other" }]);
  expect(usage.get("faultline_thread")).toMatchObject({ requests: 2, outputTokens: 1_000_000, fromSequence: 0, throughSequence: 30 });

  const planned = await store.backfillT3Usage(DEFAULT_ORGANIZATION_ID, usage, false);
  expect(planned).toEqual([{ jobId: job!.id, sessionId: "faultline_thread", modelId: "gpt-6-sol", requests: 2, estimatedUsd: 10.004 }]);
  expect((await store.getRunDetail(job!.id, DEFAULT_ORGANIZATION_ID))?.job.cost?.estimatedUsd).toBeCloseTo(1.002);

  await store.backfillT3Usage(DEFAULT_ORGANIZATION_ID, usage, true);
  const detail = await store.getRunDetail(job!.id, DEFAULT_ORGANIZATION_ID);
  expect(detail?.job.cost?.estimatedUsd).toBeCloseTo(10.004);
  expect(detail?.job.t3Sessions?.[0]?.usage).toMatchObject({ requests: 2, fromSequence: 0 });
});
