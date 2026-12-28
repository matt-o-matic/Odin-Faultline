import { describe, expect, it } from "vitest";
import { canTransitionClaimedJob } from "./investigation-transitions.js";

describe("canTransitionClaimedJob", () => {
  it("lets a published follow-up complete or hold straight from the engine turn", () => {
    expect(canTransitionClaimedJob("running-engine", "complete")).toBe(true);
    expect(canTransitionClaimedJob("running-engine", "awaiting-operator-submission")).toBe(true);
    expect(canTransitionClaimedJob("running-engine", "opening-pr")).toBe(true);
    expect(canTransitionClaimedJob("running-engine", "verifying")).toBe(true);
  });

  it("still refuses to leave a terminal state", () => {
    expect(canTransitionClaimedJob("complete", "running-engine")).toBe(false);
    expect(canTransitionClaimedJob("failed", "complete")).toBe(false);
    expect(canTransitionClaimedJob("complete", "failed")).toBe(false);
  });
});
