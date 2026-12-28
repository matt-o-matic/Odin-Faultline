import { rm } from "node:fs/promises";
import type { AgentInventory } from "@faultline/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { BrokerStore } from "./store.js";
import {
  activeTestAgent,
  claimedTestJob,
  temporaryTestStore,
} from "./approval-test-fixtures.js";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  vi.useRealTimers();
  await Promise.all(
    temporaryDirectories.splice(0).map((directory) =>
      rm(directory, { recursive: true, force: true })),
  );
});

async function runningEngineRun(): Promise<{
  store: BrokerStore;
  agent: AgentInventory;
  jobId: string;
  claim: { organizationId: string; workerId: string; claimAttempt: number };
}> {
  const store = await temporaryTestStore(temporaryDirectories);
  const agent = await activeTestAgent(store);
  const claimed = await claimedTestJob(store, agent);
  const claim = {
    organizationId: agent.organizationId,
    workerId: agent.id,
    claimAttempt: claimed.attempts,
  };
  await store.updateJob(claimed.id, {
    state: "preparing-worktree",
    message: "Creating isolated git worktree.",
  }, claim);
  await store.updateJob(claimed.id, {
    state: "running-engine",
    message: "Engine turn running.",
    engineSessionId: "sess_1",
    engineSessionResumable: true,
    engineWorkspace: {
      status: "retained",
      stationId: agent.id,
      retainedAt: new Date().toISOString(),
      baselineRevision: "a".repeat(40),
    },
  }, claim);
  return { store, agent, jobId: claimed.id, claim };
}

async function operatorHeldRun(): Promise<{
  store: BrokerStore;
  agent: AgentInventory;
  jobId: string;
}> {
  const { store, agent, jobId, claim } = await runningEngineRun();
  await store.markRunOperatorControlled(
    agent.organizationId,
    jobId,
    "operator@example.test",
  );
  await store.updateJob(jobId, {
    state: "verifying",
    message: "Verification running.",
  }, claim);
  await store.updateJob(jobId, {
    state: "awaiting-operator-submission",
    message: "Verification passed; automatic submission is paused.",
  }, claim);
  return { store, agent, jobId };
}

describe("operator control", () => {
  it("flips durably during an active engine turn and rejects other states", async () => {
    const { store, agent, jobId } = await runningEngineRun();
    const marked = await store.markRunOperatorControlled(
      agent.organizationId,
      jobId,
      "operator@example.test",
    );
    expect(marked?.control).toBe("operator");

    const idle = await temporaryTestStore(temporaryDirectories);
    const idleAgent = await activeTestAgent(idle);
    const claimed = await claimedTestJob(idle, idleAgent);
    await expect(idle.markRunOperatorControlled(
      idleAgent.organizationId,
      claimed.id,
      "operator@example.test",
    )).rejects.toThrow(/active engine turn/);
  });

  it("parks the hold state unclaimed so lease recovery leaves it alone", async () => {
    const { store, jobId } = await operatorHeldRun();
    const held = await store.getJob(jobId);
    expect(held?.state).toBe("awaiting-operator-submission");
    expect(held?.claimedBy).toBeUndefined();
    expect(held?.leaseExpiresAt).toBeUndefined();
  });

  it("rejects the hold for automatically controlled runs", async () => {
    const store = await temporaryTestStore(temporaryDirectories);
    const agent = await activeTestAgent(store);
    const claimed = await claimedTestJob(store, agent);
    const claim = {
      organizationId: agent.organizationId,
      workerId: agent.id,
      claimAttempt: claimed.attempts,
    };
    await store.updateJob(claimed.id, {
      state: "preparing-worktree",
      message: "Creating isolated git worktree.",
    }, claim);
    await store.updateJob(claimed.id, {
      state: "verifying",
      message: "Verification running.",
    }, claim);
    await expect(store.updateJob(claimed.id, {
      state: "awaiting-operator-submission",
      message: "Should not hold.",
    }, claim)).rejects.toThrow(/operator-controlled/);
  });
});

describe("operator submission queueing", () => {
  it("requeues a parked run pinned to its owning station", async () => {
    const { store, agent, jobId } = await operatorHeldRun();
    const queued = await store.queueOperatorSubmission(
      agent.organizationId,
      jobId,
      "operator@example.test",
      "submit-key-1",
    );
    expect(queued?.interrupt).toBe(false);
    expect(queued?.existing).toBe(false);
    const job = await store.getJob(jobId);
    expect(job?.state).toBe("queued");
    expect(job?.pendingOperatorSubmission?.stationId).toBe(agent.id);
    expect(job?.pendingOperatorSubmission?.idempotencyKey)
      .toBe("submit-key-1");
  });

  it("releases a retained station pin after ten minutes without availability", async () => {
    const { store, agent, jobId } = await operatorHeldRun();
    const replacement = await activeTestAgent(store);
    await store.queueOperatorSubmission(
      agent.organizationId,
      jobId,
      "operator@example.test",
      "submit-stale-pin",
    );

    vi.useFakeTimers();
    vi.setSystemTime(Date.now() + 11 * 60_000);
    const claimed = await store.claimNextJob(
      replacement.id,
      new Set(["acme/payments"]),
      replacement.organizationId,
      45,
      10,
      { jobId },
    );

    expect(claimed).toMatchObject({
      id: jobId,
      claimedBy: replacement.id,
      engineSessionResumable: false,
      engineWorkspace: {
        status: "missing",
        stationId: agent.id,
        detail: expect.stringMatching(/retained workspace was lost/i),
      },
    });
    expect(claimed?.pendingOperatorSubmission).toBeUndefined();
    expect((await store.listAudits(agent.organizationId)).some((audit) =>
      audit.action === "investigation.station-pin.release"
      && audit.targetId === jobId)).toBe(true);
  });

  it("returns the accepted request on an idempotent repeat", async () => {
    const { store, agent, jobId } = await operatorHeldRun();
    const first = await store.queueOperatorSubmission(
      agent.organizationId, jobId, "operator@example.test", "submit-key-1",
    );
    const repeat = await store.queueOperatorSubmission(
      agent.organizationId, jobId, "operator@example.test", "submit-key-1",
    );
    expect(repeat?.existing).toBe(true);
    expect(repeat?.stationId).toBe(first?.stationId);
    await expect(store.queueOperatorSubmission(
      agent.organizationId, jobId, "operator@example.test", "different-key",
    )).rejects.toThrow(/already queued/);
  });

  it("rejects submission of automatically controlled runs", async () => {
    const store = await temporaryTestStore(temporaryDirectories);
    const agent = await activeTestAgent(store);
    const claimed = await claimedTestJob(store, agent);
    await expect(store.queueOperatorSubmission(
      agent.organizationId, claimed.id, "operator@example.test",
    )).rejects.toThrow(/advancing automatically/);
  });

  it("interrupts a live turn instead of requeueing it, and repeats redeliver the interrupt", async () => {
    const { store, agent, jobId } = await runningEngineRun();
    await store.markRunOperatorControlled(
      agent.organizationId, jobId, "operator@example.test",
    );
    const queued = await store.queueOperatorSubmission(
      agent.organizationId, jobId, "operator@example.test", "submit-key-1",
    );
    expect(queued?.interrupt).toBe(true);
    expect((await store.getJob(jobId))?.state).toBe("running-engine");
    // A retry after failed command delivery must still report the
    // interrupt so the route can recreate the command.
    const repeat = await store.queueOperatorSubmission(
      agent.organizationId, jobId, "operator@example.test", "submit-key-1",
    );
    expect(repeat?.existing).toBe(true);
    expect(repeat?.interrupt).toBe(true);
  });

  it("requeues to the owning station when the interrupted turn reports failed", async () => {
    const { store, agent, jobId, claim } = await runningEngineRun();
    await store.markRunOperatorControlled(
      agent.organizationId, jobId, "operator@example.test",
    );
    await store.queueOperatorSubmission(
      agent.organizationId, jobId, "operator@example.test",
    );
    const requeued = await store.updateJob(jobId, {
      state: "failed",
      message: "The engine turn was interrupted to submit the operator's current work.",
    }, claim);
    expect(requeued?.state).toBe("queued");
    expect(requeued?.pendingOperatorSubmission?.stationId).toBe(agent.id);
    const reclaimed = await store.claimNextJob(
      agent.id,
      new Set(["acme/payments"]),
      agent.organizationId,
      45,
      10,
      { jobId },
    );
    expect(reclaimed?.id).toBe(jobId);
    expect(reclaimed?.pendingOperatorSubmission?.id)
      .toBe(requeued?.pendingOperatorSubmission?.id);
  });

  it("lets cancellation dominate a queued submission", async () => {
    const { store, agent, jobId } = await operatorHeldRun();
    await store.queueOperatorSubmission(
      agent.organizationId, jobId, "operator@example.test",
    );
    const cancelled = await store.cancelJob(
      agent.organizationId, jobId, "operator@example.test",
    );
    expect(cancelled?.state).toBe("cancelled");
    expect(cancelled?.cancellationCompletedAt).toBeTruthy();
    expect(cancelled?.pendingOperatorSubmission).toBeUndefined();
    await expect(store.queueOperatorSubmission(
      agent.organizationId, jobId, "operator@example.test",
    )).rejects.toThrow(/cancel|terminal|no in-flight/i);
  });
});
