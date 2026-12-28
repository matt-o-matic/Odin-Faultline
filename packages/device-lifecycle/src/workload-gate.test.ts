import { describe, expect, it, vi } from "vitest";
import { DecommissionWorkloadGate } from "./workload-gate.js";

describe("DecommissionWorkloadGate", () => {
  it("blocks new work until the matching request is cancelled", async () => {
    const onPause = vi.fn();
    const onResume = vi.fn();
    const gate = new DecommissionWorkloadGate({
      activeOperations: () => 2,
      flush: () => undefined,
      abortActiveOperations: () => undefined,
      onPause,
      onResume,
    });
    await gate.pauseNewWork("dcm_one");
    expect(gate.acceptingNewWork()).toBe(false);
    expect(await gate.activeOperations()).toBe(2);
    await expect(gate.pauseNewWork("dcm_two")).rejects.toThrow(/different/i);
    await gate.resumeWork("dcm_other");
    expect(gate.acceptingNewWork()).toBe(false);
    await gate.resumeWork("dcm_one");
    expect(gate.acceptingNewWork()).toBe(true);
    expect(onPause).toHaveBeenCalledWith("dcm_one");
    expect(onResume).toHaveBeenCalledWith("dcm_one");
  });
});
