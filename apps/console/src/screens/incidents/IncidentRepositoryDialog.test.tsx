// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { IncidentRepositoryDialog } from "./IncidentRepositoryDialog.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const { setIncidentRepositoryOverride } = vi.hoisted(() => ({
  setIncidentRepositoryOverride: vi.fn(async () => ({})),
}));

vi.mock("../../incident-repository-api.js", () => ({
  setIncidentRepositoryOverride,
}));

let unmount: (() => void) | undefined;

afterEach(() => {
  unmount?.();
  unmount = undefined;
  document.body.innerHTML = "";
  setIncidentRepositoryOverride.mockClear();
});

describe("incident repository dialog", () => {
  it("can return an overridden incident to its detected repository", async () => {
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    await act(async () => root.render(
      <IncidentRepositoryDialog
        incident={{
          id: "inc_one",
          error: { repository: { slug: "acme/original" } },
          repositoryOverride: {
            slug: "acme/platform",
            updatedAt: "2026-08-16T12:00:00.000Z",
            updatedBy: "operator",
          },
        } as any}
        repositories={["acme/original", "acme/platform"]}
        open
        onClose={() => undefined}
        onComplete={async () => undefined}
      />,
    ));
    unmount = () => act(() => root.unmount());

    await act(async () => {
      [...document.body.querySelectorAll<HTMLButtonElement>("button")]
        .find((button) => button.textContent === "Use detected repository")!
        .click();
    });
    expect(setIncidentRepositoryOverride).toHaveBeenCalledWith("inc_one", null);
  });
});
