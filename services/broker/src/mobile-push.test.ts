import { describe, expect, it, vi } from "vitest";
import {
  dispatchClaimedOutbox,
  isPushOutboxEvent,
  pushNotice,
} from "./mobile-push.js";

describe("mobile push delivery", () => {
  it("builds only generic navigation hints from an outbox projection", () => {
    const notice = pushNotice("incident.created", {
      entityId: "inc_123",
      correlationId: "cor_123",
      message: "raw production failure",
      token: "must-not-leave-the-broker",
    });

    expect(notice).toEqual({
      category: "incidents",
      title: "New production signal",
      body: "A new incident needs triage.",
      route: "/incidents/inc_123",
      correlationId: "cor_123",
    });
    expect(JSON.stringify(notice)).not.toContain("raw production failure");
    expect(JSON.stringify(notice)).not.toContain("must-not-leave");
  });

  it("wakes push delivery only for events that can produce a notice", () => {
    expect(isPushOutboxEvent("incidents.created", {})).toBe(true);
    expect(isPushOutboxEvent("jobs.changed", { state: "complete" })).toBe(true);
    expect(isPushOutboxEvent("agents.changed", { status: "revoked" })).toBe(true);
    expect(isPushOutboxEvent("agents.changed", { status: "active" })).toBe(false);
    expect(isPushOutboxEvent("observedStates.changed", {})).toBe(false);
    expect(isPushOutboxEvent("devices.changed", {})).toBe(false);
    expect(isPushOutboxEvent("jobs.changed", { state: "running" })).toBe(false);
  });

  it("acknowledges successful events and records only the failed event", async () => {
    const acknowledgeOutbox = vi.fn(async () => undefined);
    const failOutbox = vi.fn(async () => "retry" as const);
    const backend = {
      claimOutbox: vi.fn(async () => [event(1), event(2)]),
      acknowledgeOutbox,
      failOutbox,
    };
    const sendPush = vi.fn()
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error("provider unavailable"));

    await expect(dispatchClaimedOutbox(backend, sendPush)).resolves.toBe(1);
    expect(acknowledgeOutbox).toHaveBeenCalledWith("claim_one", [1]);
    expect(failOutbox).toHaveBeenCalledWith(
      "claim_one",
      2,
      "provider unavailable",
    );
  });

  it("keeps earlier acknowledgements when a later push stalls beyond the lease", async () => {
    let now = 0;
    const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
    try {
      const acknowledgeOutbox = vi.fn(async () => undefined);
      const backend = {
        claimOutbox: vi.fn(async () => [event(1), event(2)]),
        acknowledgeOutbox,
        failOutbox: vi.fn(async () => "retry" as const),
      };
      let resumePush!: () => void;
      let secondStarted!: () => void;
      const started = new Promise<void>((resolve) => { secondStarted = resolve; });
      const sendPush = vi.fn().mockResolvedValueOnce(undefined).mockImplementationOnce(() => {
        secondStarted();
        return new Promise<void>((resolve) => { resumePush = resolve; });
      });
      const dispatch = dispatchClaimedOutbox(backend, sendPush);
      await started;
      now += 31_000;
      expect(acknowledgeOutbox).toHaveBeenNthCalledWith(1, "claim_one", [1]);
      expect(acknowledgeOutbox).toHaveBeenCalledOnce();
      resumePush();
      await dispatch;
      expect(acknowledgeOutbox).toHaveBeenNthCalledWith(2, "claim_one", [2]);
    } finally {
      clock.mockRestore();
    }
  });

  it("batches events without notices and flushes them before awaiting a push", async () => {
    const acknowledgeOutbox = vi.fn(async () => undefined);
    const backend = {
      claimOutbox: vi.fn(async () => [
        { ...event(1), topic: "incidents.changed" },
        { ...event(2), topic: "artifactDeletionJobs.changed" },
        event(3),
      ]),
      acknowledgeOutbox,
      failOutbox: vi.fn(async () => "retry" as const),
    };
    const sendPush = vi.fn(async () => {
      expect(acknowledgeOutbox).toHaveBeenCalledWith("claim_one", [1, 2]);
    });
    await expect(dispatchClaimedOutbox(backend, sendPush)).resolves.toBe(3);
    expect(sendPush).toHaveBeenCalledOnce();
    expect(acknowledgeOutbox).toHaveBeenNthCalledWith(2, "claim_one", [3]);
  });
});

function event(sequence: number) {
  return {
    sequence,
    organizationId: "org_alpha",
    topic: sequence === 1 ? "incidents.created" : "jobs.updated",
    entityId: sequence === 1 ? "inc_one" : "job_one",
    payload: sequence === 1
      ? { organizationId: "org_alpha", entityId: "inc_one" }
      : {
          organizationId: "org_alpha",
          entityId: "job_one",
          state: "failed",
        },
    createdAt: "2026-07-24T12:00:00.000Z",
    claimToken: "claim_one",
  };
}
