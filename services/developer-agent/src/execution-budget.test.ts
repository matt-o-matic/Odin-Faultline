import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ExecutionLimitExceeded,
  InvestigationExecutionBudget,
} from "./execution-budget.js";

afterEach(() => vi.useRealTimers());

describe("InvestigationExecutionBudget", () => {
  it("does not charge time spent waiting for human approval", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-07-27T12:00:00.000Z"));
    const controller = new AbortController();
    const budget = new InvestigationExecutionBudget(controller, 2);
    budget.start();

    await vi.advanceTimersByTimeAsync(60_000);
    let approve: (() => void) | undefined;
    const approval = budget.withoutCharging(() => new Promise<void>(
      (resolve) => { approve = resolve; },
    ));
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(controller.signal.aborted).toBe(false);

    approve?.();
    await approval;
    await vi.advanceTimersByTimeAsync(59_999);
    expect(controller.signal.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(controller.signal.reason).toBeInstanceOf(ExecutionLimitExceeded);
  });
});
