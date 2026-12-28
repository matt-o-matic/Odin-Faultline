// @vitest-environment jsdom
import { act, useState } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { RunRecord } from "../../api.js";
import type { WorkspaceCleanupResult } from "./WorkspaceCleanupResults.js";
import { RunListPanel } from "./RunListPanel.js";
import { runBannerFixtureStates } from "./run-banner-fixtures.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const stubs = vi.hoisted(() => ({ cleanup: vi.fn(), fetchRuns: vi.fn(async () => ({ items: [] as RunRecord[], total: 0, page: 1, pageSize: 100 })), revision: 0, roles: ["tenant-admin"] }));
vi.mock("../../api.js", async (original) => ({ ...await original<typeof import("../../api.js")>(), cleanupRunWorkspace: stubs.cleanup, fetchRuns: stubs.fetchRuns }));
vi.mock("../../auth.js", () => ({ useAuth: () => ({ auth: { state: "authenticated", user: { roles: stubs.roles } } }) }));
vi.mock("../../system.js", () => ({ useSystem: () => ({ revisions: { runs: stubs.revision } }) }));
vi.mock("../../theme.js", () => ({ useTheme: () => ({ resolved: "light" }) }));
afterEach(() => { vi.useRealTimers(); stubs.revision = 0; stubs.cleanup.mockReset(); stubs.fetchRuns.mockResolvedValue({ items: [], total: 0, page: 1, pageSize: 100 }); stubs.roles = ["tenant-admin"]; document.body.innerHTML = ""; });

function run(id: string, state: RunRecord["state"] = "complete"): RunRecord {
  return { ...runBannerFixtureStates[0]!.detail.job, id, state,
    engineWorkspace: { status: "retained", stationId: "dev_fixture", retainedAt: new Date().toISOString() },
    incident: { id: `inc_${id}`, title: id, service: "Synthetic service", severity: "error" } };
}

function Panel(props: Omit<Parameters<typeof RunListPanel>[0], "cleanupResults" | "onCleanupResults" | "cleanupResultsOpen" | "onCleanupResultsOpen">) {
  const [results, setResults] = useState<WorkspaceCleanupResult[]>([]);
  const [open, setOpen] = useState(false);
  return <RunListPanel {...props} cleanupResults={results} onCleanupResults={setResults} cleanupResultsOpen={open} onCleanupResultsOpen={setOpen} />;
}

describe("bulk run workspace cleanup", () => {
  it("notifies about off-page cleanup after the results dialog is closed", async () => {
    const { WorkspaceCleanupResults } = await import("./WorkspaceCleanupResults.js");
    const pending = run("job_offpage");
    pending.engineWorkspace!.status = "cleanup-pending";
    stubs.fetchRuns.mockResolvedValue({ items: [pending], total: 1, page: 1, pageSize: 100 });
    const container = document.createElement("div"); document.body.append(container);
    const root = createRoot(container);
    const onNotice = vi.fn();
    function Results({ open }: { open: boolean }) {
      const [results, setResults] = useState<WorkspaceCleanupResult[]>([{ run: pending, status: "waiting" }]);
      return <WorkspaceCleanupResults results={results} onResults={setResults} onRetry={vi.fn()} busy={false} open={open} onClose={vi.fn()} onNotice={onNotice} />;
    }
    await act(async () => root.render(<Results open />));
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain("1 awaiting confirmation");
    expect(container.textContent).not.toContain("awaiting confirmation");
    expect(stubs.fetchRuns).toHaveBeenCalledWith(expect.objectContaining({ ids: ["job_offpage"], archived: "include" }), { workingMode: "passive" });
    stubs.fetchRuns.mockResolvedValue({ items: [{ ...pending, engineWorkspace: { ...pending.engineWorkspace!, status: "removed" } }], total: 1, page: 1, pageSize: 100 });
    vi.useFakeTimers(); stubs.revision = 1;
    await act(async () => root.render(<Results open={false} />));
    await act(async () => vi.advanceTimersByTimeAsync(600));
    expect(onNotice).toHaveBeenCalledWith("Worktree deletion: 1 removed · 0 awaiting confirmation · 0 failed");
    await act(async () => root.render(<Results open />));
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain("1 removed · 0 awaiting confirmation");
    await act(async () => root.unmount());
  });
  it("keeps selections across pages, skips active runs, and retries only failed requests", async () => {
    const container = document.createElement("div"); document.body.append(container);
    const root = createRoot(container);
    const onOpen = vi.fn(); const onRefresh = vi.fn(async () => {}); const onNotice = vi.fn();
    const render = async (items: RunRecord[], page: number) => act(async () => root.render(
      <Panel data={{ items, page, pageSize: 2, total: 4 }} page={page} loading={false}
        onOpen={onOpen} onRefresh={onRefresh} onNotice={onNotice} onPage={vi.fn()} sort="newest" onSort={vi.fn()} />,
    ));
    await render([run("job_one"), run("job_active", "running-engine")], 1);
    expect(container.querySelector<HTMLInputElement>('[aria-label="Select worktree for job_active"]')?.disabled).toBe(true);
    await act(async () => container.querySelector<HTMLInputElement>('[aria-label="Select all eligible runs on this page"]')!.click());
    expect(onOpen).not.toHaveBeenCalled();
    await render([run("job_two")], 2);
    await act(async () => container.querySelector<HTMLInputElement>('[aria-label="Select worktree for job_two"]')!.click());
    expect(container.textContent).toContain("2 selected");
    const button = (label: string, scope: ParentNode = document) => [...scope.querySelectorAll<HTMLButtonElement>("button")].find((value) => value.textContent?.trim() === label)!;
    await act(async () => button("Delete worktrees", container).click());
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain("Delete 2 worktrees?");
    stubs.cleanup.mockResolvedValueOnce({ accepted: true }).mockRejectedValueOnce(new Error("Station unavailable"));
    await act(async () => button("Delete worktrees", document.querySelector('[role="dialog"]')!).click());
    expect(stubs.cleanup.mock.calls.map(([id]) => id)).toEqual(["job_one", "job_two"]);
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain("Station unavailable");
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain("1 awaiting confirmation · 1 failed");
    expect(container.textContent).not.toContain("Station unavailable");
    expect(document.querySelector('[role="img"][aria-label="Waiting for station confirmation"] svg.spin')).not.toBeNull();
    expect(document.querySelector('[role="img"][aria-label="Failed"]')).not.toBeNull();
    expect(document.querySelector('[role="dialog"]')?.textContent).not.toContain("Waiting for station confirmation");
    expect(document.querySelector('.workspace-cleanup-error')?.textContent).toBe("Station unavailable");
    stubs.cleanup.mockResolvedValueOnce({ accepted: true });
    await act(async () => button("Retry failed").click());
    const retryDialog = [...document.querySelectorAll('[role="dialog"]')].find((dialog) => dialog.textContent?.includes("Delete 1 worktree?"));
    expect(retryDialog).toBeDefined();
    await act(async () => button("Delete worktrees", retryDialog!).click());
    expect(stubs.cleanup.mock.calls.map(([id]) => id)).toEqual(["job_one", "job_two", "job_two"]);
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain("2 awaiting confirmation");
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain("0 removed");
    await act(async () => root.unmount());
  });

  it("does not offer selection to a viewer", async () => {
    stubs.roles = ["viewer"];
    const container = document.createElement("div"); document.body.append(container);
    const root = createRoot(container);
    await act(async () => root.render(<Panel data={{ items: [run("job_one")], page: 1, pageSize: 12, total: 1 }}
      page={1} loading={false} onOpen={vi.fn()} onRefresh={vi.fn()} onNotice={vi.fn()} onPage={vi.fn()} sort="newest" onSort={vi.fn()} />));
    expect(container.querySelector('[type="checkbox"]')).toBeNull();
    await act(async () => root.unmount());
  });
});
