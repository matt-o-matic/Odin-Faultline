// @vitest-environment jsdom
import type { RealtimeEventEnvelope } from "@faultline/contracts";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { affectsEntity, useEntityRevision } from "./entity-revision.js";
import { useRevisionRefresh } from "./revision-refresh.js";
import { SystemProvider } from "./system.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const stream = vi.hoisted(() => ({
  changed: undefined as ((name: string, event?: RealtimeEventEnvelope) => void) | undefined,
  connected: undefined as ((connected: boolean) => void) | undefined,
  close: vi.fn(),
}));
vi.mock("./api.js", () => ({
  fetchSystemHealth: vi.fn(async () => ({})),
  openSystemStream: (changed: typeof stream.changed, connected: typeof stream.connected) => {
    stream.changed = changed;
    stream.connected = connected;
    return stream.close;
  },
}));
afterEach(() => vi.useRealTimers());

function event(name: string, entityId: string, payload: Record<string, unknown> = {}): RealtimeEventEnvelope {
  return { id: "evt_pg_1", organizationId: "org_test", event: name, entityId,
    occurredAt: "2026-09-25T12:00:00.000Z", payload };
}

it("matches the selected incident, its shared investigation, and relevant control changes", () => {
  const selection = { incidentId: "inc_child", runId: "job_primary", agentId: "agent_owner" };
  for (const changed of [
    event("incident.updated", "inc_child"),
    event("triage.updated", "triage_selected", { incidentId: "inc_child" }),
    event("job.updated", "job_primary", { incidentId: "inc_primary" }),
    event("job.queued", "job_new", { incidentId: "inc_child" }),
    event("approval.updated", "approval_selected", { jobId: "job_primary" }),
    event("agent.updated", "agent_owner"),
  ]) expect(affectsEntity(selection, changed.event, changed)).toBe(true);
  for (const changed of [
    event("incident.updated", "inc_other"),
    event("job.updated", "job_other", { incidentId: "inc_other" }),
    event("agent.updated", "agent_other"),
    event("command.updated", "command_other", { jobId: "job_other" }),
  ]) expect(affectsEntity(selection, changed.event, changed)).toBe(false);
  expect(affectsEntity(selection, "stream.reset")).toBe(true);
  expect(affectsEntity(selection, "configuration.updated")).toBe(true);
  expect(affectsEntity({}, "stream.reset")).toBe(false);
});

it("ignores unrelated event bursts, coalesces selected changes, and does not poll", async () => {
  vi.useFakeTimers();
  const refresh = vi.fn(async () => {});
  function Detail() {
    const revision = useEntityRevision({ incidentId: "inc_selected" });
    useRevisionRefresh(revision, refresh, { minimumIntervalMilliseconds: 2_000 });
    return null;
  }
  const container = document.createElement("div");
  const root = createRoot(container);
  try {
    await act(async () => root.render(<SystemProvider><Detail /></SystemProvider>));
    await act(async () => stream.connected?.(true));
    expect(refresh).toHaveBeenCalledTimes(1);
    await act(async () => {
      for (let index = 0; index < 200; index++) {
        stream.changed?.("incident.updated", event("incident.updated", `inc_other_${index}`));
        stream.changed?.("job.updated", event("job.updated", `job_other_${index}`, { incidentId: "inc_other" }));
      }
    });
    await act(async () => vi.advanceTimersByTimeAsync(5_000));
    expect(refresh).toHaveBeenCalledTimes(1);
    await act(async () => {
      stream.changed?.("incident.updated", event("incident.updated", "inc_selected"));
      stream.changed?.("job.updated", event("job.updated", "job_selected", { incidentId: "inc_selected" }));
    });
    await act(async () => vi.advanceTimersByTimeAsync(2_000));
    expect(refresh).toHaveBeenCalledTimes(2);
    await act(async () => vi.advanceTimersByTimeAsync(600_000));
    expect(refresh).toHaveBeenCalledTimes(2);
    await act(async () => stream.changed?.("stream.reset"));
    await act(async () => vi.advanceTimersByTimeAsync(2_000));
    expect(refresh).toHaveBeenCalledTimes(3);
  } finally {
    await act(async () => root.unmount());
  }
  expect(stream.close).toHaveBeenCalled();
});
