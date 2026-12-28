import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_ORGANIZATION_ID } from "@faultline/contracts";
import { afterEach, describe, expect, it } from "vitest";
import { activeTestAgent, observedTestError } from "./approval-test-fixtures.js";
import { JOB_LEASE_MILLISECONDS } from "./job-state.js";
import { BrokerStore } from "./store.js";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(
    temporaryDirectories.splice(0).map((directory) =>
      rm(directory, { recursive: true, force: true })),
  );
});

async function temporaryStore(): Promise<BrokerStore> {
  const directory = await mkdtemp(join(tmpdir(), "faultline-lease-recovery-"));
  temporaryDirectories.push(directory);
  const store = new BrokerStore(join(directory, "store.json"));
  await store.initialize();
  return store;
}

describe("lease recovery", () => {
  it("parks an engine-backed run for the operator when its station lease expires", async () => {
    const store = await temporaryStore();
    const agent = await activeTestAgent(store);
    const recorded = await store.recordError(observedTestError());
    const first = await store.createJob(
      recorded.incident.id,
      DEFAULT_ORGANIZATION_ID,
    );
    await store.claimNextJob(
      agent.id,
      new Set(["acme/payments"]),
      DEFAULT_ORGANIZATION_ID,
      60,
    );
    await store.updateJob(first!.id, {
      state: "running-engine",
      engineId: "t3",
      engineSessionId: "thread_recoverable",
      engineSessionResumable: true,
      t3ThreadId: "thread_recoverable",
      t3Automation: { mode: "enabled", cursor: 1, gapDetected: false },
      engineWorkspace: {
        status: "retained",
        stationId: agent.id,
        retainedAt: new Date().toISOString(),
        baselineRevision: "a".repeat(40),
      },
    });
    await store.updateJob(first!.id, { state: "verifying" });

    const recovered = await store.recoverExpiredJobLeases(
      DEFAULT_ORGANIZATION_ID,
      new Date(Date.now() + JOB_LEASE_MILLISECONDS + 1_000).toISOString(),
    );

    // Nothing resumes on its own: the run parks under operator control
    // with the session retained and no queued engine work.
    expect(recovered).toHaveLength(1);
    expect(recovered[0]).toMatchObject({
      id: first!.id,
      state: "blocked",
      control: "operator",
      claimedBy: undefined,
      leaseExpiresAt: undefined,
      engineSessionResumable: true,
      t3Automation: { mode: "paused", reason: "lease-expired" },
    });
    expect(recovered[0]?.pendingEngineFollowUp).toBeUndefined();
    await expect(store.claimNextJob(
      agent.id,
      new Set(["acme/payments"]),
      DEFAULT_ORGANIZATION_ID,
    )).resolves.toBeUndefined();
    const detail = await store.getRunDetail(first!.id, DEFAULT_ORGANIZATION_ID);
    expect(detail?.actions.resumeAutomation?.allowed).toBe(true);
    expect(detail?.actions.followUp?.allowed).toBe(true);
    expect((await store.listAudits(DEFAULT_ORGANIZATION_ID)).some((event) =>
      event.action === "investigation.lease.recover"
      && event.targetId === first!.id
      && event.reason?.includes("parked for the operator"))).toBe(true);
  });

  it("requeues a run whose lease expired before any engine started", async () => {
    const store = await temporaryStore();
    const agent = await activeTestAgent(store);
    const recorded = await store.recordError(observedTestError());
    const first = await store.createJob(
      recorded.incident.id,
      DEFAULT_ORGANIZATION_ID,
    );
    await store.claimNextJob(
      agent.id,
      new Set(["acme/payments"]),
      DEFAULT_ORGANIZATION_ID,
      60,
    );
    await store.updateJob(first!.id, { state: "checking-duplicates" });

    const recovered = await store.recoverExpiredJobLeases(
      DEFAULT_ORGANIZATION_ID,
      new Date(Date.now() + JOB_LEASE_MILLISECONDS + 1_000).toISOString(),
    );

    expect(recovered[0]).toMatchObject({ id: first!.id, state: "queued", claimedBy: undefined });
    await expect(store.claimNextJob(
      "dev_other",
      new Set(["acme/payments"]),
      DEFAULT_ORGANIZATION_ID,
    )).resolves.toMatchObject({ id: first!.id, attempts: 2 });
  });
});
