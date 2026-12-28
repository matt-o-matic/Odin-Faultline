// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { apiActivity, withApiActivity, waitForApiPoll } from "../api-activity.js";
import { WorkingIndicator } from "./WorkingIndicator.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const roots: ReturnType<typeof createRoot>[] = [];
afterEach(async () => {
  await act(async () => { for (const root of roots.splice(0)) root.unmount(); });
  document.body.replaceChildren();
  vi.useRealTimers();
});

it("shows one top message, escalates, blocks existing dialogs, and restores focus after Cancel", async () => {
  vi.useFakeTimers();
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host); roots.push(root);
  await act(async () => { root.render(<><button>Underlying action</button><WorkingIndicator /></>); });
  const action = host.querySelector("button")!; action.focus();
  let work!: Promise<void>;
  await act(async () => { work = withApiActivity((signal) => waitForApiPoll(signal, 60_000)); });
  const cancelled = expect(work).rejects.toMatchObject({ name: "AbortError" });
  expect(document.querySelectorAll('[role="status"]')).toHaveLength(1);
  expect(document.querySelector('[role="dialog"]')).toBeNull();
  await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
  expect(document.querySelector('[role="dialog"]')?.textContent).toContain("Working...");
  expect(host.inert).toBe(true);
  expect(document.activeElement?.textContent).toBe("Cancel");
  const anotherDialog = document.createElement("section"); document.body.append(anotherDialog);
  await act(async () => { await Promise.resolve(); });
  expect(anotherDialog.inert).toBe(true);
  const backgroundEscape = vi.fn(); document.addEventListener("keydown", backgroundEscape);
  await act(async () => {
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    await cancelled;
  });
  expect(backgroundEscape).not.toHaveBeenCalled();
  document.removeEventListener("keydown", backgroundEscape);
  expect(document.querySelector('[role="dialog"]')).toBeNull();
  expect(host.inert).toBeFalsy();
  expect(document.activeElement).toBe(action);
  expect(apiActivity.getSnapshot().count).toBe(0);
});

it("delays passive-only feedback for one second and resets the delay when activity drains", async () => {
  vi.useFakeTimers();
  const host = document.createElement("div"); document.body.append(host);
  const root = createRoot(host); roots.push(root);
  let finish!: () => void, work!: Promise<void>;
  const start = () => {
    work = withApiActivity(() => new Promise<void>((resolve) => { finish = resolve; }), { workingMode: "passive" });
  };
  await act(async () => { root.render(<WorkingIndicator />); start(); });
  expect(apiActivity.getSnapshot().count).toBe(1);
  expect(document.querySelector('[role="status"]')).toBeNull();
  await act(async () => { await vi.advanceTimersByTimeAsync(999); finish(); await work; });
  await act(async () => { await vi.advanceTimersByTimeAsync(1); });
  expect(document.querySelector('[role="status"]')).toBeNull();
  await act(async () => { start(); await vi.advanceTimersByTimeAsync(999); });
  expect(document.querySelector('[role="status"]')).toBeNull();
  await act(async () => { await vi.advanceTimersByTimeAsync(1); });
  expect(document.querySelector('[role="status"]')?.textContent).toBe("Working...");
  expect(document.querySelector('[role="dialog"]')).toBeNull();
  await act(async () => { finish(); await work; });
  expect(document.querySelector('[role="status"]')).toBeNull();
});

it("opens immediately for blocking work and keeps passive feedback after it finishes", async () => {
  const host = document.createElement("div"); document.body.append(host);
  const root = createRoot(host); roots.push(root);
  let finishPassive!: () => void, finishBlocking!: () => void;
  let passive!: Promise<void>, blocking!: Promise<void>;
  await act(async () => {
    root.render(<WorkingIndicator />);
    passive = withApiActivity(() => new Promise<void>((resolve) => { finishPassive = resolve; }), { workingMode: "passive" });
    blocking = withApiActivity(() => new Promise<void>((resolve) => { finishBlocking = resolve; }), { workingMode: "blocking" });
  });
  expect(document.querySelector('[role="dialog"]')).not.toBeNull();
  await act(async () => { finishBlocking(); await blocking; });
  expect(document.querySelector('[role="dialog"]')).toBeNull();
  expect(document.querySelector('[role="status"]')?.textContent).toBe("Working...");
  await act(async () => { finishPassive(); await passive; });
  expect(document.querySelector('[role="status"]')).toBeNull();
});
