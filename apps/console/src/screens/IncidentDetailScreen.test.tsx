// @vitest-environment jsdom
import type { IncidentDetail } from "@faultline/contracts";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter, Route, Routes, useNavigate } from "react-router-dom";
import { expect, it, vi } from "vitest";
import { IncidentDetailScreen } from "./IncidentDetailScreen.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const api = vi.hoisted(() => ({ fetchIncident: vi.fn() }));
vi.mock("../api.js", () => api);
vi.mock("../system.js", () => ({ useSystem: () => ({}) }));
vi.mock("../components/Shell.js", () => ({ ScreenHeader: ({ title, children }: { title: string; children: ReactNode }) => <><h1>{title}</h1>{children}</> }));
vi.mock("./incidents/IncidentDrawer.js", () => ({ IncidentDetailView: ({ detail }: { detail: IncidentDetail }) => <p>{detail.incident.title}</p> }));

it.each(["resolve", "reject"])("ignores a stale %s after navigating A to B to A", async (outcome) => {
  const pending: Array<{ resolve(value: IncidentDetail): void; reject(error: Error): void }> = [];
  api.fetchIncident.mockImplementation(() => new Promise<IncidentDetail>((resolve, reject) => {
    pending.push({ resolve, reject });
  }));
  let navigate: ReturnType<typeof useNavigate>;
  function Navigation() { navigate = useNavigate(); return null; }
  const detail = (id: string, title: string) => ({ incident: {
    id, title, error: { service: "test", environment: "staging" },
  } }) as IncidentDetail;
  const container = document.createElement("div");
  const root = createRoot(container);
  try {
    await act(async () => root.render(<MemoryRouter initialEntries={["/incidents/inc_a"]}>
      <Navigation /><Routes><Route path="/incidents/:incidentId" element={<IncidentDetailScreen />} /></Routes>
    </MemoryRouter>));
    await act(async () => navigate!("/incidents/inc_b"));
    await act(async () => navigate!("/incidents/inc_a"));
    expect(pending).toHaveLength(3);
    await act(async () => pending[2]!.resolve(detail("inc_a", "Current A")));
    expect(container.textContent).toContain("Current A");
    await act(async () => {
      pending[1]!.resolve(detail("inc_b", "Stale B"));
      if (outcome === "resolve") pending[0]!.resolve(detail("inc_a", "Stale A"));
      else pending[0]!.reject(new Error("Stale error"));
    });
    expect(container.textContent).toContain("Current A");
    expect(container.textContent).not.toContain("Stale");
    expect(container.querySelector<HTMLButtonElement>('[aria-label="Refresh incident"]')?.disabled).toBe(false);
  } finally {
    await act(async () => root.unmount());
    api.fetchIncident.mockReset();
  }
});
