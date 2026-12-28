import { EngineAccountReportSchema } from "@faultline/contracts";
import { describe, expect, it } from "vitest";
import {
  parseCodexModels,
  type CodexModelCapability,
} from "./engine-account.js";
import { codexModelCatalog } from "./codex-model-routing.js";

describe("Codex model routing metadata", () => {
  it("parses app-server modalities and tolerates unknown vendor fields", () => {
    expect(parseCodexModels({
      data: [{
        id: "gpt-5.3-codex-spark",
        displayName: "Spark",
        description: "Ultra-fast coding model.",
        hidden: false,
        inputModalities: ["text", "future-modality"],
        supportedReasoningEfforts: [
          { reasoningEffort: "low", future: true },
        ],
        vendorFutureField: { nested: true },
      }],
      nextCursor: "ignored",
    })).toEqual([{
      id: "gpt-5.3-codex-spark",
      displayName: "Spark",
      description: "Ultra-fast coding model.",
      hidden: false,
      inputModalities: ["text"],
      reasoningEfforts: ["low"],
    }]);
  });

  it("keeps legacy Spark manually selectable and makes Luna/max the lightweight automatic route", () => {
    const models: CodexModelCapability[] = [{
      id: "gpt-5.3-codex-spark",
      displayName: "Spark",
      description: "Ultra-fast coding model.",
      hidden: false,
      inputModalities: ["text"],
      reasoningEfforts: ["low", "medium"],
    }, {
      id: "gpt-5.6-luna",
      displayName: "Luna",
      description: "Fast agentic coding model.",
      hidden: false,
      inputModalities: ["text", "image"],
      reasoningEfforts: ["low", "medium", "high", "xhigh", "max"],
    }, {
      id: "gpt-5.6-sol",
      displayName: "Sol",
      description: "Latest frontier agentic coding model.",
      hidden: false,
      inputModalities: ["text", "image"],
      reasoningEfforts: ["low", "high", "xhigh"],
    }, {
      id: "gpt-5.4-mini",
      displayName: "Mini",
      description: "Retiring mini model.",
      hidden: false,
      upgradeModelId: "gpt-5.6-luna",
      inputModalities: ["text", "image"],
      reasoningEfforts: ["low"],
    }];
    const observedAt = "2026-07-24T12:00:00.000Z";
    const catalog = codexModelCatalog(models, EngineAccountReportSchema.parse({
      adapterId: "codex",
      adapterLabel: "Codex",
      supportsLimitReporting: true,
      observedAt,
      accounts: [{
        id: "acct_codex",
        provider: "codex",
        label: "Local account",
        active: true,
        authenticated: true,
        limits: {
          availability: "unavailable",
          source: "unavailable",
          collectedAt: observedAt,
          windows: [],
          reason: "The route must not use limits as an enforcement input.",
        },
      }],
    }), observedAt);

    expect(catalog.models).toEqual([
      expect.objectContaining({
        modelId: "gpt-5.3-codex-spark",
        costClass: "lowest",
        latencyClass: "instant",
        maximumComplexity: "standard",
        inputModalities: ["text"],
        usagePoolId: "codex.spark",
        automaticTaskKinds: [],
      }),
      expect.objectContaining({
        modelId: "gpt-5.6-luna",
        costClass: "lowest",
        latencyClass: "fast",
        maximumComplexity: "standard",
        inputModalities: ["text", "image"],
        automaticTaskKinds: [
          "nano-triage",
          "mini-triage",
          "duplicate-classification",
          "simple-fix",
        ],
        defaultReasoningEffort: "max",
      }),
      expect.objectContaining({
        modelId: "gpt-5.6-sol",
        costClass: "standard",
        maximumComplexity: "advanced",
        inputModalities: ["text", "image"],
        usagePoolId: "codex.standard",
        automaticTaskKinds: ["complex-fix"],
        defaultReasoningEffort: "xhigh",
      }),
      expect.objectContaining({
        modelId: "gpt-5.4-mini",
        available: false,
        availabilityReason: expect.stringContaining("gpt-5.6-luna"),
      }),
    ]);
  });
});
