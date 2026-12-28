import { describe, expect, it, vi } from "vitest";
import type { BrokerStore } from "./store.js";
import { pushApprovalUpdateToAgent } from "./broker-event-routing.js";

describe("broker event routing", () => {
  it("contains approval delivery failures instead of rejecting the broker callback", async () => {
    const store = {
      getJob: vi.fn().mockRejectedValue(new Error("invalid stored job")),
    } as unknown as BrokerStore;
    const error = vi.fn();

    await expect(pushApprovalUpdateToAgent(
      store,
      new Map(),
      "org_test",
      { jobId: "job_test" },
      { error },
    )).resolves.toBeUndefined();

    expect(error).toHaveBeenCalledWith({
      organizationId: "org_test",
      error: "invalid stored job",
    }, "Approval update delivery failed");
  });
});
