import type { MonitorSourceDefinition } from "@faultline/contracts";
import { describe, expect, it } from "vitest";
import type { MonitorTarget } from "../../api.js";
import {
  configurationState,
  mergeSources,
} from "./source-view.js";

describe("source views", () => {
  it("preserves every desired target and aggregates target health", () => {
    const definition: MonitorSourceDefinition = {
      id: "src_api",
      label: "API errors",
      adapterId: "pm2",
      environment: "production",
      enabled: true,
      processNames: ["api"],
      monitorAgentIds: ["agt_one", "agt_two"],
    };
    const targets = [
      target("agt_one", {
        status: "online",
        appliedRevisionId: "rev_current",
        sourceHealth: [{
          id: "src_api",
          status: "online",
          detail: "Following api-error.log",
          lastActivityAt: "2026-07-24T12:00:00.000Z",
        }, {
          id: "src_unmanaged",
          status: "idle",
          detail: "Observed local source",
        }],
      }),
      target("agt_two", { status: "offline" }),
    ];

    const views = mergeSources([definition], targets);

    expect(views).toHaveLength(2);
    expect(views[0]).toMatchObject({
      definition: { id: "src_api" },
      health: {
        id: "src_api",
        status: "offline",
        lastActivityAt: "2026-07-24T12:00:00.000Z",
      },
      targets: [
        { monitorId: "agt_one", health: { status: "online" } },
        { monitorId: "agt_two" },
      ],
      unmanaged: false,
    });
    expect(views[1]).toMatchObject({
      health: { id: "src_unmanaged", status: "idle" },
      unmanaged: true,
    });
  });

  it("reports desired-state application independently from source health", () => {
    expect(configurationState(target("agt_applied", {
      appliedRevisionId: "rev_current",
    }))).toBe("applied");
    expect(configurationState(target("agt_pending"))).toBe("pending");
    expect(configurationState(target("agt_rejected", {
      rejectedRevisionId: "rev_current",
      rejectionReason: "Invalid source policy",
    }))).toBe("rejected");
  });

  it("does not manufacture telemetry rows from infrastructure services", () => {
    expect(mergeSources([], [target("agt_empty")])).toEqual([]);
  });
});

function target(
  id: string,
  overrides: Partial<MonitorTarget> = {},
): MonitorTarget {
  return {
    id,
    displayName: id,
    kind: "fabric",
    status: "online",
    detail: "Connected",
    supportedAdapterIds: ["pm2", "flat-file", "app-insights"],
    desiredRevisionId: "rev_current",
    sourceHealth: [],
    ...overrides,
  };
}
