import type { RunDetail } from "@faultline/contracts";
import { describe, expect, it } from "vitest";
import { runAssignment } from "./RunAssignment.js";

type AssignmentDetail = Pick<RunDetail, "job" | "assignedStation" | "stationReadiness">;

function detail(job: Partial<RunDetail["job"]>, extra: Partial<AssignmentDetail> = {}): AssignmentDetail {
  return {
    job: job as RunDetail["job"],
    stationReadiness: [
      { stationId: "dev_mac", label: "MacBook Developer", eligible: true, reason: "Ready" },
      { stationId: "dev_vm", label: "build-vm1 Developer", eligible: true, reason: "Ready" },
    ],
    ...extra,
  };
}

const selection = (modelId: string, reasoningEffort?: string) => ({
  kind: "selection" as const,
  selection: { modelId, reasoningEffort },
}) as unknown as NonNullable<RunDetail["job"]["engineRoutes"]>[number];

describe("run assignment", () => {
  it("names the station holding the workspace, even after its claim is released", () => {
    expect(runAssignment(detail({
      engineWorkspace: { status: "retained", stationId: "dev_vm" } as RunDetail["job"]["engineWorkspace"],
      engineRoutes: [selection("claude-opus-5-5", "xhigh")],
    }))).toEqual({
      stationId: "dev_vm",
      stationLabel: "build-vm1 Developer",
      modelId: "claude-opus-5-5",
      reasoningEffort: "xhigh",
    });
  });

  it("prefers the model that actually ran over the selected route and the requested override", () => {
    const job = {
      claimedBy: "dev_mac",
      t3Sessions: [{ modelId: "gpt-6-astra", reasoningEffort: "high", active: true }],
      engineRoutes: [selection("claude-opus-5-5", "xhigh")],
      engineRouteOverride: { adapterId: "t3", modelId: "claude-fable-5", reasoningEffort: "medium" },
    } as unknown as RunDetail["job"];
    expect(runAssignment(detail(job))).toMatchObject({ modelId: "gpt-6-astra", reasoningEffort: "high" });
    expect(runAssignment(detail({ ...job, t3Sessions: undefined })))
      .toMatchObject({ modelId: "claude-opus-5-5", reasoningEffort: "xhigh" });
    expect(runAssignment(detail({ ...job, t3Sessions: undefined, engineRoutes: [] })))
      .toMatchObject({ modelId: "claude-fable-5", reasoningEffort: "medium" });
  });

  it("shows nothing until a station has the run, and falls back to the station id", () => {
    expect(runAssignment(detail({ engineRouteOverride: { adapterId: "t3", modelId: "claude-opus-5-5" } } as never))).toBeUndefined();
    expect(runAssignment(detail({ claimedBy: "dev_new" })))
      .toEqual({ stationId: "dev_new", stationLabel: "dev_new" });
  });
});
