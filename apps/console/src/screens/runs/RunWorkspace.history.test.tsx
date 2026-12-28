// @vitest-environment jsdom
import { act, type ComponentProps } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { RunWorkspace } from "./RunWorkspace.js";
import { runBannerFixtureStates } from "./run-banner-fixtures.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const stubs = vi.hoisted(() => ({ fetchRunActivity: vi.fn(), fetchT3Sessions: vi.fn(), openT3Sync: vi.fn(), closeSync: vi.fn() }));
vi.mock("../../api.js", async (original) => ({ ...await original<typeof import("../../api.js")>(), ...stubs }));
vi.mock("./ThreadModelControl.js", () => ({ ThreadModelControl: () => null }));
vi.mock("./RunBanner.js", () => ({ RunBanner: () => null }));
let container: HTMLDivElement;
let root: Root;
let props: ComponentProps<typeof RunWorkspace>;
const event = (index: number, summary = `Message number ${index}.`, threadId = "thread_latest") => ({
  id: `eng_evt_history_${index}`, occurredAt: "2026-09-25T12:00:00.000Z", kind: "assistant", summary, threadId, sequence: index,
});
beforeEach(() => {
  vi.useFakeTimers();
  container = document.createElement("div"); document.body.append(container); root = createRoot(container);
  const detail = structuredClone(runBannerFixtureStates[0]!.detail);
  Object.assign(detail.job, { state: "complete", engineId: "t3", t3ThreadId: "thread_latest", engineSessionId: "thread_latest", engineActivity: undefined,
    engineWorkspace: { stationId: "dev_fixture", status: "retained", retainedAt: detail.job.createdAt },
    t3Sessions: ["latest", "earlier"].map((name) => ({ sessionId: `thread_${name}`, threadId: `thread_${name}`, modelId: name, startedAt: detail.job.createdAt })) });
  props = { detail, loading: false, activeTab: "overview", activityRevision: 0,
    onAction: vi.fn(), onApprovalDecision: vi.fn(), onCleanup: vi.fn(), onDuplicateDecision: vi.fn(), onPriority: vi.fn(),
    onSteer: vi.fn(), onFollowUp: vi.fn(), onRevalidate: vi.fn(), onAcceptVerification: vi.fn(), onSubmitCurrentWork: vi.fn(),
    onWorkspaceCleanup: vi.fn(), onArchive: vi.fn(), onDelete: vi.fn(), onTab: vi.fn(), onRetryLoad: vi.fn() };
  stubs.openT3Sync.mockReturnValue(stubs.closeSync);
  stubs.fetchT3Sessions.mockResolvedValue({ items: [] });
  stubs.fetchRunActivity.mockResolvedValue({ items: Array.from({ length: 100 }, (_, index) => event(index + 100)),
    positions: Object.fromEntries(Array.from({ length: 100 }, (_, index) => [`eng_evt_history_${index + 100}`, index + 100])),
    nextCursor: "older_100", liveCursor: "live_200", hasMore: true });
});
afterEach(async () => {
  await act(async () => root.unmount()); container.remove(); vi.useRealTimers(); vi.clearAllMocks();
});
async function render() { await act(async () => root.render(<MemoryRouter><RunWorkspace {...props} /></MemoryRouter>)); }

it("opens transcript history and T3 synchronization only in T3, and closes both when leaving", async () => {
  await render();
  expect(stubs.fetchRunActivity).not.toHaveBeenCalled(); expect(stubs.openT3Sync).not.toHaveBeenCalled();
  props.activeTab = "related"; await render();
  expect(stubs.fetchRunActivity).not.toHaveBeenCalled(); expect(stubs.openT3Sync).not.toHaveBeenCalled();
  props.activeTab = "codex"; await render();
  expect(stubs.fetchRunActivity).toHaveBeenCalledTimes(1); expect(stubs.openT3Sync).toHaveBeenCalledTimes(1);
  expect(container.querySelectorAll(".engine-loose-event")).toHaveLength(100);
  const signal = stubs.fetchRunActivity.mock.calls[0]![2].signal as AbortSignal;
  props.activeTab = "overview"; await render();
  expect(signal.aborted).toBe(true); expect(stubs.closeSync).toHaveBeenCalledTimes(1);
  props.activityRevision = 2; await render();
  await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
  expect(stubs.fetchRunActivity).toHaveBeenCalledTimes(1);
});

it("loads older pages on upward scroll without duplicates or losing the viewport anchor", async () => {
  props.activeTab = "codex"; await render();
  const transcript = container.querySelector<HTMLDivElement>(".engine-transcript")!;
  Object.defineProperty(transcript, "scrollHeight", { configurable: true, get: () => container.querySelectorAll(".engine-loose-event").length * 20 });
  Object.defineProperty(transcript, "clientHeight", { configurable: true, value: 600 });
  stubs.fetchRunActivity.mockResolvedValueOnce({ items: Array.from({ length: 101 }, (_, index) => event(index)), liveCursor: "live_200", hasMore: false });
  await act(async () => { transcript.scrollTop = 10; transcript.dispatchEvent(new Event("scroll", { bubbles: true })); });
  expect(stubs.fetchRunActivity).toHaveBeenLastCalledWith(props.detail!.job.id,
    { threadId: "thread_latest", before: "older_100" }, expect.objectContaining({ signal: expect.any(AbortSignal) }));
  expect(container.querySelectorAll(".engine-loose-event")).toHaveLength(200);
  expect(transcript.scrollTop).toBe(2010);
  expect(container.textContent).not.toContain("Load earlier events");
});

it("coalesces live invalidations, follows the change cursor, and never polls while idle", async () => {
  props.activeTab = "codex"; await render();
  stubs.fetchRunActivity.mockResolvedValueOnce({ items: [event(10, "Edited unloaded old message."), event(199, "Edited final message."), event(200)],
    positions: { eng_evt_history_10: 10, eng_evt_history_199: 199, eng_evt_history_200: 200 }, liveCursor: "live_202", hasMore: false });
  props.activityRevision = 1; await render(); props.activityRevision = 2; await render();
  expect(stubs.fetchRunActivity).toHaveBeenCalledTimes(1);
  await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
  expect(stubs.fetchRunActivity).toHaveBeenCalledTimes(2);
  expect(stubs.fetchRunActivity.mock.calls[1]![1]).toEqual({ threadId: "thread_latest", after: "live_200" });
  expect(container.textContent).toContain("Edited final message.");
  expect(container.textContent).not.toContain("Edited unloaded old message.");
  expect(container.querySelectorAll(".engine-loose-event")).toHaveLength(101);
  await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
  expect(stubs.fetchRunActivity).toHaveBeenCalledTimes(2);
});

it("retries the failed older page instead of reloading live messages", async () => {
  props.activeTab = "codex"; await render();
  stubs.fetchRunActivity.mockRejectedValueOnce(new Error("History temporarily unavailable."));
  await act(async () => Array.from(container.querySelectorAll("button")).find((button) => button.textContent === "Load earlier events")!.click());
  expect(container.textContent).toContain("History temporarily unavailable.");
  stubs.fetchRunActivity.mockResolvedValueOnce({ items: [event(99)], positions: { eng_evt_history_99: 99 }, liveCursor: "live_200", hasMore: false });
  await act(async () => Array.from(container.querySelectorAll("button")).find((button) => button.textContent === "Retry")!.click());
  expect(stubs.fetchRunActivity.mock.calls[2]![1]).toEqual({ threadId: "thread_latest", before: "older_100" });
  expect(container.textContent).toContain("Message number 99.");
  expect(container.textContent).not.toContain("History temporarily unavailable.");
});

it("loads the selected historical thread and ignores an old thread's late response", async () => {
  let resolveOld!: (page: unknown) => void;
  stubs.fetchRunActivity.mockReturnValueOnce(new Promise((resolve) => { resolveOld = resolve; }));
  props.activeTab = "codex"; await render();
  stubs.fetchRunActivity.mockResolvedValueOnce({ items: [event(1, "Earlier thread history.", "thread_earlier")], liveCursor: "earlier_1", hasMore: false });
  await act(async () => {
    const select = container.querySelector("select")!; select.value = "thread_earlier"; select.dispatchEvent(new Event("change", { bubbles: true }));
  });
  await act(async () => { resolveOld({ items: [event(2, "Stale latest response.")], liveCursor: "stale", hasMore: false }); });
  expect(container.textContent).toContain("Earlier thread history.");
  expect(container.textContent).not.toContain("Stale latest response.");
  expect(container.querySelector("textarea")).toBeNull();
});

it("replays a concurrent edit when the older page snapshot predates that edit", async () => {
  props.activeTab = "codex"; await render();
  let resolveOlder!: (page: unknown) => void;
  stubs.fetchRunActivity.mockReturnValueOnce(new Promise((resolve) => { resolveOlder = resolve; }));
  await act(async () => Array.from(container.querySelectorAll("button")).find((button) => button.textContent === "Load earlier events")!.click());
  const update = { items: [event(50, "Concurrent edited older message.")], positions: { eng_evt_history_50: 50 }, liveCursor: "live_201", hasMore: false };
  stubs.fetchRunActivity.mockResolvedValueOnce(update);
  props.activityRevision = 1; await render();
  await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
  expect(container.textContent).not.toContain("Concurrent edited older message.");
  stubs.fetchRunActivity.mockResolvedValueOnce(update);
  await act(async () => resolveOlder({ items: Array.from({ length: 100 }, (_, index) => event(index)),
    positions: Object.fromEntries(Array.from({ length: 100 }, (_, index) => [`eng_evt_history_${index}`, index])), liveCursor: "live_200", hasMore: false }));
  expect(container.querySelectorAll(".engine-loose-event")).toHaveLength(200);
  expect(container.textContent).toContain("Concurrent edited older message.");
  expect(container.textContent).not.toContain("Message number 50.");
  expect(stubs.fetchRunActivity.mock.calls[3]![1]).toEqual({ threadId: "thread_latest", after: "live_200" });
});
