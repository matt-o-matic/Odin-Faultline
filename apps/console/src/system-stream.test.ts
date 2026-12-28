import { afterEach, describe, expect, it, vi } from "vitest";
import { openSystemStream, openT3Sync } from "./api.js";
import { jobStateChanged, revisionScopesForEvent } from "./system.js";

class FakeEventSource {
  static current?: FakeEventSource;

  onopen: ((event: Event) => void) | null = null;
  onerror: ((event: Event) => void) | null = null;
  readonly listeners = new Map<string, EventListener>();
  closed = false;

  constructor(readonly url: string | URL) {
    FakeEventSource.current = this;
  }

  addEventListener(type: string, listener: EventListener): void {
    this.listeners.set(type, listener);
  }

  removeEventListener(type: string, listener: EventListener): void {
    if (this.listeners.get(type) === listener) this.listeners.delete(type);
  }

  close(): void {
    this.closed = true;
  }

  emit(type: string, data = ""): void {
    this.listeners.get(type)?.({ type, data } as unknown as MessageEvent);
  }
}

afterEach(() => {
  vi.unstubAllGlobals();
  FakeEventSource.current = undefined;
});

describe("openSystemStream", () => {
  it("passes the changed entity to detail subscribers", () => {
    vi.stubGlobal("EventSource", FakeEventSource);
    const onChange = vi.fn();
    const close = openSystemStream(onChange, vi.fn());
    const event = { id: "evt_pg_20", organizationId: "org_test", entityId: "job_selected",
      event: "job.updated", occurredAt: "2026-09-25T12:00:00.000Z", payload: { incidentId: "inc_selected" } };
    FakeEventSource.current!.emit("job.updated", JSON.stringify(event));
    expect(onChange).toHaveBeenCalledWith("job.updated", event);
    close();
  });
  it("receives attention snapshots without creating domain refreshes or losing the stream cursor", () => {
    vi.stubGlobal("EventSource", FakeEventSource);
    const onChange = vi.fn();
    const onAttention = vi.fn();
    const close = openSystemStream(onChange, vi.fn(), onAttention);
    const stream = FakeEventSource.current!;
    stream.emit("attention.updated", JSON.stringify({ total: 3, operatorHolds: 1 }));
    expect(onAttention).toHaveBeenLastCalledWith({ total: 3, operatorHolds: 1 });
    stream.emit("attention.updated", JSON.stringify({ total: 0, operatorHolds: 0 }));
    expect(onAttention).toHaveBeenLastCalledWith({ total: 0, operatorHolds: 0 });
    for (const invalid of ["broken", "null", '{"total":-1,"operatorHolds":0}', '{"total":0,"operatorHolds":1}']) stream.emit("attention.updated", invalid);
    expect(onAttention).toHaveBeenCalledTimes(2);
    expect(onChange).not.toHaveBeenCalled();
    close();
  });
  it("does not turn an ordinary connection event into a data refresh", () => {
    vi.stubGlobal("EventSource", FakeEventSource);
    const onChange = vi.fn();
    const onConnection = vi.fn();

    const close = openSystemStream(onChange, onConnection);
    const stream = FakeEventSource.current!;
    expect(stream.url).toBe("/api/v1/stream");

    stream.emit("stream.connected", JSON.stringify({
      connectedAt: new Date().toISOString(),
      replayed: 0,
      resetRequired: false,
    }));
    expect(onChange).not.toHaveBeenCalled();

    stream.emit("stream.connected", JSON.stringify({
      connectedAt: new Date().toISOString(),
      replayed: 0,
      resetRequired: true,
    }));
    stream.emit("device.updated");
    expect(onChange).toHaveBeenCalledTimes(2);
    expect(onChange).toHaveBeenNthCalledWith(1, "stream.reset");
    expect(onChange).toHaveBeenNthCalledWith(2, "device.updated");

    close();
    expect(stream.closed).toBe(true);
  });

  it("targets revisions to the screens affected by each stream event", () => {
    expect(revisionScopesForEvent("agent.session-updated"))
      .toEqual(["devices", "runs"]);
    expect(revisionScopesForEvent("agent.observed"))
      .toEqual(["devices", "runs"]);
    expect(revisionScopesForEvent("command.updated"))
      .toEqual(["activity", "runs"]);
    expect(revisionScopesForEvent("incident.updated"))
      .toEqual(["incidents"]);
    expect(revisionScopesForEvent("configuration.updated"))
      .toEqual(["activity", "devices", "repositories", "sources"]);
    expect(revisionScopesForEvent("stream.reset"))
      .toEqual([
        "activity",
        "approvals",
        "devices",
        "incidents",
        "repositories",
        "runs",
        "runStates",
        "sources",
      ]);
  });

  it("reports a run state change once and ignores progress within the same state", () => {
    const known = new Map<string, string>();
    const jobEvent = (state: string, entityId = "job_one") => ({
      id: "evt_pg_1", organizationId: "org_test", entityId, event: "job.updated",
      occurredAt: "2026-09-25T12:00:00.000Z", payload: { state },
    });
    expect(jobStateChanged(known, "job.updated", jobEvent("running-engine"))).toBe(true);
    expect(jobStateChanged(known, "job.updated", jobEvent("running-engine"))).toBe(false);
    expect(jobStateChanged(known, "job.updated", jobEvent("running-engine", "job_two"))).toBe(true);
    expect(jobStateChanged(known, "job.updated", jobEvent("verifying"))).toBe(true);
    expect(jobStateChanged(known, "job.updated")).toBe(true);
    expect(jobStateChanged(known, "incident.updated", jobEvent("verifying"))).toBe(false);
  });
});

describe("openT3Sync", () => {
  it("accepts broker presence identities and rejects malformed records", () => {
    vi.stubGlobal("EventSource", FakeEventSource);
    const onPresence = vi.fn();
    const close = openT3Sync("job_fixture", vi.fn(), onPresence);
    const viewers = [{ actor: "oidc:test:operator", expiresAt: "2026-09-09T12:00:30.000Z" }];
    FakeEventSource.current!.emit("sync.presence", JSON.stringify([...viewers, { viewerId: "connection-only" }]));
    expect(onPresence).toHaveBeenLastCalledWith(viewers);
    FakeEventSource.current!.emit("sync.presence", "broken");
    expect(onPresence).toHaveBeenLastCalledWith([]);
    close();
  });

  it("holds one viewer presence stream until the run page closes", () => {
    vi.stubGlobal("EventSource", FakeEventSource);
    const onConnection = vi.fn();

    const close = openT3Sync("job_fixture", onConnection);
    const stream = FakeEventSource.current!;
    expect(String(stream.url)).toMatch(
      /^\/api\/v1\/jobs\/job_fixture\/t3-sync\?viewerId=view_[A-Za-z0-9_-]{16,}$/,
    );
    expect(onConnection).toHaveBeenCalledWith("connecting");

    stream.emit("sync.connected");
    expect(onConnection).toHaveBeenLastCalledWith("connected");
    stream.onerror?.(new Event("error"));
    expect(onConnection).toHaveBeenLastCalledWith("offline");

    close();
    expect(stream.closed).toBe(true);
  });
});
