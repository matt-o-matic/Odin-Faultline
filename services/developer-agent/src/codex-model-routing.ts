import {
  EngineModelCatalogSchema,
  redactCredentials,
  type EngineAccountReport,
  type EngineComplexity,
  type EngineCostClass,
  type EngineLatencyClass,
  type EngineModelCatalog,
  type EngineTaskKind,
} from "@faultline/contracts";
import type { CodexModelCapability } from "./engine-account.js";

interface CodexModelProfile {
  maximumComplexity: EngineComplexity;
  costClass: EngineCostClass;
  latencyClass: EngineLatencyClass;
  usagePoolId: string;
  automaticTaskKinds: EngineTaskKind[];
  defaultReasoningEffort?: string;
}

export function codexModelCatalog(
  models: CodexModelCapability[],
  accounts: EngineAccountReport,
  observedAt = new Date().toISOString(),
): EngineModelCatalog {
  const account = accounts.accounts.find(
    (candidate) => candidate.active && candidate.authenticated,
  );
  if (!account) {
    return unavailableCodexCatalog(
      "No authenticated active Codex account is available.",
      observedAt,
    );
  }
  const normalized = models.map((model) => {
    const profile = codexModelProfile(model);
    const missingDefaultReasoning = Boolean(
      profile.defaultReasoningEffort
      && model.reasoningEfforts.length > 0
      && !model.reasoningEfforts.includes(profile.defaultReasoningEffort),
    );
    const available = !model.hidden
      && !model.upgradeModelId
      && !missingDefaultReasoning;
    return {
      adapterId: "codex",
      accountId: account.id,
      modelId: model.id,
      displayName: model.displayName,
      available,
      availabilityReason: model.hidden
        ? "The Codex app-server marked this model hidden."
        : model.upgradeModelId
          ? `The Codex app-server recommends ${model.upgradeModelId} instead of this retiring model.`
          : missingDefaultReasoning
            ? `The model does not advertise the ${profile.defaultReasoningEffort} reasoning effort required by its automatic route.`
        : undefined,
      inputModalities: model.inputModalities,
      tools: ["repository.read", "repository.edit", "shell"],
      plugins: [],
      maximumComplexity: profile.maximumComplexity,
      costClass: profile.costClass,
      latencyClass: profile.latencyClass,
      usagePoolId: profile.usagePoolId,
      reasoningEfforts: model.reasoningEfforts,
      automaticTaskKinds: profile.automaticTaskKinds,
      defaultReasoningEffort: missingDefaultReasoning
        ? undefined
        : profile.defaultReasoningEffort,
    };
  });
  if (!normalized.some((model) => model.available)) {
    return unavailableCodexCatalog(
      "The active Codex account exposes no visible models.",
      observedAt,
      account.id,
    );
  }
  return EngineModelCatalogSchema.parse({
    adapterId: "codex",
    accountId: account.id,
    observedAt,
    availability: "available",
    models: normalized,
  });
}

export function unavailableCodexCatalog(
  reason: string,
  observedAt = new Date().toISOString(),
  accountId?: string,
): EngineModelCatalog {
  return EngineModelCatalogSchema.parse({
    adapterId: "codex",
    accountId,
    observedAt,
    availability: "unavailable",
    unavailableReason: redactCredentials(reason)
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 1_000),
    models: [],
  });
}

export function codexModelProfile(
  model: Pick<CodexModelCapability, "id" | "displayName" | "description">,
): CodexModelProfile {
  const text = [
    model.id,
    model.displayName ?? "",
    model.description ?? "",
  ].join(" ").toLowerCase();
  if (text.includes("spark")) {
    return {
      maximumComplexity: "standard",
      costClass: "lowest",
      latencyClass: "instant",
      usagePoolId: "codex.spark",
      automaticTaskKinds: [],
      defaultReasoningEffort: "low",
    };
  }
  if (hasModelName(text, "luna")) {
    return {
      maximumComplexity: "standard",
      costClass: "lowest",
      latencyClass: "fast",
      usagePoolId: "codex.standard",
      automaticTaskKinds: [
        "nano-triage",
        "mini-triage",
        "duplicate-classification",
        "simple-fix",
      ],
      defaultReasoningEffort: "max",
    };
  }
  if (hasModelName(text, "terra")) {
    return {
      maximumComplexity: "standard",
      costClass: "low",
      latencyClass: "fast",
      usagePoolId: "codex.standard",
      automaticTaskKinds: ["visual-validation"],
      defaultReasoningEffort: "low",
    };
  }
  if (hasModelName(text, "sol")) {
    return {
      maximumComplexity: "advanced",
      costClass: "standard",
      latencyClass: "standard",
      usagePoolId: "codex.standard",
      automaticTaskKinds: ["complex-fix"],
      defaultReasoningEffort: "xhigh",
    };
  }
  if (/mini|small|affordable|cost-efficient/.test(text)) {
    return {
      maximumComplexity: "standard",
      costClass: "standard",
      latencyClass: "fast",
      usagePoolId: "codex.standard",
      automaticTaskKinds: [
        "nano-triage",
        "mini-triage",
        "simple-fix",
      ],
      defaultReasoningEffort: "low",
    };
  }
  return {
    maximumComplexity: "advanced",
    costClass: "premium",
    latencyClass: "standard",
    usagePoolId: "codex.standard",
    automaticTaskKinds: [
      "nano-triage",
      "mini-triage",
      "simple-fix",
      "complex-fix",
      "visual-validation",
    ],
  };
}

function hasModelName(text: string, name: string): boolean {
  return text.split(/[^a-z0-9]+/).includes(name);
}
