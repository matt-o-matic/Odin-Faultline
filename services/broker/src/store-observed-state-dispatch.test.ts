import { describe, expect, it, vi } from "vitest";
import type { AgentInventory, AgentObservedState } from "@faultline/contracts";
import { ObservedStateStore } from "./store-observed-state.js";
import type { StoreContext } from "./store-context.js";

function fixture(type: "developer" | "monitor") {
  const agent = { id: `${type === "developer" ? "dev" : "mon"}_one`, organizationId: "org_test", type, status: "active" } as AgentInventory;
  const data = { agents: [{ ...agent }], observedStates: [], repositoryDesiredStates: [], commands: [], devices: [], deviceReleaseStates: [] };
  const context = {
    backend: { touchObservedState: vi.fn(async () => true) },
    mutate: vi.fn(async (operation: (value: typeof data) => unknown) => operation(data)),
    notifyDeveloperWorkAvailable: vi.fn(),
  };
  const heartbeat = (connection: "connected" | "reconnecting", observedAt: string): AgentObservedState => ({
    organizationId: agent.organizationId, agentId: agent.id, observedAt, activeCommands: [],
    connection: { state: connection, since: "2026-10-29T00:00:00.000Z", reconnects: 0 },
  });
  return { agent, context, heartbeat, store: new ObservedStateStore(context as unknown as StoreContext) };
}

describe("observed-state heartbeats and developer dispatch", () => {
  it("dispatches when a developer station's state changes, not on unchanged heartbeats", async () => {
    const f = fixture("developer");
    await f.store.updateObservedState(f.agent, f.heartbeat("connected", "2026-10-29T00:00:01.000Z"));
    await f.store.updateObservedState(f.agent, f.heartbeat("connected", "2026-10-29T00:00:21.000Z"));
    await f.store.updateObservedState(f.agent, f.heartbeat("connected", "2026-10-29T00:00:41.000Z"));
    expect(f.context.mutate).toHaveBeenCalledTimes(1);
    expect(f.context.backend.touchObservedState).toHaveBeenCalledTimes(2);
    expect(f.context.notifyDeveloperWorkAvailable).toHaveBeenCalledTimes(1);
    await f.store.updateObservedState(f.agent, f.heartbeat("reconnecting", "2026-10-29T00:01:01.000Z"));
    expect(f.context.mutate).toHaveBeenCalledTimes(2);
    expect(f.context.notifyDeveloperWorkAvailable).toHaveBeenCalledTimes(2);
  });

  it("never dispatches for monitor heartbeats, which dispatch does not read", async () => {
    const f = fixture("monitor");
    await f.store.updateObservedState(f.agent, f.heartbeat("connected", "2026-10-29T00:00:01.000Z"));
    await f.store.updateObservedState(f.agent, f.heartbeat("reconnecting", "2026-10-29T00:00:21.000Z"));
    await f.store.updateObservedState(f.agent, f.heartbeat("reconnecting", "2026-10-29T00:00:41.000Z"));
    expect(f.context.mutate).toHaveBeenCalledTimes(2);
    expect(f.context.notifyDeveloperWorkAvailable).not.toHaveBeenCalled();
  });
});
