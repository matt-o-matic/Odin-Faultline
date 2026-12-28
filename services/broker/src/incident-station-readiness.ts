import type {
  AgentInventory,
  AgentObservedState,
  IncidentStationReadiness,
  RepositoryDesiredState,
} from "@faultline/contracts";
import { evaluateDeveloperAssignment } from "./developer-assignment.js";
import { agentConfigurationIsCurrent } from "./agent-configuration-relevance.js";

export function projectIncidentStationReadiness(input: {
  agents: AgentInventory[];
  desiredState: RepositoryDesiredState;
  desiredStateRevisions?: RepositoryDesiredState[];
  observedStates: AgentObservedState[];
  repositorySlug?: string;
  now?: number;
}): IncidentStationReadiness[] {
  if (!input.repositorySlug) return [];
  return input.agents
    .filter((agent) => agent.type === "developer" && agent.status !== "revoked")
    .map((agent) => {
      const observed = input.observedStates.find(
        (candidate) => candidate.agentId === agent.id,
      );
      const decision = evaluateDeveloperAssignment({
        agent,
        desiredState: input.desiredState,
        observed,
        configurationCurrent: agentConfigurationIsCurrent(
          input.desiredStateRevisions ?? [input.desiredState],
          input.desiredState,
          agent,
          observed,
        ),
        requestedRepositories: [input.repositorySlug!],
        now: input.now,
      });
      if (!decision.eligible) {
        return {
          stationId: agent.id,
          label: agent.displayName,
          eligible: false,
          reason: decision.reason,
        };
      }
      if (!decision.repositories.has(input.repositorySlug!)) {
        return {
          stationId: agent.id,
          label: agent.displayName,
          eligible: false,
          reason:
            "The station is missing a required checkout, provider login, or repository capability.",
          activeInvestigations: observed?.capacity?.active,
          maximumConcurrent: decision.maximumConcurrent,
        };
      }
      const active = observed?.capacity?.active ?? 0;
      if (active >= decision.maximumConcurrent) {
        return {
          stationId: agent.id,
          label: agent.displayName,
          eligible: false,
          reason:
            "The station is at its configured investigation capacity and will claim work when capacity returns.",
          activeInvestigations: active,
          maximumConcurrent: decision.maximumConcurrent,
        };
      }
      return {
        stationId: agent.id,
        label: agent.displayName,
        eligible: true,
        reason: "Ready to claim this repository.",
        activeInvestigations: active,
        maximumConcurrent: decision.maximumConcurrent,
      };
    })
    .sort((left, right) => {
      if (left.eligible !== right.eligible) return left.eligible ? -1 : 1;
      return left.label.localeCompare(right.label);
    });
}
