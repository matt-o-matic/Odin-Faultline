import { describe, expect, it, vi } from "vitest";
import type { FastifyBaseLogger } from "fastify";
import type { StateBackend } from "./state-backend.js";
import { createOutboxDispatcher } from "./outbox-dispatch-loop.js";

function dispatcher(push = false) {
  const events = Array.from({ length: 100 }, (_, index) => ({
    sequence: index + 1,
    organizationId: "org_dispatch",
    topic: push ? "incidents.created" : "incidents.changed",
    entityId: `inc_${index}`,
    payload: {},
    createdAt: new Date().toISOString(),
    claimToken: "claim_test",
  }));
  const claimOutbox = vi.fn(async () => events);
  const acknowledgeOutbox = vi.fn(async (_claimToken: string, _sequences: number[]) => undefined);
  const failOutbox = vi.fn(async () => "retry" as const);
  const sendPush = vi.fn(async () => undefined);
  const warn = vi.fn();
  const dispatch = createOutboxDispatcher({
    backend: { claimOutbox, acknowledgeOutbox, failOutbox } as unknown as StateBackend,
    sendPush,
    logger: { warn } as unknown as FastifyBaseLogger,
    safeError: (_error, fallback) => fallback,
  });
  return { dispatch, claimOutbox, acknowledgeOutbox, failOutbox, sendPush, warn };
}

describe("outbox recovery dispatch", () => {
  it("drains multiple batches with a fixed bound and batched acknowledgements", async () => {
    const test = dispatcher();
    await test.dispatch();
    expect(test.claimOutbox).toHaveBeenCalledTimes(10);
    expect(test.sendPush).not.toHaveBeenCalled();
    expect(test.acknowledgeOutbox).toHaveBeenCalledTimes(10);
  });

  it("stops after a delivery failure so retries wait for another dispatch", async () => {
    const test = dispatcher(true);
    test.sendPush.mockRejectedValueOnce(new Error("provider unavailable"));
    await test.dispatch();
    expect(test.claimOutbox).toHaveBeenCalledOnce();
    expect(test.failOutbox).toHaveBeenCalledOnce();
    expect(test.acknowledgeOutbox).toHaveBeenCalledTimes(99);
    expect(test.acknowledgeOutbox).toHaveBeenNthCalledWith(1, "claim_test", [2]);
  });

  it("does not overlap dispatches and releases the guard after a database failure", async () => {
    const test = dispatcher();
    let rejectClaim!: (error: Error) => void;
    test.claimOutbox.mockImplementationOnce(() => new Promise((_resolve, reject) => { rejectClaim = reject; }));
    const pending = test.dispatch();
    await test.dispatch();
    expect(test.claimOutbox).toHaveBeenCalledOnce();
    rejectClaim(new Error("database unavailable"));
    await pending;
    expect(test.warn).toHaveBeenCalledOnce();
    test.claimOutbox.mockResolvedValueOnce([]);
    await test.dispatch();
    expect(test.claimOutbox).toHaveBeenCalledTimes(2);
  });
});
