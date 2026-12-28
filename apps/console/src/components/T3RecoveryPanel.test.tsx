// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentInventory, CommandRecord } from "@faultline/contracts";
import { fetchAgents } from "../api.js";
import { runT3Command } from "../t3-recovery.js";
import { T3RecoveryPanel } from "./T3RecoveryPanel.js";

vi.mock("../api.js", () => ({ fetchAgents: vi.fn() }));
vi.mock("../auth.js", () => ({ useAuth: () => ({ auth: { state: "authenticated", method: "local", user: {} } }) }));
vi.mock("../t3-recovery.js", async (importOriginal) => ({ ...await importOriginal<typeof import("../t3-recovery.js")>(), runT3Command: vi.fn(), encryptT3Token: vi.fn(), tokenSession: vi.fn() }));
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let container: HTMLDivElement;
let root: Root;
const agent = { id: "agent", displayName: "Mac", status: "active", capabilities: [{ id: "engine.t3.auth-recovery", version: 1 }] } as AgentInventory;
beforeEach(() => {
  container = document.createElement("div"); document.body.append(container); root = createRoot(container);
  vi.mocked(fetchAgents).mockResolvedValue({ agents: [agent], observedStates: [] });
});
afterEach(() => { act(() => root.unmount()); container.remove(); vi.clearAllMocks(); });
async function mount(onRecovered = vi.fn()) {
  await act(async () => root.render(<T3RecoveryPanel agentId="agent" displayName="Mac" onRecovered={onRecovered} />));
  return onRecovered;
}
function button(label: string) {
  return [...container.querySelectorAll("button")].find((item) => item.textContent === label)!;
}

describe("T3 recovery panel", () => {
  it("requires an agent upgrade before offering commands to an older Device", async () => {
    vi.mocked(fetchAgents).mockResolvedValue({ agents: [{ ...agent, capabilities: [] }], observedStates: [] });
    await mount();
    expect(container.textContent).toContain("Agent upgrade needed");
    expect(container.querySelector("button")).toBeNull();
    expect(runT3Command).not.toHaveBeenCalled();
  });

  it("keeps a queued command pending, prevents duplicate requests, then refreshes after verification", async () => {
    let finish!: (value: CommandRecord) => void;
    vi.mocked(runT3Command).mockImplementation((_agent, _payload, _signal, progress) => {
      progress("Queued. Waiting for the Device…");
      return new Promise((resolve) => { finish = resolve; });
    });
    const onRecovered = await mount();
    await act(async () => button("Verify connection").click());
    expect(container.textContent).not.toContain("Queued. Waiting");
    expect(button("Verify connection").disabled).toBe(true);
    expect(container.textContent).not.toContain("T3 connected");
    expect(onRecovered).not.toHaveBeenCalled();
    await act(async () => button("Verify connection").click());
    expect(runT3Command).toHaveBeenCalledTimes(1);
    await act(async () => finish({ state: "succeeded" } as CommandRecord));
    expect(onRecovered).toHaveBeenCalledTimes(1);
    expect(container.textContent).toContain("T3 authenticated. No models are available yet.");
  });

  it("never reports a rejected credential as connected or displays arbitrary error content", async () => {
    vi.mocked(runT3Command).mockRejectedValue(new Error("private-test-token rejected"));
    const onRecovered = await mount();
    await act(async () => button("Verify connection").click());
    expect(container.textContent).toContain("T3 recovery did not complete");
    expect(container.textContent).not.toContain("private-test-token");
    expect(container.textContent).not.toContain("T3 connected");
    expect(onRecovered).not.toHaveBeenCalled();
  });

  it("reports connected only after fresh models have been read", async () => {
    vi.mocked(runT3Command).mockResolvedValue({ state: "succeeded" } as CommandRecord);
    await mount();
    vi.mocked(fetchAgents).mockResolvedValue({ agents: [agent], observedStates: [{ agentId: "agent",
      engineRouting: { catalogs: [{ adapterId: "t3", availability: "available", models: [{ available: true }] }] },
    }] } as unknown as Awaited<ReturnType<typeof fetchAgents>>);
    await act(async () => button("Verify connection").click());
    expect(container.textContent).toContain("T3 connected. Device status and models refreshed.");
  });

  it("distinguishes a page refresh failure from failed authentication", async () => {
    vi.mocked(runT3Command).mockResolvedValue({ state: "succeeded" } as CommandRecord);
    await mount(vi.fn().mockRejectedValue(new Error("network error")));
    await act(async () => button("Verify connection").click());
    expect(container.textContent).toContain("T3 authenticated, but the page could not refresh.");
    expect(container.textContent).not.toContain("T3 connected");
  });

  it("aborts the pending poll on unmount", async () => {
    vi.mocked(runT3Command).mockImplementation(() => new Promise(() => undefined));
    await mount();
    await act(async () => button("Reconnect automatically").click());
    const signal = vi.mocked(runT3Command).mock.calls[0]![2];
    await act(async () => root.render(null));
    expect(signal.aborted).toBe(true);
  });
});
