// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { InvestigationJob, T3SessionReference } from "@faultline/contracts";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { CodexTaskActivity } from "./CodexTaskActivity.js";
import { runBannerFixtureStates } from "./run-banner-fixtures.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let container: HTMLDivElement;
let root: Root;
let run: InvestigationJob;

beforeEach(() => {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  run = {
    ...structuredClone(runBannerFixtureStates[0]!.detail.job),
    engineId: "t3", engineSessionId: "thread_latest", t3ThreadId: "thread_latest",
    engineActivity: ["earlier", "latest"].map((name) => ({
      id: `eng_evt_${name}_message`, kind: "assistant", summary: `${name} message`,
      threadId: `thread_${name}`, turnId: `turn_${name}`, occurredAt: "2026-09-12T00:00:00Z",
    })),
  };
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const sessions = ["earlier", "latest"].map((name) => ({
  sessionId: `thread_${name}`, threadId: `thread_${name}`, modelId: name,
  startedAt: "2026-09-12T00:00:00Z",
})) as T3SessionReference[];

async function render() {
  await act(async () => root.render(<CodexTaskActivity run={run} sessions={sessions}
    steer={{ allowed: true, reason: "Running" }} onSteer={vi.fn()} onFollowUp={vi.fn()} />));
}

it("defaults to the latest thread and prevents steering an earlier thread", async () => {
  await render();
  expect(container.textContent).toContain("latest message");
  expect(container.textContent).not.toContain("earlier message");
  const select = container.querySelector("select")!;
  expect(select.value).toBe("thread_latest");
  await act(async () => {
    select.value = "thread_earlier";
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
  expect(container.textContent).toContain("earlier message");
  expect(container.textContent).not.toContain("latest message");
  expect(container.querySelector("textarea")).toBeNull();
  await act(async () => {
    select.value = "thread_latest";
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
  expect(container.querySelector("textarea")).not.toBeNull();
  expect(container.textContent).toContain("latest message");
});

it("follows a new current thread and clears the selection when changing runs", async () => {
  await render();
  run = { ...run, engineSessionId: "thread_new", t3ThreadId: "thread_new",
    engineActivity: [{ ...run.engineActivity![0]!, threadId: "thread_new", summary: "New route response" }] };
  await render();
  expect(container.textContent).toContain("New route response");
  const select = container.querySelector("select")!;
  await act(async () => {
    select.value = "thread_earlier";
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
  expect(container.textContent).toContain("No messages from this thread remain");
  run = { ...run, id: "job_other" };
  await render();
  expect(container.querySelector("select")?.value).toBe("thread_new");
  expect(container.textContent).toContain("New route response");
});
