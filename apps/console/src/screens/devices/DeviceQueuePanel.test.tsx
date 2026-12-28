// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { describe, expect, it } from "vitest";
import type { RunRecord } from "../../api.js";
import { DeviceQueuePanel } from "./DeviceQueuePanel.js";
import { queueCounts, queueLabel, queueStationId } from "./run-queue.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function run(id: string, state: string, title: string, extra: Record<string, unknown> = {}): RunRecord {
  return {
    id,
    state,
    updatedAt: new Date().toISOString(),
    incident: { id: `inc_${id}`, title, service: "api", severity: "high" },
    ...extra,
  } as unknown as RunRecord;
}

const labels: Record<string, string> = {
  dev_vm: "build-vm1 Developer",
  dev_mac: "build-mac.local Developer",
};

async function renderPanel(items: RunRecord[]) {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  await act(async () => root.render(<MemoryRouter><DeviceQueuePanel
    queue={{ data: { items, page: 1, pageSize: 100, total: items.length }, refresh: async () => undefined }}
    stationLabel={(stationId) => labels[stationId] ?? stationId}
  /></MemoryRouter>));
  return { container, unmount: async () => { await act(async () => root.unmount()); container.remove(); } };
}

describe("device run queue", () => {
  it("counts a queued follow-up on a running run as queued work for its station", () => {
    const running = run("job_running", "running-engine", "Positions popup", {
      claimedBy: "dev_vm",
      pendingEngineFollowUp: { id: "followup_12345678", stationId: "dev_vm" },
    });
    expect(queueStationId(running)).toBe("dev_vm");
    expect(queueLabel(queueCounts([running]))).toBe("1 running · 1 queued");
    expect(queueLabel(queueCounts([]))).toBe("Idle");
  });

  it("lists runs by station with the queue position, follow-ups, model, and incident link", async () => {
    const view = await renderPanel([
      run("job_running", "running-engine", "Positions popup shows DOSP", {
        claimedBy: "dev_vm",
        pendingEngineFollowUp: { id: "followup_12345678", stationId: "dev_vm" },
        engineRoutes: [{ kind: "selection", selection: { modelId: "claude-opus-5-5", reasoningEffort: "xhigh" } }],
      }),
      run("job_pinned", "queued", "Checkout times out", {
        engineWorkspace: { status: "retained", stationId: "dev_vm" },
        workspaceOwner: { stationId: "dev_vm", label: "build-vm1 Developer" },
      }),
      run("job_open", "queued", "Report export is blank"),
      run("job_mac", "verifying", "Import drops accented names", { claimedBy: "dev_mac" }),
    ]);

    expect(view.container.querySelector("summary")?.textContent).toBe("Run queue2 running · 3 queued");
    const groups = [...view.container.querySelectorAll(".device-queue-group")];
    expect(groups.map((group) => group.querySelector("h3")?.textContent)).toEqual([
      "build-mac.local Developer1 running · 0 queued",
      "build-vm1 Developer1 running · 2 queued",
      "Waiting for a station0 running · 1 queued",
    ]);
    const vmItems = [...groups[1]!.querySelectorAll(".device-queue-item")];
    expect(vmItems.map((item) => item.querySelector("strong")?.textContent))
      .toEqual(["Positions popup shows DOSP", "Checkout times out"]);
    expect(vmItems[0]?.textContent).toContain("follow-up queued · claude-opus-5-5 · xhigh effort");
    expect(vmItems[1]?.textContent).toContain("#1 in queue");
    expect(groups[2]?.textContent).toContain("#2 in queue");
    expect(vmItems[0]?.querySelector("a")?.getAttribute("href"))
      .toBe("/incidents/inc_job_running?section=investigation&run=job_running");
    await view.unmount();
  });
});
