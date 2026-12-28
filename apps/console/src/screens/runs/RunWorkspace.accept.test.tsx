// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { RunWorkspace } from "./RunWorkspace.js";
import { runBannerFixtureStates } from "./run-banner-fixtures.js";

vi.mock("../../api.js", async importOriginal => ({
  ...await importOriginal<typeof import("../../api.js")>(),
  openT3Sync: () => () => {},
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let container: HTMLDivElement;
let root: Root;
let detail = structuredClone(runBannerFixtureStates.find(({ detail }) => detail.mode === "failed")!.detail);
const onAcceptWork = vi.fn<() => Promise<void>>();

beforeEach(() => {
  vi.clearAllMocks();
  detail = structuredClone(runBannerFixtureStates.find(({ detail }) => detail.mode === "failed")!.detail);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
});
async function render() {
  await act(async () => root.render(<MemoryRouter><RunWorkspace detail={detail}
    loading={false} activeTab="overview" onAction={vi.fn()} onApprovalDecision={vi.fn()}
    onCleanup={vi.fn()} onDuplicateDecision={vi.fn()} onPriority={vi.fn()} onSteer={vi.fn()}
    onFollowUp={vi.fn()} onRevalidate={vi.fn()} onAcceptVerification={vi.fn()} onAcceptWork={onAcceptWork}
    onSubmitCurrentWork={vi.fn()} onWorkspaceCleanup={vi.fn()} onArchive={vi.fn()}
    onDelete={vi.fn()} onTab={vi.fn()} onRetryLoad={vi.fn()} /></MemoryRouter>));
}
// The confirmation dialog renders through a portal, so search the document.
function buttons(label: string) {
  return Array.from(document.querySelectorAll("button")).filter(button => button.textContent === label);
}

it("renders the server-allowed Accept action and confirms before accepting", async () => {
  detail.actions.acceptWork = { allowed: true, reason: "Mark this run complete as it stands." };
  onAcceptWork.mockResolvedValueOnce(undefined);
  await render();
  await act(async () => buttons("Accept current work")[0]!.click());
  expect(onAcceptWork).not.toHaveBeenCalled();
  const confirm = buttons("Accept current work").at(-1)!;
  await act(async () => confirm.click());
  expect(onAcceptWork).toHaveBeenCalledTimes(1);
});

it("does not render Accept when the server refuses it", async () => {
  detail.actions.acceptWork = { allowed: false, reason: "Stop the running turn before accepting its work." };
  await render();
  expect(buttons("Accept current work")).toHaveLength(0);
});
