import type { EngineAdapter } from "@faultline/contracts";
import { describe, expect, it, vi } from "vitest";
import {
  cancelActiveRun,
  type ActiveJob,
} from "./worker-support.js";

describe("active investigation cancellation", () => {
  it("continues interrupt recovery past the former cutoff while the engine is running", async () => {
    vi.useFakeTimers();
    const startedAt = Date.now();
    const controller = new AbortController();
    const interrupt = vi.fn(async () => {
      if (Date.now() - startedAt < 40_000) throw new Error("Engine reconnecting");
    });
    const active: ActiveJob = {
      controller, claimAttempt: 1, leaseExpiresAt: Date.now() + 60_000,
      engineTurn: true, engine: { interrupt } as unknown as EngineAdapter,
    };
    try {
      const result = cancelActiveRun(
        async () => Response.json({ cancellationAcceptedAt: new Date().toISOString() }),
        new Map([["job_cancel", active]]), "job_cancel",
      ).then((value) => ({ value }), (error: unknown) => ({ error }));
      await vi.advanceTimersByTimeAsync(45_000);
      expect(await result).toEqual({ value: true });
      expect(controller.signal.aborted).toBe(true);
      expect(interrupt.mock.calls.length).toBeGreaterThan(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("interrupts the provider turn before aborting the local pipeline", async () => {
    const order: string[] = [];
    const controller = new AbortController();
    controller.signal.addEventListener("abort", () => order.push("abort"));
    const interrupt = vi.fn(async () => { order.push("interrupt"); });
    const brokerRequest = vi.fn(async () => {
      order.push("accept");
      return Response.json({ cancellationAcceptedAt: new Date().toISOString() });
    });
    const active: ActiveJob = {
      controller,
      claimAttempt: 2,
      leaseExpiresAt: Date.now() + 45_000,
      engineTurn: true,
      engine: { interrupt } as unknown as EngineAdapter,
    };

    await expect(cancelActiveRun(
      brokerRequest,
      new Map([["job_cancel", active]]),
      "job_cancel",
    )).resolves.toBe(true);

    expect(order).toEqual(["accept", "interrupt", "abort"]);
    expect(interrupt).toHaveBeenCalledWith("job_cancel");
    expect(controller.signal.aborted).toBe(true);
  });
});
