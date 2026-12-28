import { isDeepStrictEqual } from "node:util";
import type {
  AgentInventory,
  AgentObservedState,
  RepositoryDesiredState,
} from "@faultline/contracts";

export function agentConfigurationChanged(
  before: RepositoryDesiredState,
  after: RepositoryDesiredState,
  agent: AgentInventory,
): boolean {
  return !isDeepStrictEqual(
    relevantConfiguration(before, agent),
    relevantConfiguration(after, agent),
  );
}

export function agentConfigurationIsCurrent(
  revisions: RepositoryDesiredState[],
  desiredState: RepositoryDesiredState,
  agent: AgentInventory,
  observed?: AgentObservedState,
): boolean {
  if (
    !observed?.appliedRevisionId
    || !observed.appliedRevisionAuthor
    || observed.rejectedRevisionId
  ) {
    return false;
  }
  if (
    observed.appliedRevisionId === desiredState.revisionId
    && observed.appliedRevisionAuthor === desiredState.authoredBy
  ) {
    return true;
  }
  const applied = revisions.find((revision) =>
    revision.organizationId === agent.organizationId
    && revision.revisionId === observed.appliedRevisionId
    && revision.authoredBy === observed.appliedRevisionAuthor);
  return Boolean(
    applied
    && !agentConfigurationChanged(applied, desiredState, agent),
  );
}

function relevantConfiguration(
  state: RepositoryDesiredState,
  agent: AgentInventory,
) {
  const station = state.configuration.stations.find(
    (candidate) => candidate.stationId === agent.id,
  );
  if (agent.type === "monitor") {
    return {
      station,
      monitorSources: state.configuration.monitorSources
        .filter((source) => source.monitorAgentIds.includes(agent.id))
        .sort((left, right) => left.id.localeCompare(right.id)),
      repositoryAssociations: state.configuration.repositories
        .map((repository) => ({
          slug: repository.slug,
          defaultBranch: repository.defaultBranch,
          associations: {
            services: [...repository.associations.services].sort(),
            processes: [...repository.associations.processes].sort(),
            logPaths: [...repository.associations.logPaths].sort(),
          },
        }))
        .sort((left, right) => left.slug.localeCompare(right.slug)),
    };
  }

  const repositories = state.configuration.repositories
    .filter((repository) =>
      repository.eligibleStationIds.length === 0
      || repository.eligibleStationIds.includes(agent.id))
    .sort((left, right) => left.slug.localeCompare(right.slug));
  const registrationIds = new Set(repositories.flatMap((repository) => [
    repository.scm.registrationId,
    repository.tracker.registrationId,
  ].filter((id): id is string => Boolean(id))));
  return {
    station,
    repositories,
    providerRegistrations: state.configuration.providerRegistrations
      .filter((registration) => registrationIds.has(registration.id))
      .sort((left, right) => left.id.localeCompare(right.id)),
    triage: state.configuration.triage,
  };
}
