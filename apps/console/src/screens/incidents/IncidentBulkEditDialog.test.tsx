// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { IncidentBulkEditDialog } from "./IncidentBulkEditDialog.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const { bulkUpdateIncidents } = vi.hoisted(() => ({
  bulkUpdateIncidents: vi.fn(async () => ({
    updated: [
      { id: "inc_one", state: "closed", status: "triaged" },
      { id: "inc_two", state: "closed", status: "triaged" },
    ],
    missingIds: [],
  })),
}));

vi.mock("../../api.js", () => ({
  bulkUpdateIncidents,
  incidentStates: ["open", "active", "blocked", "closed"],
  incidentStatuses: [
    "new", "triaged", "acknowledged", "queued",
    "investigating", "known", "resolved", "failed",
  ],
}));

let unmount: (() => void) | undefined;

afterEach(() => {
  unmount?.();
  unmount = undefined;
  document.body.innerHTML = "";
  bulkUpdateIncidents.mockClear();
});

describe("incident bulk edit dialog", () => {
  it("requires closure details only when the selected state is closed", async () => {
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    const onComplete = vi.fn(async () => undefined);
    await act(async () => root.render(
      <IncidentBulkEditDialog
        incidentIds={["inc_one", "inc_two"]}
        open
        onClose={() => undefined}
        onComplete={onComplete}
      />,
    ));
    unmount = () => act(() => root.unmount());

    const selects = document.body.querySelectorAll<HTMLSelectElement>("select");
    expect(selects).toHaveLength(2);
    await act(async () => {
      selects[0]!.value = "closed";
      selects[0]!.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(document.body.textContent).toContain("Closing code");
    expect(document.body.querySelectorAll("select")).toHaveLength(3);

    const status = document.body.querySelectorAll<HTMLSelectElement>("select")[1]!;
    await act(async () => {
      status.value = "triaged";
      status.dispatchEvent(new Event("change", { bubbles: true }));
      [...document.body.querySelectorAll<HTMLButtonElement>("button")]
        .find((button) => button.textContent === "Apply changes")!
        .click();
    });
    expect(bulkUpdateIncidents).toHaveBeenCalledWith({
      incidentIds: ["inc_one", "inc_two"],
      state: "closed",
      status: "triaged",
      closure: { code: "irrelevant" },
    });
    expect(onComplete).toHaveBeenCalledWith("2 incidents updated");
  });
});
