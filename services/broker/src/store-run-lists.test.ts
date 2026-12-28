import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DEFAULT_ORGANIZATION_ID,
  emptyT3Usage,
  T3SessionReferenceSchema,
  type ObservedError,
} from "@faultline/contracts";
import { afterEach, describe, expect, it } from "vitest";
import { BrokerStore } from "./store.js";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(
    temporaryDirectories.splice(0).map((directory) =>
      rm(directory, { recursive: true, force: true })),
  );
});

describe("run and incident list projections", () => {
  it("totals each incident's run costs and sorts incidents and runs by cost", async () => {
    const store = await temporaryStore();
    const cheap = await store.recordError(observedError({ service: "cheap-service", message: "Cheap failure" }));
    const costly = await store.recordError(observedError({ service: "costly-service", message: "Costly failure" }));
    const unrun = await store.recordError(observedError({ service: "unrun-service", message: "Unrun failure" }));
    const cheapJob = await store.createJob(cheap.incident.id, DEFAULT_ORGANIZATION_ID);
    const costlyJob = await store.createJob(costly.incident.id, DEFAULT_ORGANIZATION_ID);
    await store.createJob(unrun.incident.id, DEFAULT_ORGANIZATION_ID);
    const usage = (outputTokens: number) => ({
      ...emptyT3Usage(), requests: 1, inputTokens: 0, outputTokens, throughSequence: 5,
    });
    const session = (id: string, outputTokens: number) => T3SessionReferenceSchema.parse({
      sessionId: id, environmentId: "env", projectId: "project", threadId: id, adapterId: "t3",
      accountId: "codex", modelId: "gpt-6-sol", worktreePath: "/tmp/worktree", routeSelectionId: "route",
      status: "completed", active: true, cursor: 5, startedAt: "2026-09-27T04:00:00.000Z", usage: usage(outputTokens),
    });
    // $10 per million output tokens: $0.50 and $20.
    await store.updateJob(cheapJob!.id, { state: "running-engine", engineId: "t3", engineSessionId: "thread_cheap", t3Sessions: [session("thread_cheap", 50_000)] });
    await store.updateJob(costlyJob!.id, { state: "running-engine", engineId: "t3", engineSessionId: "thread_costly", t3Sessions: [session("thread_costly", 2_000_000)] });

    const incidents = (direction: "asc" | "desc") => store.listIncidents({
      organizationId: DEFAULT_ORGANIZATION_ID, page: 1, pageSize: 20, sort: "cost", direction,
    }).then((result) => result.items.map((item) => [item.error.service, item.estimatedCostUsd]));
    expect(await incidents("desc")).toEqual([["costly-service", 20], ["cheap-service", 0.5], ["unrun-service", undefined]]);
    expect(await incidents("asc")).toEqual([["cheap-service", 0.5], ["costly-service", 20], ["unrun-service", undefined]]);
    const runs = await store.listJobs({ organizationId: DEFAULT_ORGANIZATION_ID, page: 1, pageSize: 20, sort: "cost" });
    expect(runs.items.map((run) => run.cost?.estimatedUsd)).toEqual([20, 0.5]);
    expect((await store.getIncidentDetail(costly.incident.id, DEFAULT_ORGANIZATION_ID))?.estimatedCostUsd).toBe(20);
  });
});

async function temporaryStore(): Promise<BrokerStore> {
  const directory = await mkdtemp(join(tmpdir(), "faultline-runs-"));
  temporaryDirectories.push(directory);
  const store = new BrokerStore(join(directory, "store.json"));
  await store.initialize();
  return store;
}

function observedError(
  overrides: Partial<ObservedError> = {},
): ObservedError {
  return {
    organizationId: DEFAULT_ORGANIZATION_ID,
    source: "flat-file",
    service: "payments",
    environment: "production",
    severity: "error",
    message: "Settlement timed out",
    occurredAt: "2026-07-24T18:00:00.000Z",
    repository: { slug: "acme/payments" },
    attributes: {},
    ...overrides,
  };
}
