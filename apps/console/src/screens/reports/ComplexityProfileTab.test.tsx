// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { afterEach, expect, it } from "vitest";
import type { ReportRun, ReportsResponse } from "../../api-reports.js";
import { ReportsContent } from "../ReportsScreen.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} } as unknown as typeof ResizeObserver;
afterEach(() => { document.body.innerHTML = ""; });

function run(id: string, score: number, model: string, effort: string, costUsd: number, repository = "repo"): ReportRun {
  return { id, incidentId: "i1", incidentIds: ["i1"], createdAt: "2026-09-01T00:00:00Z", repository, deviceId: "d1", deviceLabel: "Laptop",
    sessions: [{ sessionId: id, modelId: model, effort, estimatedUsd: costUsd }], costUsd, costComplete: true, followUps: 2, followUpsComplete: true,
    pullRequests: [{ key: `repo/${id}`, url: `https://example.com/${id}`, status: "MERGED", mergedAt: "2026-09-02T00:00:00Z" }],
    complexity: { score, band: score < 150 ? "low" : score < 600 ? "medium" : score < 2_000 ? "high" : "xhigh", additions: score, deletions: 0, files: 1, capturedAt: "2026-09-01T12:00:00Z", basis: "retained-manifest" },
    landscapeExclusion: null };
}
const data: ReportsResponse = { generatedAt: "2026-09-03T00:00:00Z", dateBasis: "incident-first-seen", coverage: { incidentLimit: 2000, runLimit: 5000, truncated: false, notes: [] },
  incidents: [{ id: "i1", title: "Checkout fails", firstSeenAt: "2026-09-01T00:00:00Z", sourceId: "source1", sourceLabel: "Email", repository: "repo" }],
  runs: [run("a", 120, "opus", "high", 2), run("b", 700, "opus", "high", 6), run("c", 90, "opus", "low", 1), run("d", 90, "sol", "high", 1, "other")] };

async function open() {
  const host = document.createElement("div"); document.body.append(host);
  await act(async () => createRoot(host).render(<MemoryRouter><ReportsContent data={data} /></MemoryRouter>));
  const tabs = [...host.querySelectorAll(".report-tabs button")].map((element) => element.textContent);
  await act(async () => [...host.querySelectorAll<HTMLButtonElement>(".report-tabs button")].find((element) => element.textContent === "Complexity profile")!.click());
  return { host, tabs };
}
const rows = (host: HTMLElement) => [...host.querySelectorAll(".profile-table tbody th")].map((cell) => cell.firstChild?.textContent);

it("adds the complexity profile immediately after the model landscape and defaults to the largest comparable route", async () => {
  const { host, tabs } = await open();
  expect(tabs).toEqual(["Overview", "Model landscape", "Complexity profile"]);
  const route = host.querySelector<HTMLSelectElement>('select[aria-label="Model and effort"]')!;
  expect(route.selectedOptions[0]!.textContent).toBe("opus · High — 2 comparable / 2 runs");
  expect(host.textContent).toContain("opus · High · 2 comparable tasks of 2 investigations using this route");
  expect(rows(host)).toEqual(["Low", "Medium", "High", "XHigh", "Unknown complexity"]);
  expect(host.querySelectorAll(".profile-empty-band")).toHaveLength(3);
  // The multi-select model / effort filter is replaced by the single route choice on this tab.
  expect([...host.querySelectorAll(".report-filters button")].some((element) => element.textContent?.includes("Model"))).toBe(false);
});

it("switches to ten fixed bands and to another exact route", async () => {
  const { host } = await open();
  const select = (label: string, value: string) => act(async () => {
    const element = host.querySelector<HTMLSelectElement>(`select[aria-label="${label}"]`)!;
    element.value = value;
    element.dispatchEvent(new Event("change", { bubbles: true }));
  });
  await select("Complexity bands", "fine");
  expect(rows(host)).toEqual(["0–49", "50–99", "100–149", "150–299", "300–599", "600–999", "1,000–1,999", "2,000–3,999", "4,000–7,999", "8,000+", "Unknown complexity"]);
  await select("Model and effort", JSON.stringify(["opus", "low"]));
  expect(host.textContent).toContain("opus · Low · 1 comparable task of 1 investigation using this route");
  const counts = [...host.querySelectorAll(".profile-table tbody tr")].map((row) => row.querySelector("td")?.textContent);
  expect(counts.slice(0, 3)).toEqual(["0", "1 taskSmall sample", "0"]);
});
