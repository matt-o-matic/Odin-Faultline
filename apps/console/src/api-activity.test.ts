import { afterEach, describe, expect, it, vi } from "vitest";
import { apiActivity, waitForApiPoll, withApiActivity, type WorkingMode } from "./api-activity.js";
import { ConsoleBrokerClient } from "./console-broker-client.js";

function pending(mode: WorkingMode = "default") {
  let finish!: () => void;
  const promise = withApiActivity(() => new Promise<void>((resolve) => { finish = resolve; }), { workingMode: mode });
  return { finish, promise };
}

afterEach(() => {
  expect(apiActivity.getSnapshot()).toEqual({ count: 0, blocking: false, visible: false });
  vi.useRealTimers();
});

describe("shared API activity", () => {
  it("keeps feedback until all concurrent calls settle, regardless of completion order", async () => {
    const first = pending(), second = pending();
    first.finish(); await first.promise;
    expect(apiActivity.getSnapshot()).toEqual({ count: 1, blocking: false, visible: true });
    second.finish(); await second.promise;
  });

  it("escalates a continuous default batch after five seconds and stays blocking until it drains", async () => {
    vi.useFakeTimers();
    const first = pending();
    await vi.advanceTimersByTimeAsync(4_000);
    const second = pending();
    first.finish(); await first.promise;
    expect(apiActivity.getSnapshot().blocking).toBe(false);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(apiActivity.getSnapshot().blocking).toBe(true);
    second.finish(); await second.promise;
    const fresh = pending();
    expect(apiActivity.getSnapshot().blocking).toBe(false);
    fresh.finish(); await fresh.promise;
  });

  it("uses the highest outstanding mode, then falls back to passive feedback", async () => {
    vi.useFakeTimers();
    const passive = pending("passive"), normal = pending(), blocking = pending("blocking");
    expect(apiActivity.getSnapshot().blocking).toBe(true);
    blocking.finish(); await blocking.promise;
    expect(apiActivity.getSnapshot().blocking).toBe(false);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(apiActivity.getSnapshot().blocking).toBe(true);
    normal.finish(); await normal.promise;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(apiActivity.getSnapshot()).toEqual({ count: 1, blocking: false, visible: true });
    passive.finish(); await passive.promise;
  });

  it("cancels a multi-request operation between polls without starting another request", async () => {
    let nextRequest = false;
    const work = withApiActivity(async (signal) => {
      await waitForApiPoll(signal);
      nextRequest = true;
    });
    const cancelled = expect(work).rejects.toMatchObject({ name: "AbortError" });
    apiActivity.cancel();
    await cancelled;
    expect(nextRequest).toBe(false);
  });

  it("inherits passive mode and cancellation through explicit request signals", async () => {
    vi.useFakeTimers();
    const controller = new AbortController();
    const work = withApiActivity((signal) => withApiActivity(
      (child) => waitForApiPoll(child, 60_000), { signal },
    ), { workingMode: "passive", signal: controller.signal });
    const cancelled = expect(work).rejects.toMatchObject({ name: "AbortError" });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(apiActivity.getSnapshot()).toEqual({ count: 2, blocking: false, visible: true });
    apiActivity.cancel();
    expect(controller.signal.aborted).toBe(false);
    controller.abort();
    await cancelled;
  });

  it("tracks convenience APIs through response-body decoding and cleans up failures", async () => {
    let decode!: (value: unknown) => void;
    const client = new ConsoleBrokerClient({ baseUrl: "https://faultline.test", fetch: vi.fn(async () => ({
      ok: true, status: 200,
      json: () => new Promise((resolve) => { decode = resolve; }),
    })) as unknown as typeof fetch });
    const work = client.devices();
    await Promise.resolve(); await Promise.resolve();
    expect(apiActivity.getSnapshot().count).toBe(1);
    decode([]);
    await expect(work).resolves.toEqual([]);
    await expect(withApiActivity(async () => { throw new Error("Network unavailable"); })).rejects.toThrow("Network unavailable");
  });

  it("aborts the real request signal and does not clear feedback before the request settles", async () => {
    let signal!: AbortSignal, finish!: () => void;
    const client = new ConsoleBrokerClient({ baseUrl: "https://faultline.test", fetch: vi.fn(async (_url, init) => {
      signal = init!.signal!;
      await new Promise<void>((resolve) => { finish = resolve; });
      signal.throwIfAborted();
      return new Response("{}");
    }) });
    const work = client.request("/api/example", { workingMode: "blocking" });
    const cancelled = expect(work).rejects.toMatchObject({ name: "AbortError" });
    await Promise.resolve(); await Promise.resolve();
    apiActivity.cancel();
    expect(signal.aborted).toBe(true);
    expect(apiActivity.getSnapshot()).toEqual({ count: 1, blocking: true, visible: true });
    finish(); await cancelled;
  });
});
