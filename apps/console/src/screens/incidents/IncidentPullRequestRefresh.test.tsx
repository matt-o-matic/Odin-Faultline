// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { IncidentDetail } from "@faultline/contracts";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { request } from "../../api.js";
import { IncidentPullRequestRefresh } from "./IncidentPullRequestRefresh.js";

vi.mock("../../api.js", () => ({ request: vi.fn() }));
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let container: HTMLDivElement;
let root: Root;
const changed = vi.fn(async () => {});
const reference = { kind: "pull-request", externalId: "8", url: "https://github.com/acme/api/pull/8", status: "OPEN" };
let detail: IncidentDetail;

beforeEach(() => {
  vi.resetAllMocks();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  detail = { incident: { id: "inc_one", pullRequestUrl: reference.url },
    investigation: { state: "complete", providerReferences: [reference] } } as unknown as IncidentDetail;
});
afterEach(async () => { await act(async () => root.unmount()); container.remove(); vi.useRealTimers(); });
async function render() {
  await act(async () => root.render(<IncidentPullRequestRefresh detail={detail} onChanged={changed} />));
}

it("checks one incident, disables repeat clicks, and reports the result", async () => {
  let finish!: (value: unknown) => void;
  vi.mocked(request).mockResolvedValueOnce({ commandId: "cmd_one" })
    .mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
  await render();
  expect(container.querySelector("a")?.href).toBe(reference.url);
  const button = container.querySelector("button")!;
  await act(async () => button.click());
  expect(button.disabled).toBe(true);
  expect(button.textContent).toBe("Check PR merge");
  await act(async () => button.click());
  expect(request).toHaveBeenCalledTimes(2);
  expect(vi.mocked(request).mock.calls.map((call) => call[0])).toEqual([
    "/api/incidents/inc_one/pull-request/refresh", "/api/incidents/inc_one/pull-request/refresh/cmd_one",
  ]);
  await act(async () => finish({ state: "succeeded", message: "PR #8 is merged." }));
  expect(container.querySelector('[role="status"]')?.textContent).toBe("PR #8 is merged.");
  expect(changed).toHaveBeenCalledWith("PR #8 is merged.");
  expect(button.disabled).toBe(false);
});

it("shows a failed check without reporting success and allows retry", async () => {
  vi.mocked(request).mockResolvedValueOnce({ commandId: "cmd_one" })
    .mockResolvedValueOnce({ state: "failed", message: "GitHub is unavailable." });
  await render();
  await act(async () => container.querySelector("button")!.click());
  expect(container.querySelector('[role="alert"]')?.textContent).toBe("GitHub is unavailable.");
  expect(changed).not.toHaveBeenCalled();
  expect(container.querySelector("button")?.disabled).toBe(false);
});

it("times out an offline Developer instead of spinning indefinitely", async () => {
  vi.useFakeTimers();
  vi.mocked(request).mockResolvedValueOnce({ commandId: "cmd_one" }).mockResolvedValue({ state: "queued" });
  await render();
  await act(async () => container.querySelector("button")!.click());
  await act(async () => vi.advanceTimersByTimeAsync(60_000));
  expect(container.querySelector('[role="alert"]')?.textContent).toContain("offline or busy");
  expect(container.querySelector("button")?.disabled).toBe(false);
  expect(changed).not.toHaveBeenCalled();
});

it("hides the action without the exact recorded PR or on an archived run", async () => {
  detail.incident.pullRequestUrl = "https://github.com/acme/api/pull/99";
  await render();
  expect(container.querySelector("button")).toBeNull();
  detail.incident.pullRequestUrl = reference.url;
  detail.investigation!.archivedAt = "2026-08-01T12:00:00.000Z";
  await render();
  expect(container.querySelector("button")).toBeNull();
  expect(request).not.toHaveBeenCalled();
});

it("offers the check on a failed run that recorded the PR", async () => {
  detail.investigation!.state = "failed";
  await render();
  expect(container.querySelector("button")).not.toBeNull();
});
