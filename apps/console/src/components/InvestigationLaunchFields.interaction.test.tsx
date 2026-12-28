// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fetchInvestigationLaunchOptions } from "../investigation-launch-api.js";
import { InvestigationLaunchFields, useInvestigationLaunchFields } from "./InvestigationLaunchFields.js";

vi.mock("../investigation-launch-api.js", () => ({ fetchInvestigationLaunchOptions: vi.fn() }));
const system = vi.hoisted(() => ({ revisions: { devices: 1 } }));
vi.mock("../system.js", () => ({ useSystem: () => system }));
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let container: HTMLDivElement;
let root: Root;
let fields: ReturnType<typeof useInvestigationLaunchFields>;
function Harness() {
  fields = useInvestigationLaunchFields(true, "incident");
  return <InvestigationLaunchFields fields={fields} />;
}
beforeEach(() => { container = document.createElement("div"); document.body.append(container); root = createRoot(container); });
afterEach(() => { act(() => root.unmount()); container.remove(); vi.clearAllMocks(); vi.useRealTimers(); system.revisions.devices = 1; });
const model = { adapterId: "t3", modelId: "test-model", repositories: ["acme/api", "acme/web"], reasoningEfforts: ["high"] };

describe("investigation launch recovery", () => {
  it("defaults new investigations to automatic babysitting and submits an explicit opt-out", async () => {
    vi.mocked(fetchInvestigationLaunchOptions).mockResolvedValue({
      repositorySlug: "acme/api", repositories: ["acme/api"], models: [model],
    });
    await act(async () => root.render(<Harness />));
    const checkbox = container.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
    expect(checkbox.checked).toBe(true);
    expect(fields.selection.autoBabysitPr).toBe(true);
    act(() => checkbox.click());
    expect(fields.selection.autoBabysitPr).toBe(false);
    await act(async () => fields.refreshOptions());
    expect(checkbox.checked).toBe(false);
  });

  it("restores a saved babysitting opt-out", async () => {
    vi.mocked(fetchInvestigationLaunchOptions).mockResolvedValue({
      repositorySlug: "acme/api", repositories: ["acme/api"], models: [model], autoBabysitPr: false,
    });
    await act(async () => root.render(<Harness />));
    expect(fields.selection.autoBabysitPr).toBe(false);
  });

  it("preselects an available Jev route but leaves the operator in control", async () => {
    vi.mocked(fetchInvestigationLaunchOptions).mockResolvedValue({
      repositorySlug: "acme/api", repositories: ["acme/api"], models: [model],
      jevRecommendation: {
        assessmentId: "jev_test",
        route: { adapterId: "t3", modelId: "test-model" },
      },
    });
    await act(async () => root.render(<Harness />));
    expect(fields.selection.engineRouteOverride).toEqual({
      adapterId: "t3", modelId: "test-model",
    });
    expect(container.textContent).toContain("Jev's recommendation is selected");
    act(() => fields.setModelKey(""));
    expect(fields.selection.engineRouteOverride).toBeNull();
    expect(fields.recommendationApplied).toBe(false);
  });

  it("keeps Automatic when Jev's route is no longer available", async () => {
    vi.mocked(fetchInvestigationLaunchOptions).mockResolvedValue({
      repositorySlug: "acme/api", repositories: ["acme/api"], models: [model],
      jevRecommendation: {
        assessmentId: "jev_test",
        route: { adapterId: "t3", modelId: "missing", reasoningEffort: "high" },
      },
    });
    await act(async () => root.render(<Harness />));
    expect(fields.modelKey).toBe("");
    expect(fields.selection.engineRouteOverride).toBeUndefined();
    expect(container.textContent).toContain("recommended route is unavailable");
  });

  it("explains repository-specific authentication failure and blocks the empty-model launch", async () => {
    vi.mocked(fetchInvestigationLaunchOptions).mockResolvedValue({ repositorySlug: "acme/api", repositories: ["acme/api"], models: [],
      unavailableStations: [{ agentId: "agent", displayName: "Mac", adapterId: "t3", code: "needs-auth", message: "T3 authorization required", repositories: ["acme/api"] },
        { agentId: "other", displayName: "Other Mac", adapterId: "t3", code: "needs-auth", message: "Other failure", repositories: ["acme/web"] }],
    });
    await act(async () => root.render(<Harness />));
    expect(fields.ready).toBe(false);
    expect(container.textContent).toContain("T3 authorization required");
    expect(container.textContent).toContain("Reconnect T3");
    expect(container.textContent).not.toContain("Other failure");
    expect(container.textContent).not.toContain("Automatic");
  });

  it("refreshes options without discarding valid repository, model, or reasoning choices", async () => {
    const options = { repositorySlug: "acme/api", repositories: ["acme/api", "acme/web"], models: [model] };
    vi.mocked(fetchInvestigationLaunchOptions).mockResolvedValue(options);
    await act(async () => root.render(<Harness />));
    act(() => { fields.setRepositorySlug("acme/web"); fields.setModelKey(JSON.stringify(["t3", "test-model"])); });
    act(() => fields.setEffort("high"));
    await act(async () => fields.refreshOptions());
    expect(fields.repositorySlug).toBe("acme/web");
    expect(fields.modelKey).toBe(JSON.stringify(["t3", "test-model"]));
    expect(fields.effort).toBe("high");
    expect(fields.ready).toBe(true);
    expect(fetchInvestigationLaunchOptions).toHaveBeenCalledTimes(2);
  });

  it("restores an open launch when another screen publishes recovered Device status", async () => {
    vi.useFakeTimers();
    vi.mocked(fetchInvestigationLaunchOptions).mockResolvedValueOnce({ repositorySlug: "acme/api", repositories: ["acme/api"], models: [],
      unavailableStations: [{ agentId: "agent", displayName: "Mac", adapterId: "t3", code: "needs-auth", message: "T3 authorization required", repositories: ["acme/api"] }],
    }).mockResolvedValue({ repositorySlug: "acme/api", repositories: ["acme/api"], models: [model] });
    await act(async () => root.render(<Harness />));
    expect(fields.ready).toBe(false);
    system.revisions.devices = 2;
    await act(async () => root.render(<Harness />));
    await act(async () => vi.advanceTimersByTimeAsync(500));
    expect(fields.ready).toBe(true);
    expect(fields.repositorySlug).toBe("acme/api");
    expect(container.textContent).toContain("test-model");
    expect(container.textContent).not.toContain("T3 authorization required");
  });
});
