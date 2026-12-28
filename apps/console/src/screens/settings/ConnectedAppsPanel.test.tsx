// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ConnectedAppsResponse } from "../../api-connected-apps.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const api = vi.hoisted(() => ({
  fetchConnectedApps: vi.fn(),
  revokeConnectedApp: vi.fn(),
}));
vi.mock("../../api-connected-apps.js", () => api);

const { ConnectedAppsPanel } = await import("./ConnectedAppsPanel.js");

const response = (scope: "mine" | "all"): ConnectedAppsResponse => ({
  scope,
  canManageAll: true,
  currentUserId: "oidc:mem_matt",
  grants: [{
    grantId: "mcpg_1",
    clientId: "https://chatgpt.com/oauth/client.json",
    clientName: "ChatGPT",
    clientHost: "chatgpt.com",
    userId: "oidc:mem_matt",
    displayName: "Matt",
    scopes: ["faultline.read", "faultline.write"],
    createdAt: "2026-10-02T12:00:00.000Z",
    expiresAt: "2026-11-01T12:00:00.000Z",
    lastUsedAt: "2026-10-02T13:00:00.000Z",
    status: "active",
  }, {
    grantId: "mcpg_2",
    clientId: "https://chatgpt.com/oauth/client.json",
    clientHost: "chatgpt.com",
    userId: "oidc:mem_matt",
    displayName: "Matt",
    scopes: ["faultline.read"],
    createdAt: "2026-09-02T12:00:00.000Z",
    expiresAt: "2026-10-02T12:00:00.000Z",
    status: "revoked",
    revocationReason: "membership-changed",
  }],
});

let cleanup: (() => void) | undefined;
afterEach(() => {
  cleanup?.();
  cleanup = undefined;
  document.body.innerHTML = "";
  vi.clearAllMocks();
});

async function mount() {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  await act(async () => root.render(<ConnectedAppsPanel />));
  cleanup = () => {
    act(() => root.unmount());
    container.remove();
  };
  return container;
}

function button(text: string): HTMLButtonElement {
  // The last match is the dialog's, which renders after the list.
  const match = [...document.body.querySelectorAll<HTMLButtonElement>("button")]
    .filter((candidate) => candidate.textContent === text).at(-1);
  if (!match) throw new Error(`No button ${text}`);
  return match;
}

describe("Connected apps", () => {
  it("lists grants, explains ended ones, and revokes after confirmation", async () => {
    api.fetchConnectedApps.mockImplementation(async (scope: "mine" | "all") => response(scope));
    api.revokeConnectedApp.mockResolvedValue({ revoked: true });
    const container = await mount();
    expect(container.textContent).toContain("ChatGPT");
    expect(container.textContent).toContain("faultline.read, faultline.write");
    expect(container.textContent).toContain("ended when the member's roles changed");
    expect(container.querySelectorAll("button[aria-label^='Revoke']")).toHaveLength(1);

    await act(async () => button("Everyone").click());
    expect(api.fetchConnectedApps).toHaveBeenLastCalledWith("all");
    expect(container.textContent).toContain("· Matt");

    await act(async () => container.querySelector<HTMLButtonElement>("button[aria-label='Revoke ChatGPT']")!.click());
    expect(document.body.textContent).toContain("loses access immediately");
    expect(api.revokeConnectedApp).not.toHaveBeenCalled();
    await act(async () => button("Revoke").click());
    expect(api.revokeConnectedApp).toHaveBeenCalledWith("mcpg_1");
  });

  it("shows an empty state with connection guidance", async () => {
    api.fetchConnectedApps.mockResolvedValue({ grants: [], scope: "mine", canManageAll: false, currentUserId: "oidc:mem_v" });
    const container = await mount();
    expect(container.textContent).toContain("No connected apps");
    expect(container.textContent).not.toContain("Everyone");
  });
});
