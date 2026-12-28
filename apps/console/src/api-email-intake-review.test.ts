// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";
import { watchEmailReclassification } from "./api-email-intake-review.js";
import { fetchEmailIntakeDetail } from "./api.js";

class FakeEventSource {
  static current?: FakeEventSource;
  readonly listeners = new Map<string, Set<EventListener>>();
  closed = false;

  constructor(readonly url: string) {
    FakeEventSource.current = this;
  }

  addEventListener(name: string, listener: EventListener): void {
    const listeners = this.listeners.get(name) ?? new Set<EventListener>();
    listeners.add(listener);
    this.listeners.set(name, listeners);
  }

  removeEventListener(name: string, listener: EventListener): void {
    this.listeners.get(name)?.delete(listener);
  }

  emit(name: string, data: string): void {
    for (const listener of this.listeners.get(name) ?? [])
      listener({ data } as MessageEvent<string>);
  }

  close(): void { this.closed = true; }
}

vi.mock("./api.js", () => ({
  request: vi.fn(),
  fetchEmailIntakeDetail: vi.fn(),
}));

describe("email intake event stream", () => {
  beforeEach(() => {
    FakeEventSource.current = undefined;
    vi.clearAllMocks();
    vi.stubGlobal("EventSource", FakeEventSource);
  });

  it("refreshes only the changed intake and closes after completion", async () => {
    vi.mocked(fetchEmailIntakeDetail)
      .mockResolvedValueOnce({ intake: { reclassification: { status: "running" } } } as any)
      .mockResolvedValueOnce({ intake: { reclassification: { status: "succeeded" } } } as any);
    const updates = vi.fn();

    watchEmailReclassification("email_intake_target", updates, vi.fn());
    const stream = FakeEventSource.current!;
    expect(stream.url).toBe("/api/v1/stream");
    stream.emit("email-intake.updated", JSON.stringify({ entityId: "email_intake_other" }));
    await Promise.resolve();
    expect(fetchEmailIntakeDetail).not.toHaveBeenCalled();

    stream.emit("stream.connected", "{}");
    await vi.waitFor(() => expect(updates).toHaveBeenCalledTimes(1));
    stream.emit("email-intake.updated", JSON.stringify({ entityId: "email_intake_target" }));
    await vi.waitFor(() => expect(updates).toHaveBeenCalledTimes(2));

    expect(fetchEmailIntakeDetail).toHaveBeenCalledTimes(2);
    expect(stream.closed).toBe(true);
  });
});
