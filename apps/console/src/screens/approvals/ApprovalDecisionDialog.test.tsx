// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ApprovalRecord } from "@faultline/contracts";
import { ApprovalDecisionDialog } from "./ApprovalDecisionDialog.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const decide = vi.hoisted(() => vi.fn(async () => ({})));
vi.mock("../../api.js", () => ({ decideApproval: decide }));
vi.mock("../../theme.js", () => ({ useTheme: () => ({ resolved: "light" }) }));
afterEach(() => { decide.mockClear(); document.body.innerHTML = ""; });
const approval = { id: "apr_cleanup", type: "change-request-publication" } as ApprovalRecord;

describe("publication workspace cleanup choice", () => {
  it.each(["merged", "created"])("sends the mutually exclusive cleanup choice: %s", async (choice) => {
    const container = document.createElement("div"); document.body.append(container); const root = createRoot(container);
    await act(async () => root.render(<ApprovalDecisionDialog value={{ approval, decision: "approved" }} onClose={vi.fn()} onComplete={vi.fn()} />));
    const radios = [...document.querySelectorAll<HTMLInputElement>('input[type="radio"]')];
    expect(radios).toHaveLength(2);
    expect(radios.find((radio) => radio.value === "merged")?.checked).toBe(true);
    await act(async () => radios.find((radio) => radio.value === choice)!.click());
    expect(radios.filter((radio) => radio.checked).map((radio) => radio.value)).toEqual([choice]);
    await act(async () => [...document.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent === "Approve")!.click());
    expect(decide).toHaveBeenCalledWith("apr_cleanup", "approved", undefined, choice === "created");
    await act(async () => root.unmount());
  });
  it("only offers cleanup when approving a PR and resets it for the next approval", async () => {
    const container = document.createElement("div"); document.body.append(container); const root = createRoot(container);
    const render = async (value: ApprovalRecord, decision: "approved" | "rejected") => act(async () => root.render(
      <ApprovalDecisionDialog value={{ approval: value, decision }} onClose={vi.fn()} onComplete={vi.fn()} />,
    ));
    await render(approval, "approved");
    await act(async () => document.querySelector<HTMLInputElement>('input[value="created"]')!.click());
    await render(approval, "rejected");
    expect(document.querySelector('input[type="radio"]')).toBeNull();
    await render({ ...approval, type: "issue-publication" }, "approved");
    expect(document.querySelector('input[type="radio"]')).toBeNull();
    await render({ ...approval, id: "apr_next" }, "approved");
    expect(document.querySelector<HTMLInputElement>('input[value="merged"]')?.checked).toBe(true);
    await act(async () => root.unmount());
  });
});
