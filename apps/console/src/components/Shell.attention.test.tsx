// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Shell } from "./Shell.js";

const stubs = vi.hoisted(() => ({
  revisions: { incidents: 0, runs: 0, approvals: 0 },
  attention: undefined as { total: number; operatorHolds: number } | undefined,
  fetchIncidentAttention: vi.fn(),
}));
vi.mock("../system.js", () => ({ useSystem: () => ({ revisions: stubs.revisions, attention: stubs.attention }) }));
vi.mock("../api.js", () => ({ fetchIncidentAttention: stubs.fetchIncidentAttention }));
vi.mock("framer-motion", () => ({ AnimatePresence: ({ children }: any) => children, motion: { div: ({ children }: any) => <div>{children}</div> } }));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root;
let container: HTMLDivElement;

beforeEach(() => {
  vi.useFakeTimers();
  stubs.revisions = { incidents: 0, runs: 0, approvals: 0 };
  stubs.attention = undefined;
  stubs.fetchIncidentAttention.mockReset().mockResolvedValue({ total: 0, operatorHolds: 0 });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.useRealTimers();
});
async function render() {
  await act(async () => root.render(<MemoryRouter><Shell /></MemoryRouter>));
}

it("renders pushed summaries without making HTTP requests during revision bursts or idle time", async () => {
  await render();
  for (let i = 0; i < 200; i++) {
    stubs.revisions.runs++;
    await render();
    await act(async () => vi.advanceTimersByTimeAsync(10));
  }
  expect(stubs.fetchIncidentAttention).not.toHaveBeenCalled();
  stubs.attention = { total: 3, operatorHolds: 1 };
  await render();
  expect(container.querySelector(".nav-attention-count")?.textContent).toBe("3");
  await act(async () => vi.advanceTimersByTimeAsync(30_000));
  expect(stubs.fetchIncidentAttention).not.toHaveBeenCalled();
  stubs.attention = { total: 0, operatorHolds: 0 };
  await render();
  expect(container.querySelector(".nav-attention-count")).toBeNull();
});
