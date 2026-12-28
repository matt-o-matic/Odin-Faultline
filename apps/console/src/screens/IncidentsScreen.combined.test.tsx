// @vitest-environment jsdom
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { afterEach, expect, it, vi } from "vitest";
import type { IncidentListItem } from "@faultline/contracts";
import { IncidentsScreen } from "./IncidentsScreen.js";
import { fetchIncidents } from "../api.js";
import { queueInvestigation } from "../investigation-launch-api.js";

vi.mock("../api.js", () => ({
  fetchIncidents: vi.fn(), fetchIncidentLinkedDuplicates: vi.fn(), fetchIncidentCombinedChildren: vi.fn(),
  emitTestError: vi.fn(), incidentStates: ["open", "active", "closed"], incidentStatuses: ["triaged", "queued"],
}));
vi.mock("../investigation-launch-api.js", () => ({ queueInvestigation: vi.fn() }));
vi.mock("../auth.js", () => ({ useAuth: () => ({ auth: { state: "authenticated", method: "local", user: { roles: ["tenant-admin"] } } }) }));
vi.mock("../system.js", () => ({ useSystem: () => ({ revisions: { incidents: 0, runs: 0, runStates: 0, approvals: 0, devices: 0 } }) }));
vi.mock("../components/Shell.js", () => ({ ScreenHeader: ({ children }: { children: ReactNode }) => <header>{children}</header> }));
vi.mock("../components/InvestigationLaunchFields.js", () => ({
  useInvestigationLaunchFields: () => ({ ready: true, selection: { repositorySlug: "acme/app" } }),
  InvestigationLaunchFields: () => null,
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
afterEach(() => { vi.clearAllMocks(); localStorage.clear(); });

function incident(id: string, repository = "acme/app"): IncidentListItem {
  return {
    id, organizationId: "org_default", title: id, fingerprint: id, state: "open", status: "triaged", severity: "error",
    error: { source: "manual", service: id, repository: { slug: repository }, attributes: {} },
    occurrences: 1, firstSeenAt: "2026-09-25T00:00:00.000Z", lastSeenAt: "2026-09-25T00:00:00.000Z", timeline: [],
    manualStart: { allowed: true, code: "ready", reason: "Ready" },
  } as unknown as IncidentListItem;
}

it.each([false, true])("preserves first-click primary and blocks incompatible selected repositories (%s)", async (incompatible) => {
  vi.mocked(fetchIncidents).mockResolvedValue({ items: [incident("First row", incompatible ? "acme/other" : "acme/app"), incident("Second row")], page: 1, pageSize: 12, total: 2 });
  vi.mocked(queueInvestigation).mockResolvedValue({ id: "job_combined" } as never);
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () => root.render(<MemoryRouter><IncidentsScreen /></MemoryRouter>));
    await act(async () => container.querySelector<HTMLInputElement>('[aria-label="Select Second row"]')!.click());
    await act(async () => container.querySelector<HTMLInputElement>('[aria-label="Select First row"]')!.click());
    await act(async () => [...container.querySelectorAll("button")].find((button) => button.textContent?.includes("Investigate together"))!.click());
    const selected = [...document.querySelectorAll(".combined-incident-selection li strong")].map((item) => item.textContent);
    expect(selected).toEqual(["Primary: Second row", "First row"]);
    const submit = [...document.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent === "Start investigation")!;
    expect(submit.disabled).toBe(incompatible);
    if (incompatible) {
      expect(document.body.textContent).toContain("Mapped to a different repository.");
    } else {
      await act(async () => submit.click());
      expect(queueInvestigation).toHaveBeenCalledExactlyOnceWith("Second row", { repositorySlug: "acme/app", combinedIncidentIds: ["First row"] });
    }
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});
