import { describe, expect, it } from "vitest";
import {
  developerEngineAdapterId,
  withDeveloperRoutingDefaults,
} from "./developer-routing-defaults.js";

describe("developer routing defaults", () => {
  it("preserves an explicitly persisted legacy Codex policy", () => {
    const policy = withDeveloperRoutingDefaults({
      routes: {
        "simple-fix": {
          adapterId: "codex",
          modelId: "gpt-5.6-sol",
          reasoningEffort: "medium",
        },
      },
      escalation: {
        broadChangeFileThreshold: 4,
        broadChangeLineThreshold: 150,
        verificationFailureThreshold: 2,
        visualValidationForUiChanges: false,
      },
    });

    expect(policy.routes["simple-fix"]).toEqual({
      adapterId: "codex",
      modelId: "gpt-5.6-sol",
      reasoningEffort: "medium",
    });
    expect(developerEngineAdapterId("codex")).toBe("codex");
    expect(policy.routes["complex-fix"]).toBeUndefined();
    expect(policy.escalation.broadChangeFileThreshold).toBe(4);
  });
});
