// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { RunWorkspace, type RunWorkspaceTab } from "./RunWorkspace.js";
import { runBannerFixtureStates } from "./run-banner-fixtures.js";
import { ADDRESS_REVIEWS_PROMPT } from "@faultline/contracts";

vi.mock("../../api.js", async importOriginal => ({
  ...await importOriginal<typeof import("../../api.js")>(),
  openT3Sync: () => () => {},
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let container: HTMLDivElement;
let root: Root;
let detail = structuredClone(runBannerFixtureStates.find(({ detail }) => detail.mode === "done")!.detail);
const onFollowUp = vi.fn<(...args: [string]) => Promise<void>>();
const onTab = vi.fn();
const onRevalidate = vi.fn();
const onAction = vi.fn();
const onPrBabysitting = vi.fn<(...args: [boolean]) => Promise<void>>();

beforeEach(() => {
  vi.clearAllMocks();
  detail = structuredClone(runBannerFixtureStates.find(({ detail }) => detail.mode === "done")!.detail);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
});
async function render(activeTab: RunWorkspaceTab = "overview") {
  await act(async () => root.render(<MemoryRouter><RunWorkspace detail={detail}
    loading={false} activeTab={activeTab} onAction={onAction} onApprovalDecision={vi.fn()}
    onCleanup={vi.fn()} onDuplicateDecision={vi.fn()} onPriority={vi.fn()} onSteer={vi.fn()}
    onFollowUp={onFollowUp} onRevalidate={onRevalidate} onAcceptVerification={vi.fn()}
    onPrBabysitting={onPrBabysitting}
    onSubmitCurrentWork={vi.fn()} onWorkspaceCleanup={vi.fn()} onArchive={vi.fn()}
    onDelete={vi.fn()} onTab={onTab} onRetryLoad={vi.fn()} /></MemoryRouter>));
}
function reviewButton() {
  return Array.from(container.querySelectorAll("button")).find(button => button.textContent === "Address Reviews");
}
it("sends the exact review prompt through the existing follow-up and opens the thread tab", async () => {
  let finish!: () => void;
  onFollowUp.mockImplementationOnce(() => new Promise<void>(resolve => { finish = resolve; }));
  await render();
  await act(async () => reviewButton()!.click());
  expect(onFollowUp).toHaveBeenCalledExactlyOnceWith(ADDRESS_REVIEWS_PROMPT);
  const sending = reviewButton()!;
  expect(sending.disabled).toBe(true);
  await act(async () => sending.click());
  expect(onFollowUp).toHaveBeenCalledTimes(1);
  await act(async () => finish());
  expect(onTab).toHaveBeenCalledWith("codex");
  expect(onRevalidate).not.toHaveBeenCalled();
  expect(onAction).not.toHaveBeenCalled();
});
it.each([
  ["a MERGED PR", "pull-request", "MERGED"],
  ["a CLOSED PR", "pull-request", "CLOSED"],
  ["an open linked issue", "issue", "OPEN"],
] as const)("hides the action for %s", async (_case, kind, status) => {
  detail.job.providerReferences[0]!.kind = kind;
  detail.job.providerReferences[0]!.status = status;
  await render();
  expect(reviewButton()).toBeUndefined();
});
it("respects the server's follow-up availability", async () => {
  detail.actions.followUp = { allowed: false, reason: "An engine follow-up is already queued." };
  await render();
  expect(reviewButton()!.disabled).toBe(true);
});
it("shows a submission error without leaving the current tab", async () => {
  onFollowUp.mockRejectedValueOnce(new Error("Owning station is unavailable."));
  await render();
  await act(async () => reviewButton()!.click());
  expect(container.querySelector('[role="alert"]')?.textContent).toContain("Owning station is unavailable.");
  expect(onTab).not.toHaveBeenCalled();
});
it("offers manual verification on a published run", async () => {
  detail.actions.revalidate = { allowed: true, reason: "Verify the retained workspace." };
  await render();
  const button = Array.from(container.querySelectorAll("button")).find(button => button.textContent === "Run verification")!;
  await act(async () => button.click());
  expect(onRevalidate).toHaveBeenCalledOnce();
  expect(onFollowUp).not.toHaveBeenCalled();
});
it.each(["running-engine", "verifying", "failed"] as const)("keeps the PR heading while the run is %s", async state => {
  detail.job.state = state;
  detail.mode = state === "failed" ? "failed" : "working";
  await render();
  expect(container.querySelector('h2 a')?.getAttribute('href')).toBe(detail.job.providerReferences[0]!.url);
});

function babysittingButton() {
  return container.querySelector<HTMLInputElement>('.pr-babysitting-checkbox input');
}

function enableBabysitting() {
  detail.job.prBabysitting = {
    enabled: true,
    generation: "generation_fixture",
    referenceUrl: detail.job.providerReferences[0]!.url,
    phase: "repairing",
    message: "Addressing review findings in the retained thread.",
    requestedBy: "operator",
    updatedAt: "2026-09-22T12:00:00Z",
    nextCheckAt: "2026-09-22T12:01:00Z",
  };
}

it("keeps existing runs off until explicitly enabled and waits for saved state", async () => {
  let finish!: () => void;
  onPrBabysitting.mockImplementationOnce(() => new Promise<void>(resolve => { finish = resolve; }));
  await render();
  expect(babysittingButton()?.checked).toBe(false);
  expect(onPrBabysitting).not.toHaveBeenCalled();
  await act(async () => babysittingButton()!.click());
  expect(onPrBabysitting).toHaveBeenCalledExactlyOnceWith(true);
  expect(babysittingButton()?.disabled).toBe(true);
  expect(babysittingButton()?.checked).toBe(false);
  await act(async () => finish());
  enableBabysitting();
  await render();
  expect(babysittingButton()?.checked).toBe(true);
  expect(container.textContent).toContain("PR babysitting: Addressing reviews");
});

it("allows switching off while a repair is running and follow-up is unavailable", async () => {
  enableBabysitting();
  detail.job.state = "running-engine";
  detail.mode = "working";
  detail.actions.followUp = { allowed: false, reason: "An engine turn is running." };
  await render();
  expect(babysittingButton()?.disabled).toBe(false);
  await act(async () => babysittingButton()!.click());
  expect(onPrBabysitting).toHaveBeenCalledExactlyOnceWith(false);
  expect(onFollowUp).not.toHaveBeenCalled();
  expect(onAction).not.toHaveBeenCalled();
});

it.each(["MERGED", "CLOSED"])("does not offer babysitting for a %s PR", async status => {
  detail.job.providerReferences[0]!.status = status;
  await render();
  expect(babysittingButton()).toBeNull();
});

it("does not offer babysitting for unsupported providers or ambiguous PRs", async () => {
  detail.job.providerReferences[0]!.adapterId = "azure-devops";
  await render();
  expect(babysittingButton()).toBeNull();
  detail.job.providerReferences[0]!.adapterId = "github";
  detail.job.providerReferences.push({ ...detail.job.providerReferences[0]!, externalId: "9", url: "https://github.com/acme/payments/pull/9" });
  await render();
  expect(babysittingButton()).toBeNull();
});

it("does not enable babysitting until the retained run is ready", async () => {
  detail.actions.followUp = { allowed: false, reason: "Owning station unavailable." };
  await render();
  expect(babysittingButton()?.disabled).toBe(true);
  await act(async () => babysittingButton()!.click());
  expect(onPrBabysitting).not.toHaveBeenCalled();
});

it("keeps the persisted toggle state and reports an API error", async () => {
  enableBabysitting();
  onPrBabysitting.mockRejectedValueOnce(new Error("Hub is unavailable."));
  await render();
  await act(async () => babysittingButton()!.click());
  expect(container.querySelector('[role="alert"]')?.textContent).toContain("Hub is unavailable.");
  expect(babysittingButton()?.checked).toBe(true);
  expect(babysittingButton()?.disabled).toBe(false);
});

it.each([
  ["clean", "OPEN", "Complete"],
  ["attention", "OPEN", "Needs attention"],
  ["off", "CLOSED", "Off"],
] as const)("keeps the %s outcome visible after the loop stops on a %s PR", async (phase, status, label) => {
  enableBabysitting();
  detail.job.prBabysitting!.enabled = false;
  detail.job.prBabysitting!.phase = phase;
  detail.job.providerReferences[0]!.status = status;
  await render();
  expect(container.textContent).toContain(`PR babysitting: ${label}`);
  if (status === "CLOSED") expect(babysittingButton()).toBeNull();
  else expect(babysittingButton()?.checked).toBe(false);
});
