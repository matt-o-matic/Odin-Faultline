// @vitest-environment jsdom
import { act, useState } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";
import { CapabilityGroups } from "./CapabilityGroups.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const capabilities = [
  "agent.status",
  "developer.configuration",
  "developer.investigation",
  "engine.codex",
  "engine.t3",
].map((id) => ({ id, version: 1 }));

let container: HTMLDivElement | undefined;

afterEach(() => {
  container?.remove();
  container = undefined;
});

function mount() {
  container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const captured: { enabled: string[] } = { enabled: [] };
  function Harness() {
    const [enabled, setEnabled] = useState<string[]>([]);
    captured.enabled = enabled;
    return (
      <CapabilityGroups
        capabilities={capabilities}
        enabled={enabled}
        onChange={setEnabled}
      />
    );
  }
  act(() => root.render(<Harness />));
  return { captured, container };
}

function group(root: HTMLElement, namespace: string) {
  return {
    toggle: root.querySelector<HTMLButtonElement>(
      `button[aria-controls="capability-group-${namespace}"]`,
    )!,
    panel: root.querySelector<HTMLElement>(`#capability-group-${namespace}`)!,
  };
}

describe("capability groups", () => {
  it("switches a whole namespace off and back on without touching the others", () => {
    const { captured, container: root } = mount();
    const buttons = root.querySelectorAll<HTMLButtonElement>(
      ".capability-group-actions button",
    ); // [all, none] pairs in namespace order; engine is [4, 5]
    const [all, none] = [buttons[4]!, buttons[5]!];
    expect(none.textContent).toBe("None");

    act(() => none.click());

    // An empty list means "all", so turning a group off has to materialize
    // the full set minus that namespace.
    expect(captured.enabled).toEqual([
      "agent.status",
      "developer.configuration",
      "developer.investigation",
    ]);
    expect(root.textContent).toContain("0 of 2 enabled");
    expect(root.textContent).toContain("2 of 2 enabled");

    act(() => all.click());

    expect(captured.enabled).toEqual(capabilities.map((item) => item.id));
    expect(root.textContent).not.toContain("0 of 2 enabled");
  });

  it("keeps a single toggle from clearing the rest of the station", () => {
    const { captured, container: root } = mount();
    act(() => group(root, "engine").toggle.click());
    const checkbox = root.querySelectorAll<HTMLInputElement>(
      "#capability-group-engine input[type=\"checkbox\"]",
    )[0]!;

    act(() => checkbox.click());

    expect(captured.enabled).toEqual([
      "agent.status",
      "developer.configuration",
      "developer.investigation",
      "engine.t3",
    ]);
  });
});
