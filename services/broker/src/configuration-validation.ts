import {
  providerSupportsRole,
  resolveRegisteredProviderBinding,
  type RepositoryConfiguration,
} from "@faultline/contracts";
import { validateEmailFilters } from "./email-intake/email-filters.js";
import type { BrokerData } from "./store-data.js";
import {
  targetPathIsSafeAbsolute,
  targetPathWithin,
} from "./target-path.js";

export class ConfigurationValidator {
  constructor(
    private readonly compatibilityMonitorAgentIds: ReadonlySet<string>,
  ) {}

  validateConfigurationAgainstData(
    configuration: RepositoryConfiguration,
    data: BrokerData,
    organizationId: string,
  ): RepositoryConfiguration {
    const agents = this.activeTenantAgents(data, organizationId);
    const stations = new Map(configuration.stations.map(
      (station) => [station.stationId, station],
    ));
    if (stations.size !== configuration.stations.length) {
      throw new Error("Station policy identifiers must be unique.");
    }
    for (const station of configuration.stations) {
      this.validateStationAgainstAgents(station, agents);
    }
    const repositorySlugs = new Set(configuration.repositories.map(
      (repository) => repository.slug,
    ));
    if (repositorySlugs.size !== configuration.repositories.length) {
      throw new Error("Repository policy slugs must be unique.");
    }
    const registrations = new Set(configuration.providerRegistrations.map(
      (registration) => registration.id,
    ));
    if (registrations.size !== configuration.providerRegistrations.length) {
      throw new Error("Provider registration identifiers must be unique.");
    }
    for (const registration of configuration.providerRegistrations) {
      this.validateProviderRegistration(registration, organizationId);
    }
    for (const repository of configuration.repositories) {
      this.validateRepositoryAgainstData(repository, configuration, agents);
    }
    const sourceIds = new Set(configuration.monitorSources.map(
      (source) => source.id,
    ));
    if (sourceIds.size !== configuration.monitorSources.length) {
      throw new Error("Monitor source identifiers must be unique.");
    }
    for (const source of configuration.monitorSources) {
      this.validateMonitorSourceAgainstData(source, configuration, agents);
    }
    this.validateEmailConfiguration(
      configuration.emailIngestion,
      configuration.repositories,
      data,
      organizationId,
      repositorySlugs,
    );
    this.validateAzureDevOpsConfiguration(
      configuration,
      data,
      organizationId,
      repositorySlugs,
    );
    return configuration;
  }

  activeTenantAgents(
    data: BrokerData,
    organizationId: string,
  ): BrokerData["agents"] {
    return data.agents.filter((agent) =>
      agent.organizationId === organizationId && agent.status !== "revoked");
  }

  validateStationAgainstAgents(
    station: RepositoryConfiguration["stations"][number],
    agents: BrokerData["agents"],
  ): void {
    const agent = agents.find((candidate) => candidate.id === station.stationId);
    if (!agent) throw new Error(`Agent policy ${station.stationId} does not target an enrolled agent in this tenant.`);
    for (const capability of station.enabledCapabilities) {
      if (!agent.capabilities.some((advertised) => advertised.id === capability)) {
        throw new Error(`Agent ${station.stationId} does not advertise enabled capability ${capability}.`);
      }
    }
    if (agent.type !== "developer") return;
    for (const sourceFolder of station.sourceFolders) {
      if (!targetPathIsSafeAbsolute(agent.platform.os, sourceFolder)) {
        throw new Error(`Source folder for ${station.stationId} is not a safe absolute ${agent.platform.os} path.`);
      }
    }
    if (station.worktreeRoot
      && !targetPathIsSafeAbsolute(agent.platform.os, station.worktreeRoot)) {
      throw new Error(`Worktree root for ${station.stationId} is not a safe absolute ${agent.platform.os} path.`);
    }
    const engineCapabilities = agent.capabilities.filter(
      (capability) => capability.id.startsWith("engine."),
    );
    if (engineCapabilities.length > 0 && !engineCapabilities.some(
      (capability) => capability.id === `engine.${station.engineSettings.adapterId}`,
    )) {
      throw new Error(`Agent ${station.stationId} does not advertise engine ${station.engineSettings.adapterId}.`);
    }
    for (const route of Object.values(station.engineRouting.routes)) {
      if (route?.adapterId && !engineCapabilities.some(
        (capability) => capability.id === `engine.${route.adapterId}`,
      )) {
        throw new Error(`Agent ${station.stationId} does not advertise routing engine ${route.adapterId}.`);
      }
    }
  }

  validateRepositoryAgainstData(
    repository: RepositoryConfiguration["repositories"][number],
    configuration: RepositoryConfiguration,
    agents: BrokerData["agents"],
  ): void {
    for (const instruction of repository.setupDocs) {
      if (!safeRepositoryRelativePath(instruction)) {
        throw new Error(`Repository ${repository.slug} contains an unsafe instruction-document path.`);
      }
    }
    for (const pattern of [
      ...repository.verification.focused.flatMap((focused) => focused.paths),
      ...repository.verification.uiPaths,
    ]) {
      if (!safeRepositoryRelativePath(pattern)) {
        throw new Error(`Repository ${repository.slug} contains an unsafe verification path.`);
      }
    }
    const agentsById = new Map(agents.map((agent) => [agent.id, agent]));
    const eligibleDevelopers = repository.eligibleStationIds.length > 0
      ? repository.eligibleStationIds.map((stationId) => agentsById.get(stationId))
      : agents.filter((agent) => agent.type === "developer");
    for (const station of eligibleDevelopers) {
      if (station?.type !== "developer") throw new Error(`Repository ${repository.slug} targets an unavailable developer station.`);
      for (const adapter of [
        `provider.${repository.scm.adapterId}`,
        `tracker.${repository.tracker.adapterId}`,
      ]) {
        if (!station.capabilities.some((capability) => capability.id === adapter)) {
          throw new Error(`Repository ${repository.slug} requires capability ${adapter} on ${station.id}.`);
        }
      }
    }
    this.validateCheckoutSelections(repository, configuration, agents);
    const registrations = configuration.providerRegistrations.map(
      (registration) => ({ ...registration, enabled: true }),
    );
    resolveRegisteredProviderBinding(
      registrations,
      repository.scm,
      "scm",
      repository.slug,
    );
    resolveRegisteredProviderBinding(
      registrations,
      repository.tracker,
      "tracker",
      repository.slug,
    );
  }

  validateCheckoutSelections(
    repository: RepositoryConfiguration["repositories"][number],
    configuration: RepositoryConfiguration,
    agents: BrokerData["agents"],
  ): void {
    const selectionIds = new Set(repository.checkoutSelections.map(
      (selection) => selection.stationId,
    ));
    if (selectionIds.size !== repository.checkoutSelections.length) {
      throw new Error(`Repository ${repository.slug} has duplicate station checkout selections.`);
    }
    const stations = new Map(configuration.stations.map(
      (station) => [station.stationId, station],
    ));
    const agentsById = new Map(agents.map((agent) => [agent.id, agent]));
    for (const selection of repository.checkoutSelections) {
      const station = stations.get(selection.stationId);
      const agent = agentsById.get(selection.stationId);
      if (agent?.type !== "developer" || !station) throw new Error(`Checkout for ${repository.slug} targets an unconfigured developer station.`);
      if (repository.eligibleStationIds.length > 0
        && !repository.eligibleStationIds.includes(selection.stationId)) {
        throw new Error(`Checkout for ${repository.slug} targets a station that is not eligible for the repository.`);
      }
      if (!station.sourceFolders.some((root) =>
        targetPathWithin(agent.platform.os, root, selection.path))) {
        throw new Error(`Checkout for ${repository.slug} escapes the configured source folders for ${selection.stationId}.`);
      }
    }
  }

  validateMonitorSourceAgainstData(
    source: RepositoryConfiguration["monitorSources"][number],
    configuration: RepositoryConfiguration,
    agents: BrokerData["agents"],
  ): void {
    const agentsById = new Map(agents.map((agent) => [agent.id, agent]));
    for (const monitorId of source.monitorAgentIds) {
      const monitor = agentsById.get(monitorId);
      if (monitor?.type !== "monitor"
        && !this.compatibilityMonitorAgentIds.has(monitorId)) {
        throw new Error(`Source ${source.id} targets unavailable monitor ${monitorId}.`);
      }
      if (monitor?.type === "monitor"
        && !monitor.capabilities.some(
          (capability) => capability.id === `monitor.source.${source.adapterId}`,
        )) {
        throw new Error(`Source ${source.id} requires capability monitor.source.${source.adapterId} on ${monitorId}.`);
      }
      if (source.adapterId === "flat-file"
        && monitor?.type === "monitor"
        && source.paths.some((path) =>
          !targetPathIsSafeAbsolute(monitor.platform.os, path))) {
        throw new Error(`Source ${source.id} contains an unsafe ${monitor.platform.os} path.`);
      }
    }
    if (source.repositorySlug
      && !configuration.repositories.some((repository) =>
        repository.slug === source.repositorySlug)) {
      throw new Error(`Source ${source.id} references unknown repository ${source.repositorySlug}.`);
    }
  }

  validateEmailRoutingTargets(
    emailConfiguration: RepositoryConfiguration["emailIngestion"],
    repositories: RepositoryConfiguration["repositories"],
  ): void {
    if (!emailConfiguration) return;
    const repositorySlugs = new Set(repositories.map(
      (repository) => repository.slug,
    ));
    for (const filter of validateEmailFilters(emailConfiguration.filters)) {
      if (filter.target.kind === "repository") {
        if (!repositorySlugs.has(filter.target.repositorySlug)) {
          throw new Error(`Email filter ${filter.id} references unknown repository ${filter.target.repositorySlug}.`);
        }
        continue;
      }
      const service = filter.target.service;
      const matches = repositories.filter((repository) =>
        repository.associations.services.includes(service));
      if (matches.length !== 1) {
        throw new Error(`Email filter ${filter.id} service ${service} must resolve to exactly one repository.`);
      }
    }
  }

  private validateProviderRegistration(
    registration: RepositoryConfiguration["providerRegistrations"][number],
    organizationId: string,
  ): void {
    if (registration.organizationId !== organizationId) {
      throw new Error("Provider registration belongs to another tenant.");
    }
    if (!providerSupportsRole(registration.adapterId, "scm")
      && !providerSupportsRole(registration.adapterId, "tracker")) {
      throw new Error(`Provider adapter ${registration.adapterId} is not bundled in this release.`);
    }
  }

  private validateEmailConfiguration(
    emailConfiguration: RepositoryConfiguration["emailIngestion"],
    repositories: RepositoryConfiguration["repositories"],
    data: BrokerData,
    organizationId: string,
    repositorySlugs: Set<string>,
  ): void {
    if (!emailConfiguration) return;
    const filters = validateEmailFilters(emailConfiguration.filters);
    const filterIds = new Set(filters.map((filter) => filter.id));
    if (filterIds.size !== filters.length) throw new Error("Email filter identifiers must be unique.");
    const accountIds = new Set(emailConfiguration.accounts.map((account) => account.id));
    if (accountIds.size !== emailConfiguration.accounts.length) throw new Error("Email account identifiers must be unique.");
    const credentials = new Map(data.emailCredentials
      .filter((credential) => credential.organizationId === organizationId)
      .map((credential) => [credential.id, credential]));
    for (const account of emailConfiguration.accounts) {
      for (const filterId of account.filterIds) {
        if (!filterIds.has(filterId)) throw new Error(`Email account ${account.id} references unknown filter ${filterId}.`);
      }
      const credential = account.credentialId
        ? credentials.get(account.credentialId)
        : undefined;
      if (account.credentialId && !credential) {
        throw new Error(`Email account ${account.id} references a credential from another tenant or an unknown credential.`);
      }
      if (account.enabled && (!credential || credential.revokedAt)) {
        throw new Error(`Enabled email account ${account.id} requires an active tenant-scoped credential.`);
      }
      if (credential && credential.adapterId !== account.adapterId) {
        throw new Error(`Email account ${account.id} credential adapter ${credential.adapterId} does not match ${account.adapterId}.`);
      }
    }
    for (const filter of filters) {
      if (filter.target.kind === "repository") {
        if (!repositorySlugs.has(filter.target.repositorySlug)) throw new Error(`Email filter ${filter.id} references unknown repository ${filter.target.repositorySlug}.`);
        continue;
      }
      const service = filter.target.service;
      const matches = repositories.filter((repository) =>
        repository.associations.services.includes(service));
      if (matches.length !== 1) throw new Error(`Email filter ${filter.id} service ${service} must resolve to exactly one repository.`);
    }
  }

  private validateAzureDevOpsConfiguration(
    configuration: RepositoryConfiguration,
    data: BrokerData,
    organizationId: string,
    repositorySlugs: Set<string>,
  ): void {
    const azure = configuration.azureDevOpsIngestion;
    if (!azure) return;
    const registrations = new Map(configuration.providerRegistrations.map(
      (registration) => [registration.id, registration],
    ));
    const credentials = new Map(data.azureDevOpsCredentials
      .filter((credential) => credential.organizationId === organizationId)
      .map((credential) => [credential.id, credential]));
    for (const account of azure.accounts) {
      const registration = registrations.get(account.providerRegistrationId);
      if (
        !registration
        || registration.adapterId !== "azure-devops"
        || registration.organizationId !== organizationId
        || registration.organizationOrProject?.toLowerCase()
          !== account.organization.toLowerCase()
      ) {
        throw new Error(
          `Azure DevOps account ${account.id} requires its tenant-scoped provider registration.`,
        );
      }
      const credential = account.credentialId
        ? credentials.get(account.credentialId)
        : undefined;
      if (account.credentialId && (!credential || credential.accountId !== account.id)) {
        throw new Error(
          `Azure DevOps account ${account.id} references an unknown credential.`,
        );
      }
      if (account.enabled && (!credential || credential.revokedAt)) {
        throw new Error(
          `Enabled Azure DevOps account ${account.id} requires an active tenant-scoped credential.`,
        );
      }
    }
    for (const filter of azure.filters) {
      if (filter.target.kind === "repository") {
        if (!repositorySlugs.has(filter.target.repositorySlug)) {
          throw new Error(
            `Azure DevOps filter ${filter.id} references unknown repository ${filter.target.repositorySlug}.`,
          );
        }
        continue;
      }
      const service = filter.target.service;
      const matches = configuration.repositories.filter((repository) =>
        repository.associations.services.includes(service));
      if (matches.length !== 1) {
        throw new Error(
          `Azure DevOps filter ${filter.id} service ${service} must resolve to exactly one repository.`,
        );
      }
    }
  }
}

function safeRepositoryRelativePath(value: string): boolean {
  if (!value || value.includes("\0")) return false;
  const normalized = value.replaceAll("\\", "/");
  if (normalized.startsWith("/")
    || normalized.startsWith("//")
    || /^[A-Za-z]:\//.test(normalized)) {
    return false;
  }
  return !normalized.split("/").includes("..");
}
