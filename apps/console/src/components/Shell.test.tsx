import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ScreenHeader } from "./Shell.js";

const stubs = vi.hoisted(() => ({
  system: {
    health: {
      overall: "degraded",
      services: [],
      checkedAt: "2026-07-27T22:00:00.000Z",
    },
    hubReachable: true as boolean | undefined,
    streamConnected: true,
    revisions: {},
    refresh: vi.fn(),
  },
}));

vi.mock("../system.js", () => ({
  useSystem: () => stubs.system,
}));
vi.mock("../auth.js", () => ({
  useAuth: () => ({
    auth: {
      state: "authenticated",
      method: "oidc",
      user: { displayName: "Test User" },
    },
  }),
}));
vi.mock("../theme.js", () => ({
  useTheme: () => ({ resolved: "light", toggle: vi.fn() }),
}));

beforeEach(() => {
  stubs.system.health.overall = "degraded";
  stubs.system.hubReachable = true;
  stubs.system.streamConnected = true;
});

describe("ScreenHeader browser-to-Hub status", () => {
  // Child health stays "degraded" throughout: only the browser's own
  // stream and Hub reachability decide the header state.
  it.each([
    [true, true, "Live"],
    [false, true, "Degraded"],
    [false, false, "Reconnecting"],
  ] as const)("with stream=%s and Hub reachable=%s shows %s", (streamConnected, hubReachable, label) => {
    stubs.system.streamConnected = streamConnected;
    stubs.system.hubReachable = hubReachable;

    const html = renderHeader();

    for (const candidate of ["Live", "Degraded", "Reconnecting"]) {
      if (candidate === label) expect(html).toContain(`>${candidate}<`);
      else expect(html).not.toContain(`>${candidate}<`);
    }
  });
});

function renderHeader(): string {
  return renderToStaticMarkup(
    <MemoryRouter>
      <ScreenHeader title="Devices" description="Two enrolled Devices" />
    </MemoryRouter>,
  );
}
