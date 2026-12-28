import { describe, expect, it, vi } from "vitest";
import { RefreshGate } from "./refresh-gate.js";

describe("RefreshGate", () => {
  it("coalesces concurrent refresh attempts into one request", async () => {
    const gate = new RefreshGate();
    let resolveOperation!: () => void;
    const operation = vi.fn(() => new Promise<void>((resolve) => {
      resolveOperation = resolve;
    }));

    const first = gate.run("automatic", operation);
    const second = gate.run("automatic", operation);

    expect(operation).toHaveBeenCalledTimes(1);
    expect(gate.running).toBe(true);
    resolveOperation();
    await expect(Promise.all([first, second])).resolves.toEqual([true, true]);
    expect(gate.running).toBe(false);
  });

  it("honors retry-after before another automatic refresh", async () => {
    let now = 1_000;
    const gate = new RefreshGate(() => now);
    const failure = Object.assign(new Error("Request rate limit exceeded"), {
      retryAfterMilliseconds: 3_000,
    });
    const failedOperation = vi.fn().mockRejectedValue(failure);

    await expect(gate.run("automatic", failedOperation)).rejects.toBe(failure);
    const recovery = vi.fn().mockResolvedValue(undefined);
    await expect(gate.run("automatic", recovery)).resolves.toBe(false);
    expect(recovery).not.toHaveBeenCalled();

    now = 4_000;
    await expect(gate.run("automatic", recovery)).resolves.toBe(true);
    expect(failedOperation).toHaveBeenCalledTimes(1);
    expect(recovery).toHaveBeenCalledTimes(1);
  });

  it("allows a manual refresh to bypass automatic backoff", async () => {
    const gate = new RefreshGate(() => 1_000);
    const failure = new Error("The broker is unavailable");

    await expect(
      gate.run("automatic", () => Promise.reject(failure)),
    ).rejects.toBe(failure);
    const suppressedAutomatic = vi.fn().mockResolvedValue(undefined);
    await expect(
      gate.run("automatic", suppressedAutomatic),
    ).resolves.toBe(false);
    expect(suppressedAutomatic).not.toHaveBeenCalled();

    const recovery = vi.fn().mockResolvedValue(undefined);
    await expect(gate.run("manual", recovery)).resolves.toBe(true);
    expect(recovery).toHaveBeenCalledTimes(1);
  });
});
