// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { describe, expect, it, vi } from "vitest";
import { ScopedRuns } from "./ScopedRuns.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const stubs = vi.hoisted(() => ({ fetchRuns: vi.fn(), listeners: new Set<(name: string, event?: unknown) => void>() }));
vi.mock("../../api.js", () => ({ fetchRuns: stubs.fetchRuns }));
vi.mock("../../system.js", () => ({ useSystem: () => ({ revisions: { runs: 0 }, subscribeChanges: (listener: (name: string, event?: unknown) => void) => {
  stubs.listeners.add(listener);
  return () => stubs.listeners.delete(listener);
} }) }));
vi.mock("./RunListPanel.js", () => ({ RunListPanel: ({ data, loading }: { data: { items: Array<{ id: string }> }; loading: boolean }) => <div>{loading ? "Loading" : data.items.map((item) => item.id).join(",")}</div> }));

describe("scoped runs", () => {
  it("loads the latest workspace filter after an older in-flight request and does not display its rows", async () => {
    let finishOld!: (value: unknown) => void;
    stubs.fetchRuns.mockReturnValueOnce(new Promise((resolve) => { finishOld = resolve; }));
    stubs.fetchRuns.mockResolvedValueOnce({ items: [{ id: "retained-result" }], page: 1, pageSize: 12, total: 1 });
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    await act(async () => root.render(<MemoryRouter><ScopedRuns developerId="dev_one" /></MemoryRouter>));
    const select = container.querySelector("select")!;
    await act(async () => { select.value = "retained"; select.dispatchEvent(new Event("change", { bubbles: true })); });
    await act(async () => { finishOld({ items: [{ id: "obsolete-result" }], page: 1, pageSize: 12, total: 1 }); });
    expect(stubs.fetchRuns).toHaveBeenCalledTimes(2);
    expect(stubs.fetchRuns.mock.calls[1]?.[0]).toMatchObject({ developerId: "dev_one", workspace: "retained", page: 1 });
    expect(container.textContent).toContain("retained-result");
    expect(container.textContent).not.toContain("obsolete-result");
    await act(async () => root.unmount());
    container.remove();
  });

  it("reloads a repository's runs only for its own events and keeps rows on screen meanwhile", async () => {
    vi.useFakeTimers();
    stubs.fetchRuns.mockReset();
    stubs.fetchRuns.mockResolvedValue({ items: [{ id: "job_shown" }], page: 1, pageSize: 12, total: 1 });
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    await act(async () => root.render(<MemoryRouter><ScopedRuns repositoryId="example/app" /></MemoryRouter>));
    expect(stubs.fetchRuns).toHaveBeenCalledTimes(1);
    const emit = async (name: string, entityId: string, payload: Record<string, unknown> = {}) => act(async () => {
      for (const listener of stubs.listeners) listener(name, { id: "evt_local_x", organizationId: "org", event: name, entityId, occurredAt: "2026-10-06T12:00:00Z", payload });
      await vi.advanceTimersByTimeAsync(600);
    });
    await emit("job.updated", "job_other", { repositorySlug: "example/other" });
    await emit("agent.observed", "dev_mac");
    expect(stubs.fetchRuns).toHaveBeenCalledTimes(1);
    let finish!: (value: unknown) => void;
    stubs.fetchRuns.mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
    await emit("job.queued", "job_new", { repositorySlug: "example/app" });
    expect(stubs.fetchRuns).toHaveBeenCalledTimes(2);
    expect(container.textContent).toContain("job_shown");
    await act(async () => finish({ items: [{ id: "job_new" }, { id: "job_shown" }], page: 1, pageSize: 12, total: 2 }));
    expect(container.textContent).toContain("job_new,job_shown");
    await act(async () => root.unmount());
    container.remove();
    vi.useRealTimers();
  });
});
