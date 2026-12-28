// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter, Route, Routes, useLocation, useNavigate } from "react-router-dom";
import { afterEach, expect, it, vi } from "vitest";
import { RunsScreen } from "./RunsScreen.js";
import { runBannerFixtureStates } from "./runs/run-banner-fixtures.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const stubs = vi.hoisted(() => ({ fetchRun: vi.fn(), fetchRuns: vi.fn() }));
vi.mock("../api.js", async (original) => ({ ...await original<typeof import("../api.js")>(), ...stubs }));
vi.mock("../system.js", () => ({ useSystem: () => ({ revisions: { runs: 0 } }) }));
vi.mock("../theme.js", () => ({ useTheme: () => ({ resolved: "light", toggle: vi.fn() }) }));
vi.mock("../auth.js", () => ({ useAuth: () => ({ auth: { state: "authenticated", user: { displayName: "Fixture" } } }) }));
vi.mock("./runs/RunWorkspace.js", () => ({ RunWorkspace: (props: { detail?: { job: { id: string } }; activeTab: string; error?: string; onTab(tab: string): void }) => <div>
  <span>{props.detail?.job.id ?? props.error ?? "Loading"}</span><span>{props.activeTab}</span>
  <button onClick={() => props.onTab("verification")}>Verification</button>
</div> }));

afterEach(() => { vi.clearAllMocks(); window.localStorage.clear(); document.body.innerHTML = ""; });
function Location() {
  const location = useLocation();
  const navigate = useNavigate();
  return <><output>{location.pathname}{location.search}</output><button onClick={() => navigate(-1)}>Back</button></>;
}

it.each(["/runs/job_historical?tab=changes", "/runs?run=job_historical&tab=changes"])("preserves exact historical identity and tab at %s", async (url) => {
  const fixture = structuredClone(runBannerFixtureStates[0]!.detail);
  fixture.job.id = "job_historical";
  stubs.fetchRun.mockResolvedValue(fixture);
  stubs.fetchRuns.mockResolvedValue({ items: [], page: 1, pageSize: 12, total: 0 });
  const container = document.createElement("div"); document.body.append(container);
  const root = createRoot(container);
  await act(async () => root.render(<MemoryRouter initialEntries={[url]}><Location /><Routes>
    <Route path="/runs" element={<RunsScreen />} /><Route path="/runs/:runId" element={<RunsScreen />} />
  </Routes></MemoryRouter>));
  expect(stubs.fetchRun).toHaveBeenCalledWith("job_historical", expect.objectContaining({ signal: expect.any(AbortSignal) }));
  expect(container.textContent).toContain("job_historicalchanges");
  await act(async () => Array.from(container.querySelectorAll("button")).find((button) => button.textContent === "Verification")!.click());
  expect(container.querySelector("output")?.textContent).toContain("tab=verification");
  expect(container.querySelector("output")?.textContent).toContain("job_historical");
  await act(async () => Array.from(container.querySelectorAll("button")).find((button) => button.textContent === "Back")!.click());
  expect(container.querySelector("output")?.textContent).toBe(url);
  await act(async () => root.unmount());
});

it("rejects embedding a run belonging to another incident", async () => {
  const fixture = structuredClone(runBannerFixtureStates[0]!.detail);
  fixture.incident.id = "inc_other";
  stubs.fetchRun.mockResolvedValue(fixture);
  const container = document.createElement("div"); document.body.append(container);
  const root = createRoot(container);
  await act(async () => root.render(<MemoryRouter initialEntries={["/incidents/inc_expected?run=job_other&tab=changes"]}>
    <RunsScreen embeddedRunId="job_current" incidentId="inc_expected" />
  </MemoryRouter>));
  expect(stubs.fetchRun).toHaveBeenCalledWith("job_other", expect.objectContaining({ signal: expect.any(AbortSignal) }));
  expect(stubs.fetchRuns).not.toHaveBeenCalled();
  expect(container.textContent).toContain("This run belongs to another incident.");
  await act(async () => root.unmount());
});

it("opens the primary investigation from a combined child incident", async () => {
  const fixture = structuredClone(runBannerFixtureStates[0]!.detail);
  fixture.incident.id = "inc_primary";
  fixture.job.id = "job_combined";
  fixture.job.combinedIncidentIds = ["inc_child"];
  stubs.fetchRun.mockResolvedValue(fixture);
  const container = document.createElement("div"); document.body.append(container);
  const root = createRoot(container);
  await act(async () => root.render(<MemoryRouter initialEntries={["/incidents/inc_child?run=job_combined&tab=codex"]}>
    <RunsScreen embeddedRunId="job_combined" incidentId="inc_child" />
  </MemoryRouter>));
  expect(container.textContent).toContain("job_combinedcodex");
  expect(container.textContent).not.toContain("This run belongs to another incident.");
  await act(async () => root.unmount());
});

it("ignores stale responses after switching A to B and back to A", async () => {
  const pending: Array<(value: unknown) => void> = [];
  stubs.fetchRun.mockImplementation(() => new Promise((resolve) => { pending.push(resolve); }));
  stubs.fetchRuns.mockResolvedValue({ items: [], page: 1, pageSize: 12, total: 0 });
  function Switcher() {
    const navigate = useNavigate();
    return <><button onClick={() => navigate("/runs/job_a")}>Run A</button><button onClick={() => navigate("/runs/job_b")}>Run B</button></>;
  }
  const container = document.createElement("div"); document.body.append(container); const root = createRoot(container);
  await act(async () => root.render(<MemoryRouter initialEntries={["/runs/job_a"]}><Switcher /><Routes>
    <Route path="/runs/:runId" element={<RunsScreen />} />
  </Routes></MemoryRouter>));
  await act(async () => Array.from(container.querySelectorAll("button")).find((button) => button.textContent === "Run B")!.click());
  await act(async () => Array.from(container.querySelectorAll("button")).find((button) => button.textContent === "Run A")!.click());
  expect(stubs.fetchRun.mock.calls.map((call) => call[0])).toEqual(["job_a", "job_b", "job_a"]);
  const fixture = structuredClone(runBannerFixtureStates[0]!.detail); fixture.job.id = "job_a"; fixture.incident.title = "Current A";
  await act(async () => pending[2]!(fixture));
  await act(async () => pending[0]!({ ...fixture, incident: { ...fixture.incident, title: "Stale original A" } }));
  await act(async () => pending[1]!({ ...fixture, job: { ...fixture.job, id: "job_b" }, incident: { ...fixture.incident, title: "Stale B" } }));
  expect(container.textContent).toContain("Current A");
  expect(container.textContent).not.toContain("Stale original A"); expect(container.textContent).not.toContain("Stale B");
  await act(async () => root.unmount());
});
