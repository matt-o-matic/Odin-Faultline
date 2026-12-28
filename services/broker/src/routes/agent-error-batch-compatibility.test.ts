import { describe, expect, it } from "vitest";
import { agentErrorBatchAcknowledgement } from "./agent-routes.js";

describe("agent error batch acknowledgement compatibility", () => {
  it("returns rejection detail only to contract 2 agents", () => {
    const rejected = [{
      index: 1,
      deliveryId: "evt_bad",
      reason: "Invalid event.",
    }];
    expect(agentErrorBatchAcknowledgement(["evt_good"], rejected, 1))
      .toEqual({ acknowledged: ["evt_good"] });
    expect(agentErrorBatchAcknowledgement(["evt_good"], rejected, 2))
      .toEqual({ acknowledged: ["evt_good"], rejected });
  });
});
