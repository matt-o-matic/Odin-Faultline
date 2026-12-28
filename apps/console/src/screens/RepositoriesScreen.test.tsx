// @vitest-environment jsdom
import { RepositoryConfigurationSchema } from "@faultline/contracts";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { RepositoriesScreen } from "./RepositoriesScreen.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean })
  .IS_REACT_ACT_ENVIRONMENT = true;

const stubs = vi.hoisted(() => ({
  fetchRepositoryCatalog: vi.fn(),
  refreshRepositoryCatalog: vi.fn(),
  system: {
    hubReachable: true,
    streamConnected: true,
    revisions: { repositories: 0 },
  },
  theme: {
    resolved: "light" as const,
    toggle: vi.fn(),
  },
  auth: {
    auth: {
      state: "authenticated" as const,
      user: { displayName: "Test User" },
    },
  },
}));

vi.mock("../api.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../api.js")>(),
  fetchRepositoryCatalog: stubs.fetchRepositoryCatalog,
  refreshRepositoryCatalog: stubs.refreshRepositoryCatalog,
}));
vi.mock("../system.js", () => ({ useSystem: () => stubs.system }));
vi.mock("../theme.js", () => ({ useTheme: () => stubs.theme }));
vi.mock("../auth.js", () => ({ useAuth: () => stubs.auth }));

afterEach(() => {
  stubs.fetchRepositoryCatalog.mockReset();
  stubs.refreshRepositoryCatalog.mockReset();
  document.body.innerHTML = "";
});

describe("repositories catalog loading", () => {
  it("keeps the station selected by the first response without refetching", async () => {
    stubs.fetchRepositoryCatalog.mockResolvedValue({
      github: {
        authenticated: true,
        account: "faultline-test",
        detail: "Connected",
      },
      repositories: [],
      configuration: RepositoryConfigurationSchema.parse({}),
      processes: [],
      desiredState: {
        revisionId: "rev_test",
        authoredAt: "2026-08-13T20:00:00.000Z",
        authoredBy: "system:test",
      },
      station: {
        id: "dev_selected",
        sourceFolders: [],
        checkouts: [],
        providerAuthentication: [],
      },
      stations: [{
        id: "dev_selected",
        label: "Selected station",
        connected: true,
        sourceFolders: [],
        checkouts: [],
        providerAuthentication: [],
      }],
    });
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);

    await act(async () => root.render(
      <MemoryRouter><RepositoriesScreen /></MemoryRouter>,
    ));

    expect(stubs.fetchRepositoryCatalog).toHaveBeenCalledOnce();
    expect(stubs.fetchRepositoryCatalog).toHaveBeenCalledWith(undefined, expect.objectContaining({ signal: expect.any(AbortSignal) }));
    await act(async () => root.unmount());
  });
});
