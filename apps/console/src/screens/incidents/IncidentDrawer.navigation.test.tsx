// @vitest-environment jsdom
import type { IncidentDetail } from "@faultline/contracts";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter, useLocation, useNavigate } from "react-router-dom";
import { expect, it, vi } from "vitest";
import { IncidentDetailView } from "./IncidentDrawer.js";
import { runBannerFixtureStates } from "../runs/run-banner-fixtures.js";

vi.mock("../../auth.js", () => ({ useAuth: () => ({ auth: { state: "anonymous" } }) }));
vi.mock("../RunsScreen.js", () => ({ RunsScreen: () => <div>Investigation workspace</div> }));
vi.mock("./IncidentRunHistory.js", () => ({ IncidentRunHistory: () => null }));
vi.mock("../runs/use-t3-sessions.js", () => ({ useT3Sessions: () => ({}) }));
vi.mock("../../components/InvestigationLaunchDialog.js", () => ({ InvestigationLaunchDialog: () => null }));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function Navigation() {
  const location = useLocation();
  const navigate = useNavigate();
  return <><output>{location.search}</output><button onClick={() => navigate(-1)}>Back</button></>;
}

it.each(["running-engine", "complete"] as const)("opens Overview with a selected %s run and preserves Back navigation", async (state) => {
  const fixture = structuredClone(runBannerFixtureStates[0]!.detail);
  const detail = {
    incident: { ...fixture.incident, state: "active", timeline: [], error: { ...fixture.incident.error, attributes: {} } },
    investigation: { ...fixture.job, state },
    manualStart: { allowed: false, reason: "An investigation already exists." },
    availableRepositories: [],
    stationReadiness: [],
    verification: { fullSuiteConfigured: false },
  } as unknown as IncidentDetail;
  const initial = `?section=investigation&run=${fixture.job.id}&tab=codex`;
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () => root.render(<MemoryRouter initialEntries={[initial]}>
      <Navigation />
      <IncidentDetailView detail={detail} onChanged={async () => {}} onAcknowledged={() => {}} onOpenIncident={() => {}} />
    </MemoryRouter>));
    const overview = container.querySelector<HTMLButtonElement>('[role="tab"]')!;
    expect(container.textContent).toContain("Investigation workspace");
    await act(async () => overview.click());
    expect(overview.getAttribute("aria-selected")).toBe("true");
    expect(container.textContent).toContain("Lightweight triage");
    expect(container.textContent).not.toContain("Investigation workspace");
    const query = new URLSearchParams(container.querySelector("output")!.textContent!);
    expect(query.get("section")).toBe("overview");
    expect(query.get("run")).toBe(fixture.job.id);
    expect(query.get("tab")).toBe("codex");
    await act(async () => [...container.querySelectorAll("button")].find(button => button.textContent === "Back")!.click());
    expect(container.querySelector("output")!.textContent).toBe(initial);
    expect(container.textContent).toContain("Investigation workspace");
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});
