import { DEFAULT_ORGANIZATION_ID } from "@faultline/contracts";
import { rm } from "node:fs/promises";
import { afterEach, describe, expect, it } from "vitest";
import {
  activeTestAgent,
  observedTestError,
  temporaryTestStore,
} from "./approval-test-fixtures.js";
import type { BrokerStore } from "./store.js";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  for (const directory of temporaryDirectories.splice(0)) {
    await rm(directory, { recursive: true, force: true });
  }
});

describe("engine follow-up dispatch recovery", () => {
  it("requeues a follow-up queued against an approval-parked run so its station can claim it", async () => {
    const store = await temporaryTestStore(temporaryDirectories);
    const agent = await activeTestAgent(store);
    const jobId = await parkedRun(store, agent.id);

    const followUp = await store.queueEngineFollowUp(
      DEFAULT_ORGANIZATION_ID,
      jobId,
      "oidc:test:admin",
      "Is this safe to ignore?",
    );

    expect(followUp).toMatchObject({
      stationId: agent.id,
      // An unclaimed run is not active work: it has to go back to the
      // queue before any station can pick the follow-up up.
      active: false,
      job: {
        state: "queued",
        pendingEngineFollowUp: {
          message: "Is this safe to ignore?",
          stationId: agent.id,
        },
      },
    });
    await expect(store.claimNextJob(
      agent.id,
      new Set(["acme/payments"]),
      DEFAULT_ORGANIZATION_ID,
    )).resolves.toMatchObject({ id: jobId });
  });

  it("recovers a run that was already stranded outside the queue", async () => {
    const store = await temporaryTestStore(temporaryDirectories);
    const agent = await activeTestAgent(store);
    const jobId = await parkedRun(store, agent.id);
    // The shape a follow-up leaves when the station parks for approval
    // immediately after it was queued: unclaimed, still awaiting the
    // decision, and holding both markers.
    await store.updateJob(jobId, {
      state: "awaiting-publication-approval",
      message: "Fix verified; waiting for approval.",
      pendingEngineFollowUp: {
        id: "followup_stranded",
        message: "Is this safe to ignore?",
        requestedBy: "oidc:test:admin",
        requestedAt: "2026-08-19T17:14:47.000Z",
        stationId: agent.id,
      },
      pendingVerificationResume: {
        id: "revalidate_stranded",
        mode: "run",
        requestedBy: agent.id,
        requestedAt: "2026-08-19T17:15:30.000Z",
        stationId: agent.id,
        sourceAttemptId: "verify_stranded",
      },
    });

    const recovered = await store.recoverStrandedEngineFollowUps(
      DEFAULT_ORGANIZATION_ID,
    );

    expect(recovered).toHaveLength(1);
    const job = await store.getJob(jobId, DEFAULT_ORGANIZATION_ID);
    expect(job).toMatchObject({
      state: "queued",
      pendingEngineFollowUp: { id: "followup_stranded" },
    });
    expect(job?.pendingVerificationResume).toBeUndefined();
    await expect(store.claimNextJob(
      agent.id,
      new Set(["acme/payments"]),
      DEFAULT_ORGANIZATION_ID,
    )).resolves.toMatchObject({ id: jobId });
  });

  it("leaves a healthy queued follow-up alone", async () => {
    const store = await temporaryTestStore(temporaryDirectories);
    const agent = await activeTestAgent(store);
    const jobId = await parkedRun(store, agent.id);
    await store.queueEngineFollowUp(
      DEFAULT_ORGANIZATION_ID,
      jobId,
      "oidc:test:admin",
      "Is this safe to ignore?",
    );

    await expect(store.recoverStrandedEngineFollowUps(
      DEFAULT_ORGANIZATION_ID,
    )).resolves.toHaveLength(0);
  });
});

/**
 * A run parked unclaimed on a retained workspace, exactly as the
 * approval park leaves it.
 */
async function parkedRun(
  store: BrokerStore,
  stationId: string,
): Promise<string> {
  const recorded = await store.recordError(observedTestError());
  const queued = await store.createJob(
    recorded.incident.id,
    DEFAULT_ORGANIZATION_ID,
  );
  await store.updateJob(queued!.id, {
    state: "awaiting-publication-approval",
    message: "Fix verified; waiting for approval.",
    engineId: "codex",
    engineSessionId: "thread_parked",
    engineSessionResumable: true,
    engineWorkspace: {
      status: "retained",
      stationId,
      retainedAt: "2026-08-19T16:00:00.000Z",
    },
  });
  return queued!.id;
}
