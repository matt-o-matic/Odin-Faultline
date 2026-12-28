import type { InvestigationJob } from "@faultline/contracts";
import { describe, expect, it } from "vitest";
import { investigationAgentSummary } from "./incident-investigation-agent.js";

const agents = [
  { id: "dev_vm", organizationId: "org_test", displayName: "build-vm1 Developer" },
  { id: "dev_mac", organizationId: "org_test", displayName: "MacBook Developer" },
];

function job(fields: Partial<InvestigationJob>): InvestigationJob {
  return { id: "job_test", organizationId: "org_test", state: "running-engine", ...fields } as InvestigationJob;
}

describe("incident investigation agent", () => {
  it("names the station running the investigation with its model and effort", () => {
    expect(investigationAgentSummary(job({
      claimedBy: "dev_vm",
      engineWorkspace: { status: "retained", stationId: "dev_mac" } as InvestigationJob["engineWorkspace"],
      engineRouteOverride: { adapterId: "t3", modelId: "claude-opus-5-5", reasoningEffort: "xhigh" },
    }), agents)).toEqual({
      stationId: "dev_vm",
      label: "build-vm1 Developer",
      activity: "running",
      modelId: "claude-opus-5-5",
      reasoningEffort: "xhigh",
    });
  });

  it("names the station that last ran a finished or parked investigation", () => {
    expect(investigationAgentSummary(job({
      state: "complete",
      claimedBy: "dev_mac",
    }), agents)).toMatchObject({ label: "MacBook Developer", activity: "ran" });
    expect(investigationAgentSummary(job({
      state: "blocked",
      engineWorkspace: { status: "retained", stationId: "dev_vm" } as InvestigationJob["engineWorkspace"],
    }), agents)).toMatchObject({ stationId: "dev_vm", activity: "ran" });
  });

  it("says a run pinned to a station's workspace is queued for that station", () => {
    expect(investigationAgentSummary(job({
      state: "queued",
      engineWorkspace: { status: "retained", stationId: "dev_vm" } as InvestigationJob["engineWorkspace"],
    }), agents)).toMatchObject({ label: "build-vm1 Developer", activity: "queued" });
  });

  it("says nothing before any station has the run", () => {
    expect(investigationAgentSummary(job({ state: "queued" }), agents)).toBeUndefined();
    expect(investigationAgentSummary(undefined, agents)).toBeUndefined();
  });
});
