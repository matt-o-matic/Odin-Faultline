import type {
  RepositoryCatalogResponse,
  RepositoryPolicy,
} from "@faultline/contracts";

type Configuration = RepositoryCatalogResponse["configuration"];

export function isAssignedToStation(
  policy: RepositoryPolicy | undefined,
  stationId: string,
): boolean {
  return Boolean(
    policy
    && (
      policy.eligibleStationIds.length === 0
      || policy.eligibleStationIds.includes(stationId)
    ),
  );
}

export function repositoryBindingCount(
  configuration: Configuration,
  repositorySlug: string,
): number {
  const policy = configuration.repositories.find(
    (candidate) => candidate.slug === repositorySlug,
  );
  const policyBindings = policy
    ? policy.associations.processes.length
      + policy.associations.logPaths.length
      + policy.associations.services.length
    : 0;
  const monitorBindings = configuration.monitorSources.filter(
    (source) => source.repositorySlug === repositorySlug,
  ).length;

  const linkedEmailFilters = new Set(
    (configuration.emailIngestion?.accounts ?? []).flatMap(
      (account) => account.filterIds,
    ),
  );
  const emailBindings = (configuration.emailIngestion?.filters ?? []).filter(
    (filter) =>
      linkedEmailFilters.has(filter.id)
      && filter.target.kind === "repository"
      && filter.target.repositorySlug === repositorySlug,
  ).length;

  const linkedAzureFilters = new Set(
    (configuration.azureDevOpsIngestion?.sources ?? []).flatMap(
      (source) => source.filterIds,
    ),
  );
  const azureBindings = (
    configuration.azureDevOpsIngestion?.filters ?? []
  ).filter(
    (filter) =>
      linkedAzureFilters.has(filter.id)
      && filter.target.kind === "repository"
      && filter.target.repositorySlug === repositorySlug,
  ).length;

  return policyBindings + monitorBindings + emailBindings + azureBindings;
}
