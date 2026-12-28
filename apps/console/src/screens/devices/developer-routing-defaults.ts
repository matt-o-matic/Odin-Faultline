import type {
  EngineRoutingPolicy,
} from "@faultline/contracts";

export const DEFAULT_DEVELOPER_ENGINE_ADAPTER_ID = "t3";

const defaultEscalation: EngineRoutingPolicy["escalation"] = {
  broadChangeFileThreshold: 5,
  broadChangeLineThreshold: 200,
  verificationFailureThreshold: 1,
  visualValidationForUiChanges: true,
};

export function withDeveloperRoutingDefaults(
  policy?: EngineRoutingPolicy,
): EngineRoutingPolicy {
  return {
    // An empty route policy means automatic selection from the operator's
    // reported catalog. Never manufacture a provider/model route here.
    routes: { ...policy?.routes },
    escalation: policy?.escalation ?? defaultEscalation,
  };
}

export function developerEngineAdapterId(
  persistedAdapterId?: string,
): string {
  return persistedAdapterId ?? DEFAULT_DEVELOPER_ENGINE_ADAPTER_ID;
}
