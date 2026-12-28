import {
  randomUUID,
} from "node:crypto";
import {
  AgentReleaseCanaryRequestSchema,
  AgentReleaseStableRequestSchema,
  ConfigurationPublicationRequestSchema,
  DEFAULT_ORGANIZATION_ID,
  MonitorSourceDefinitionSchema,
  ProviderRegistrationIdSchema,
  ProviderRegistrationInputSchema,
  ProviderRegistrationSchema,
  RepositoryConfigurationSchema,
  RepositoryDesiredStateSchema,
  RepositoryPolicySchema,
  StationPolicySchema,
  type AgentReleaseCanaryRequest,
  type AgentReleaseStableRequest,
  type AgentObservedState,
  type ConfigurationPublicationRequest,
  type MonitorSourceDefinition,
  type ProviderRegistrationInput,
  type RepositoryConfiguration,
  type RepositoryDesiredState,
  type SourceHealth,
  providerSupportsRole,
  resolveRegisteredProviderBinding,
} from "@faultline/contracts";
import { ConfigurationValidator } from "./configuration-validation.js";
import { StoreContext } from "./store-context.js";
import type {
  StateLockCollection,
  StateTransactionScope,
} from "./state-backend-types.js";
import {
  createRepositoryRevision,
  desiredStateFor,
  appendDesiredState,
  compareDesiredStateNewestFirst,
  upsertRepositoryPolicy,
  appendAudit,
} from "./store-data.js";

export class ConfigurationRevisionConflictError extends Error {
  constructor(readonly currentRevisionId: string) {
    super(`Configuration changed; current revision is ${currentRevisionId}.`);
    this.name = "ConfigurationRevisionConflictError";
  }
}

export interface HubSourceSummary {
  id: string;
  label: string;
  adapterId: "email" | "azure-devops" | "odin";
  detail: string;
  status: SourceHealth["status"];
  configurationPath: string;
  lastActivityAt?: string;
}

export function configurationMutationScope(
  organizationId: string,
  readCollections: StateLockCollection[] = [],
  writeLocks: NonNullable<StateTransactionScope["locks"]> = [],
): StateTransactionScope {
  const collections = [
    "repositoryDesiredStates",
    "audits",
    ...readCollections,
  ] satisfies StateLockCollection[];
  return {
    organizationId,
    collections: [...new Set(collections)],
    appendOnlyCollections: ["audits"],
    locks: [{ collection: "repositoryDesiredStates" }, ...writeLocks],
  };
}

function configurationValidationCollections(
  configuration: RepositoryConfiguration,
): StateLockCollection[] {
  return [
    "agents",
    ...(configuration.emailIngestion?.accounts.some((account) => account.credentialId)
      ? ["emailCredentials" as const]
      : []),
    ...(configuration.azureDevOpsIngestion?.accounts.some((account) => account.credentialId)
      ? ["azureDevOpsCredentials" as const]
      : []),
  ];
}

export class ConfigurationStore {
  private readonly validation: ConfigurationValidator;

  constructor(private readonly context: StoreContext) {
    this.validation = new ConfigurationValidator(
      context.compatibilityMonitorAgentIds,
    );
  }

  async getRepositoryDesiredState(organizationId = DEFAULT_ORGANIZATION_ID): Promise<RepositoryDesiredState> {
    const desiredState = await this.context.findLatestDesiredState(organizationId);
    if (desiredState) return RepositoryDesiredStateSchema.parse(desiredState);
    return this.context.mutate(
      (data) => desiredStateFor(data, organizationId),
      {
        organizationId,
        collections: ["repositoryDesiredStates"],
        locks: [{ collection: "repositoryDesiredStates" }],
      },
    );
  }

  async listHubSourceSummaries(
    organizationId: string,
  ): Promise<HubSourceSummary[]> {
    const [desiredStateDocument, runtime] = await Promise.all([
      this.context.findLatestDesiredState(organizationId),
      this.context.read({
        organizationId,
        collections: ["emailAccountStates", "azureDevOpsSourceStates", "odinSources"],
      }),
    ]);
    const desiredState = RepositoryDesiredStateSchema.safeParse(
      desiredStateDocument,
    );
    if (
      !desiredState.success
      || desiredState.data.organizationId !== organizationId
    ) return [];
    return [...runtime.odinSources.map((source): HubSourceSummary => ({ id: source.id, label: source.label, adapterId: "odin", detail: source.repositorySlug, status: source.enabled ? "idle" : "disabled", configurationPath: "/settings?tab=odin" })), ...hubSourceSummaries(
      desiredState.data,
      runtime.emailAccountStates,
      runtime.azureDevOpsSourceStates,
    )];
  }

  async validateRepositoryConfiguration(input: unknown, organizationId: string): Promise<RepositoryConfiguration> {
    const configuration = RepositoryConfigurationSchema.parse(input);
    const data = await this.context.read({
      organizationId,
      collections: configurationValidationCollections(configuration),
    });
    return this.validation.validateConfigurationAgainstData(
      configuration,
      data,
      organizationId,
    );
  }

  async publishRepositoryConfiguration(
    input: ConfigurationPublicationRequest,
    author: string,
    organizationId: string,
  ): Promise<RepositoryDesiredState> {
    const publication = ConfigurationPublicationRequestSchema.parse(input);
    return this.context.mutate((data) => {
      const current = desiredStateFor(data, organizationId);
      assertExpectedRevision(current, publication.expectedRevisionId);
      const configuration = this.validation.validateConfigurationAgainstData(
        publication.configuration,
        data,
        organizationId,
      );
      const next = this.createRevision(
        configuration,
        author,
        organizationId,
        current.authoredAt,
        publication.auditReason,
      );
      appendDesiredState(data, next);
      appendAudit(data, {
        organizationId,
        actor: author,
        action: "configuration.publish",
        targetType: "configuration-revision",
        targetId: next.revisionId,
        reason: publication.auditReason,
        outcome: "succeeded",
        beforeRevisionId: current.revisionId,
        afterRevisionId: next.revisionId,
      });
      return next;
    }, configurationMutationScope(
      organizationId,
      configurationValidationCollections(publication.configuration),
    ));
  }

  createRevision(
    configuration: RepositoryConfiguration,
    author: string,
    organizationId: string,
    after: string | undefined,
    auditReason: string,
  ): RepositoryDesiredState {
    return createRepositoryRevision(
      configuration,
      author,
      organizationId,
      after,
      auditReason,
    );
  }

  async listRepositoryDesiredStateRevisions(
    organizationId: string,
    limit = 100,
  ): Promise<RepositoryDesiredState[]> {
    return (await this.context.read({
      organizationId,
      collections: ["repositoryDesiredStates"],
    })).repositoryDesiredStates
      .filter((state) => state.organizationId === organizationId)
      .sort(compareDesiredStateNewestFirst)
      .slice(0, Math.max(1, Math.min(500, Math.floor(limit))));
  }

  async getRepositoryDesiredStateRevision(
    organizationId: string,
    revisionId: string,
  ): Promise<RepositoryDesiredState | undefined> {
    return (await this.context.read({
      organizationId,
      collections: ["repositoryDesiredStates"],
    })).repositoryDesiredStates.find((state) =>
      state.organizationId === organizationId && state.revisionId === revisionId);
  }

  async rollbackRepositoryDesiredState(
    revisionId: string,
    author: string,
    organizationId: string,
    expectedRevisionId?: string,
  ): Promise<RepositoryDesiredState | undefined> {
    const target = await this.getRepositoryDesiredStateRevision(
      organizationId,
      revisionId,
    );
    if (!target) return undefined;
    return this.context.mutate((data) => {
      const current = desiredStateFor(data, organizationId);
      assertExpectedRevision(current, expectedRevisionId);
      const target = data.repositoryDesiredStates.find((state) =>
        state.organizationId === organizationId && state.revisionId === revisionId);
      if (!target) return undefined;
      const configuration = this.validation.validateConfigurationAgainstData(
        target.configuration,
        data,
        organizationId,
      );
      const next = this.createRevision(
        configuration,
        author,
        organizationId,
        current.authoredAt,
        `Restored configuration from revision ${revisionId}`,
      );
      appendDesiredState(data, next);
      appendAudit(data, {
        organizationId,
        actor: author,
        action: "configuration.rollback",
        targetType: "configuration-revision",
        targetId: revisionId,
        reason: `Restored configuration from revision ${revisionId}`,
        outcome: "succeeded",
        beforeRevisionId: current.revisionId,
        afterRevisionId: next.revisionId,
      });
      return next;
    }, configurationMutationScope(
      organizationId,
      configurationValidationCollections(target.configuration),
    ));
  }

  async saveRepositoryPolicy(
    input: unknown,
    author: string,
    organizationId = DEFAULT_ORGANIZATION_ID,
    expectedRevisionId?: string,
  ): Promise<RepositoryDesiredState> {
    const policy = RepositoryPolicySchema.parse(input);
    return this.context.mutate((data) => {
      const current = desiredStateFor(data, organizationId);
      assertExpectedRevision(current, expectedRevisionId);
      if (current.configuration.providerRegistrations.some(
        (registration) => registration.organizationId !== organizationId,
      )) {
        throw new Error(
          "Provider registration belongs to another tenant.",
        );
      }
      const resolvedScm = resolveRegisteredProviderBinding(
        current.configuration.providerRegistrations,
        policy.scm,
        "scm",
        policy.slug,
      );
      const resolvedTracker = resolveRegisteredProviderBinding(
        current.configuration.providerRegistrations,
        policy.tracker,
        "tracker",
        policy.slug,
      );
      const canonicalPolicy = RepositoryPolicySchema.parse({
        ...policy,
        scm: {
          adapterId: resolvedScm.adapterId,
          registrationId: resolvedScm.registrationId,
        },
        tracker: {
          adapterId: resolvedTracker.adapterId,
          registrationId: resolvedTracker.registrationId,
          ...(resolvedTracker.projectKey
            ? { projectKey: resolvedTracker.projectKey }
            : {}),
          ...(resolvedTracker.closeStatus ? { closeStatus: resolvedTracker.closeStatus } : {}),
        },
      });
      const configuration = upsertRepositoryPolicy(
        current.configuration,
        canonicalPolicy,
      );
      this.validation.validateRepositoryAgainstData(
        canonicalPolicy,
        configuration,
        this.validation.activeTenantAgents(data, organizationId),
      );
      this.validation.validateEmailRoutingTargets(
        configuration.emailIngestion,
        configuration.repositories,
      );
      const next = this.createRevision(
        configuration,
        author,
        organizationId,
        current.authoredAt,
        `Saved repository policy ${policy.slug}`,
      );
      appendDesiredState(data, next);
      appendAudit(data, { organizationId, actor: author, action: "repository-policy.save", targetType: "repository", targetId: policy.slug, outcome: "succeeded", beforeRevisionId: current.revisionId, afterRevisionId: next.revisionId });
      return next;
    }, configurationMutationScope(organizationId, ["agents"]));
  }

  async removeRepositoryPolicy(
    slug: string,
    author: string,
    organizationId = DEFAULT_ORGANIZATION_ID,
    expectedRevisionId?: string,
  ): Promise<RepositoryDesiredState> {
    return this.context.mutate((data) => {
      const current = desiredStateFor(data, organizationId);
      assertExpectedRevision(current, expectedRevisionId);
      const configuration = RepositoryConfigurationSchema.parse({
        ...current.configuration,
        repositories: current.configuration.repositories.filter((policy) => policy.slug !== slug),
      });
      if (configuration.monitorSources.some((source) =>
        source.repositorySlug === slug)) {
        throw new Error(`Repository ${slug} is still referenced by a monitor source.`);
      }
      this.validation.validateEmailRoutingTargets(
        configuration.emailIngestion,
        configuration.repositories,
      );
      const next = this.createRevision(
        configuration,
        author,
        organizationId,
        current.authoredAt,
        `Removed repository policy ${slug}`,
      );
      appendDesiredState(data, next);
      appendAudit(data, { organizationId, actor: author, action: "repository-policy.remove", targetType: "repository", targetId: slug, outcome: "succeeded", beforeRevisionId: current.revisionId, afterRevisionId: next.revisionId });
      return next;
    }, configurationMutationScope(organizationId));
  }

  async saveProviderRegistration(
    input: ProviderRegistrationInput,
    author: string,
    organizationId: string,
    expectedRevisionId?: string,
  ): Promise<RepositoryDesiredState> {
    const parsed = ProviderRegistrationInputSchema.parse(input);
    if (
      !providerSupportsRole(parsed.adapterId, "scm")
      && !providerSupportsRole(parsed.adapterId, "tracker")
    ) {
      throw new Error(
        `Provider adapter ${parsed.adapterId} is not bundled in this release.`,
      );
    }
    return this.context.mutate((data) => {
      const current = desiredStateFor(data, organizationId);
      assertExpectedRevision(current, expectedRevisionId);
      const existing = parsed.id
        ? current.configuration.providerRegistrations.find(
          (item) => item.id === parsed.id,
        )
        : undefined;
      if (parsed.id && !existing) {
        throw new Error("Provider registration is not available in this tenant.");
      }
      const now = new Date().toISOString();
      const registration = ProviderRegistrationSchema.parse({
        ...parsed,
        id: parsed.id ?? `prg_${randomUUID()}`,
        organizationId,
        createdAt: existing?.createdAt ?? now,
        updatedAt: now,
      });
      const configuration = RepositoryConfigurationSchema.parse({
        ...current.configuration,
        providerRegistrations: current.configuration.providerRegistrations.filter((item) => item.id !== registration.id).concat(registration),
      });
      if (registration.enabled) {
        for (const repository of configuration.repositories) {
          if (repository.scm.registrationId === registration.id) {
            resolveRegisteredProviderBinding(
              configuration.providerRegistrations,
              repository.scm,
              "scm",
              repository.slug,
            );
          }
          if (repository.tracker.registrationId === registration.id) {
            resolveRegisteredProviderBinding(
              configuration.providerRegistrations,
              repository.tracker,
              "tracker",
              repository.slug,
            );
          }
        }
      }
      const next = this.createRevision(
        configuration,
        author,
        organizationId,
        current.authoredAt,
        `${existing ? "Updated" : "Created"} provider registration ${registration.id}`,
      );
      appendDesiredState(data, next);
      const action = !existing
        ? "provider-registration.create"
        : existing.enabled !== registration.enabled
          ? registration.enabled
            ? "provider-registration.enable"
            : "provider-registration.disable"
          : "provider-registration.update";
      appendAudit(data, { organizationId, actor: author, action, targetType: "provider-registration", targetId: registration.id, outcome: "succeeded", beforeRevisionId: current.revisionId, afterRevisionId: next.revisionId });
      return next;
    }, configurationMutationScope(organizationId));
  }

  async removeProviderRegistration(
    id: string,
    author: string,
    organizationId: string,
    expectedRevisionId?: string,
  ): Promise<RepositoryDesiredState | undefined> {
    const registrationId = ProviderRegistrationIdSchema.parse(id);
    return this.context.mutate((data) => {
      const current = desiredStateFor(data, organizationId);
      assertExpectedRevision(current, expectedRevisionId);
      if (!current.configuration.providerRegistrations.some((item) => item.id === registrationId)) return undefined;
      if (current.configuration.repositories.some((policy) => policy.scm.registrationId === registrationId || policy.tracker.registrationId === registrationId)) {
        throw new Error("Provider registration is still referenced by a repository policy.");
      }
      const configuration = RepositoryConfigurationSchema.parse({ ...current.configuration, providerRegistrations: current.configuration.providerRegistrations.filter((item) => item.id !== registrationId) });
      const next = this.createRevision(
        configuration,
        author,
        organizationId,
        current.authoredAt,
        `Removed provider registration ${registrationId}`,
      );
      appendDesiredState(data, next);
      appendAudit(data, { organizationId, actor: author, action: "provider-registration.remove", targetType: "provider-registration", targetId: registrationId, outcome: "succeeded", beforeRevisionId: current.revisionId, afterRevisionId: next.revisionId });
      return next;
    }, configurationMutationScope(organizationId));
  }

  async saveMonitorSource(
    input: MonitorSourceDefinition,
    author: string,
    organizationId: string,
    expectedRevisionId?: string,
  ): Promise<RepositoryDesiredState> {
    const source = MonitorSourceDefinitionSchema.parse(input);
    return this.context.mutate((data) => {
      const current = desiredStateFor(data, organizationId);
      assertExpectedRevision(current, expectedRevisionId);
      const configuration = RepositoryConfigurationSchema.parse({ ...current.configuration, monitorSources: current.configuration.monitorSources.filter((item) => item.id !== source.id).concat(source) });
      this.validation.validateMonitorSourceAgainstData(
        source,
        configuration,
        this.validation.activeTenantAgents(data, organizationId),
      );
      const next = this.createRevision(
        configuration,
        author,
        organizationId,
        current.authoredAt,
        `Saved monitor source ${source.id}`,
      );
      appendDesiredState(data, next);
      appendAudit(data, { organizationId, actor: author, action: "monitor-source.save", targetType: "monitor-source", targetId: source.id, outcome: "succeeded", beforeRevisionId: current.revisionId, afterRevisionId: next.revisionId });
      return next;
    }, configurationMutationScope(organizationId, ["agents"]));
  }

  async removeMonitorSource(
    id: string,
    author: string,
    organizationId: string,
    expectedRevisionId?: string,
  ): Promise<RepositoryDesiredState | undefined> {
    return this.context.mutate((data) => {
      const current = desiredStateFor(data, organizationId);
      assertExpectedRevision(current, expectedRevisionId);
      if (!current.configuration.monitorSources.some((item) => item.id === id)) return undefined;
      const configuration = RepositoryConfigurationSchema.parse({ ...current.configuration, monitorSources: current.configuration.monitorSources.filter((item) => item.id !== id) });
      const next = this.createRevision(
        configuration,
        author,
        organizationId,
        current.authoredAt,
        `Removed monitor source ${id}`,
      );
      appendDesiredState(data, next);
      appendAudit(data, { organizationId, actor: author, action: "monitor-source.remove", targetType: "monitor-source", targetId: id, outcome: "succeeded", beforeRevisionId: current.revisionId, afterRevisionId: next.revisionId });
      return next;
    }, configurationMutationScope(organizationId));
  }

  async saveStationPolicy(
    input: unknown,
    author: string,
    organizationId: string,
    expectedRevisionId?: string,
  ): Promise<RepositoryDesiredState> {
    const station = StationPolicySchema.parse(input);
    const stationReadCollections: StateLockCollection[] = [
      "agents",
      ...(station.rolloutRing === "stable" && station.requestedVersion
        ? ["observedStates" as const, "devices" as const]
        : []),
    ];
    return this.context.mutate((data) => {
      const current = desiredStateFor(data, organizationId);
      assertExpectedRevision(current, expectedRevisionId);
      const enrolled = data.agents.find((agent) => agent.id === station.stationId && agent.organizationId === organizationId);
      if (!enrolled) throw new Error("Station policy must target an enrolled agent in this tenant.");
      if (station.rolloutRing === "canary" && enrolled.type !== "developer") throw new Error("The canary rollout ring must target a developer station.");
      if (station.rolloutRing === "canary" && current.configuration.stations.some((item) =>
        item.stationId !== station.stationId
        && item.rolloutRing === "canary"
        && data.agents.some((agent) => agent.id === item.stationId && agent.type === "developer"))) {
        throw new Error("Only one developer station may hold the canary rollout ring for a tenant.");
      }
      const prior = current.configuration.stations.find((item) => item.stationId === station.stationId);
      if (station.rolloutRing === "stable" && station.requestedVersion && station.requestedVersion !== prior?.requestedVersion) {
        const canary = current.configuration.stations.find((item) => item.rolloutRing === "canary" && item.requestedVersion === station.requestedVersion);
        const canaryObserved = canary ? data.observedStates.find((item) => item.organizationId === organizationId && item.agentId === canary.stationId) : undefined;
        const canaryAgent = canary ? data.agents.find((agent) =>
          agent.organizationId === organizationId
          && agent.id === canary.stationId) : undefined;
        const canaryDevice = canaryAgent?.deviceId
          ? data.devices.find((device) =>
              device.organizationId === organizationId
              && device.deviceId === canaryAgent.deviceId)
          : undefined;
        if (!canary || !canaryReleaseHealthy(
          canaryObserved,
          station.requestedVersion,
          canaryDevice?.identityState === "bound",
        )) {
          throw new Error(`Version ${station.requestedVersion} cannot enter stable until the designated canary reports healthy.`);
        }
      }
      const configuration = RepositoryConfigurationSchema.parse({ ...current.configuration, stations: current.configuration.stations.filter((item) => item.stationId !== station.stationId).concat(station) });
      const agents = this.validation.activeTenantAgents(data, organizationId);
      this.validation.validateStationAgainstAgents(station, agents);
      for (const repository of configuration.repositories) {
        if (repository.checkoutSelections.some((selection) =>
          selection.stationId === station.stationId)) {
          this.validation.validateCheckoutSelections(repository, configuration, agents);
        }
      }
      enrolled.displayName = station.displayName;
      const next = this.createRevision(
        configuration,
        author,
        organizationId,
        current.authoredAt,
        `Saved station policy ${station.stationId}`,
      );
      appendDesiredState(data, next);
      appendAudit(data, { organizationId, actor: author, action: "station-policy.save", targetType: "agent", targetId: station.stationId, outcome: "succeeded", beforeRevisionId: current.revisionId, afterRevisionId: next.revisionId });
      return next;
    }, configurationMutationScope(
      organizationId,
      stationReadCollections,
      [{ collection: "agents", ids: [station.stationId] }],
    ));
  }

  async stageAgentRelease(
    input: AgentReleaseCanaryRequest,
    author: string,
    organizationId: string,
    expectedRevisionId?: string,
  ): Promise<RepositoryDesiredState> {
    const rollout = AgentReleaseCanaryRequestSchema.parse(input);
    return this.context.mutate((data) => {
      const current = desiredStateFor(data, organizationId);
      assertExpectedRevision(current, expectedRevisionId);
      const agents = data.agents.filter((agent) => agent.organizationId === organizationId && agent.status === "active");
      const canary = agents.find((agent) => agent.id === rollout.canaryAgentId && agent.type === "developer");
      if (!canary) throw new Error("The canary must be an active developer station in this tenant.");
      const canaryEndpointIds = new Set(agents
        .filter((agent) => canary.deviceId
          ? agent.deviceId === canary.deviceId
          : agent.id === canary.id)
        .map((agent) => agent.id));
      const now = new Date().toISOString();
      const stations = agents.map((agent) => {
        const prior = current.configuration.stations.find((station) => station.stationId === agent.id);
        return StationPolicySchema.parse({
          ...prior,
          stationId: agent.id,
          displayName: prior?.displayName ?? agent.displayName,
          sourceFolders: prior?.sourceFolders ?? [],
          worktreeRoot: prior?.worktreeRoot,
          maxConcurrentInvestigations: prior?.maxConcurrentInvestigations ?? 1,
          requestedVersion: canaryEndpointIds.has(agent.id) ? rollout.version : prior?.requestedVersion,
          minimumVersion: canaryEndpointIds.has(agent.id) ? rollout.minimumVersion : prior?.minimumVersion,
          updatePolicy: canaryEndpointIds.has(agent.id) ? rollout.updatePolicy : prior?.updatePolicy ?? "drain",
          rolloutRing: canaryEndpointIds.has(agent.id) ? "canary" : "stable",
        });
      });
      const configuration = RepositoryConfigurationSchema.parse({
        ...current.configuration,
        stations,
        agentRelease: { ...rollout, phase: "canary", startedAt: now },
      });
      const next = this.createRevision(
        configuration,
        author,
        organizationId,
        current.authoredAt,
        `Staged canary Device release ${rollout.version}`,
      );
      appendDesiredState(data, next);
      appendAudit(data, { organizationId, actor: author, action: "agent-release.stage-canary", targetType: "agent-release", targetId: rollout.version, reason: `Canary ${canary.id}`, outcome: "succeeded", beforeRevisionId: current.revisionId, afterRevisionId: next.revisionId });
      return next;
    }, configurationMutationScope(organizationId, ["agents"]));
  }

  async promoteAgentRelease(
    input: AgentReleaseStableRequest,
    author: string,
    organizationId: string,
    expectedRevisionId?: string,
  ): Promise<RepositoryDesiredState> {
    const promotion = AgentReleaseStableRequestSchema.parse(input);
    return this.context.mutate((data) => {
      const current = desiredStateFor(data, organizationId);
      assertExpectedRevision(current, expectedRevisionId);
      const rollout = current.configuration.agentRelease;
      if (!rollout || rollout.version !== promotion.version || rollout.phase !== "canary") {
        throw new Error(`Version ${promotion.version} is not the tenant's active canary release.`);
      }
      const canaryObserved = data.observedStates.find((item) => item.organizationId === organizationId && item.agentId === rollout.canaryAgentId);
      const canary = data.agents.find((agent) =>
        agent.organizationId === organizationId
        && agent.id === rollout.canaryAgentId);
      const canaryDevice = canary?.deviceId
        ? data.devices.find((device) =>
            device.organizationId === organizationId
            && device.deviceId === canary.deviceId)
        : undefined;
      if (!canaryReleaseHealthy(
        canaryObserved,
        promotion.version,
        canaryDevice?.identityState === "bound",
      )) {
        throw new Error(`Version ${promotion.version} cannot enter stable until the designated canary reports healthy.`);
      }
      const agents = data.agents.filter((agent) => agent.organizationId === organizationId && agent.status === "active");
      const canaryDeviceId = agents.find((agent) => agent.id === rollout.canaryAgentId)?.deviceId;
      const stations = agents.map((agent) => {
        const prior = current.configuration.stations.find((station) => station.stationId === agent.id);
        return StationPolicySchema.parse({
          ...prior,
          stationId: agent.id,
          displayName: prior?.displayName ?? agent.displayName,
          sourceFolders: prior?.sourceFolders ?? [],
          worktreeRoot: prior?.worktreeRoot,
          maxConcurrentInvestigations: prior?.maxConcurrentInvestigations ?? 1,
          requestedVersion: promotion.version,
          minimumVersion: rollout.minimumVersion,
          updatePolicy: rollout.updatePolicy,
          rolloutRing: agent.id === rollout.canaryAgentId
            || Boolean(canaryDeviceId && agent.deviceId === canaryDeviceId)
            ? "canary"
            : "stable",
        });
      });
      const now = new Date().toISOString();
      const configuration = RepositoryConfigurationSchema.parse({
        ...current.configuration,
        stations,
        agentRelease: { ...rollout, phase: "stable", promotedAt: now },
      });
      const next = this.createRevision(
        configuration,
        author,
        organizationId,
        current.authoredAt,
        `Promoted Device release ${promotion.version} to stable`,
      );
      appendDesiredState(data, next);
      appendAudit(data, { organizationId, actor: author, action: "agent-release.promote-stable", targetType: "agent-release", targetId: promotion.version, outcome: "succeeded", beforeRevisionId: current.revisionId, afterRevisionId: next.revisionId });
      return next;
    }, configurationMutationScope(
      organizationId,
      ["agents", "observedStates", "devices"],
    ));
  }

  async ensureActiveAgentReleasePolicy(agentId: string, author: string, organizationId: string): Promise<RepositoryDesiredState | undefined> {
    return this.context.mutate((data) => {
      const current = desiredStateFor(data, organizationId);
      const rollout = current.configuration.agentRelease;
      const agent = data.agents.find((candidate) => candidate.organizationId === organizationId && candidate.id === agentId && candidate.status === "active");
      if (!rollout || rollout.phase !== "stable" || !agent) return undefined;
      const prior = current.configuration.stations.find((station) => station.stationId === agent.id);
      const canaryDeviceId = data.agents.find((candidate) =>
        candidate.organizationId === organizationId
        && candidate.id === rollout.canaryAgentId)?.deviceId;
      if (prior?.requestedVersion === rollout.version && prior.minimumVersion === rollout.minimumVersion) return undefined;
      const station = StationPolicySchema.parse({
        ...prior,
        stationId: agent.id,
        displayName: prior?.displayName ?? agent.displayName,
        sourceFolders: prior?.sourceFolders ?? [],
        worktreeRoot: prior?.worktreeRoot,
        maxConcurrentInvestigations: prior?.maxConcurrentInvestigations ?? 1,
        requestedVersion: rollout.version,
        minimumVersion: rollout.minimumVersion,
        updatePolicy: rollout.updatePolicy,
        rolloutRing: agent.id === rollout.canaryAgentId
          || Boolean(canaryDeviceId && agent.deviceId === canaryDeviceId)
          ? "canary"
          : "stable",
      });
      const configuration = RepositoryConfigurationSchema.parse({ ...current.configuration, stations: current.configuration.stations.filter((item) => item.stationId !== agent.id).concat(station) });
      const next = this.createRevision(
        configuration,
        author,
        organizationId,
        current.authoredAt,
        `Applied stable Device release ${rollout.version} to ${agent.id}`,
      );
      appendDesiredState(data, next);
      appendAudit(data, { organizationId, actor: author, action: "agent-release.enroll-active-agent", targetType: "agent", targetId: agent.id, reason: `Applied stable agent release ${rollout.version}`, outcome: "succeeded", beforeRevisionId: current.revisionId, afterRevisionId: next.revisionId });
      return next;
    }, configurationMutationScope(organizationId, ["agents"]));
  }

  async setRepositoryCheckoutPath(
    slug: string,
    stationId: string,
    localPath: string,
    author: string,
    organizationId = DEFAULT_ORGANIZATION_ID,
    expectedRevisionId?: string,
  ): Promise<RepositoryDesiredState | undefined> {
    return this.context.mutate((data) => {
      const current = desiredStateFor(data, organizationId);
      assertExpectedRevision(current, expectedRevisionId);
      const existing = current.configuration.repositories.find((policy) => policy.slug === slug);
      if (!existing) return undefined;
      const checkoutSelections = existing.checkoutSelections
        .filter((selection) => selection.stationId !== stationId)
        .concat({ stationId, path: localPath });
      const configuration = upsertRepositoryPolicy(current.configuration, { ...existing, checkoutSelections });
      const repository = configuration.repositories.find((policy) =>
        policy.slug === slug);
      if (!repository) return undefined;
      this.validation.validateCheckoutSelections(
        repository,
        configuration,
        this.validation.activeTenantAgents(data, organizationId),
      );
      const next = this.createRevision(
        configuration,
        author,
        organizationId,
        current.authoredAt,
        `Selected checkout for ${slug} on ${stationId}`,
      );
      appendDesiredState(data, next);
      appendAudit(data, { organizationId, actor: author, action: "repository-checkout.select", targetType: "repository", targetId: slug, reason: `Selected checkout for ${stationId}`, outcome: "succeeded", beforeRevisionId: current.revisionId, afterRevisionId: next.revisionId });
      return next;
    }, configurationMutationScope(organizationId, ["agents"]));
  }
}

export function hubSourceSummaries(
  desiredState: RepositoryDesiredState,
  emailStates: Awaited<ReturnType<StoreContext["read"]>>["emailAccountStates"],
  azureStates: Awaited<ReturnType<StoreContext["read"]>>["azureDevOpsSourceStates"],
): HubSourceSummary[] {
  const email = desiredState.configuration.emailIngestion;
  const emailSources = (email?.filters ?? []).map((filter) => {
    const accounts = (email?.accounts ?? []).filter((account) =>
      account.filterIds.includes(filter.id));
    const enabledAccounts = accounts.filter((account) => account.enabled);
    const states = enabledAccounts.flatMap((account) => {
      const state = emailStates.find((candidate) =>
        candidate.organizationId === desiredState.organizationId
        && candidate.accountId === account.id);
      return state ? [state] : [];
    });
    return {
      id: filter.id,
      label: filter.label,
      adapterId: "email" as const,
      detail: `${sourceLabels(accounts.map((account) => account.label), "No mailbox assigned")} · ${routingTarget(filter.target)}`,
      status: hubSourceStatus(
        filter.enabled,
        enabledAccounts.length,
        states.map((state) => state.health.state),
      ),
      configurationPath: "/settings?tab=email&section=filters",
      ...latestActivity(states.map((state) =>
        state.health.lastSuccessfulPollAt)),
    };
  });
  const azure = desiredState.configuration.azureDevOpsIngestion;
  const azureSources = (azure?.filters ?? []).map((filter) => {
    const sources = (azure?.sources ?? []).filter((source) =>
      source.filterIds.includes(filter.id));
    const enabledSources = sources.filter((source) => {
      const account = azure?.accounts.find((candidate) =>
        candidate.id === source.accountId);
      return source.enabled && account?.enabled;
    });
    const states = enabledSources.flatMap((source) => {
      const state = azureStates.find((candidate) =>
        candidate.organizationId === desiredState.organizationId
        && candidate.sourceId === source.id);
      return state ? [state] : [];
    });
    return {
      id: filter.id,
      label: filter.label,
      adapterId: "azure-devops" as const,
      detail: `${sourceLabels(sources.map((source) => source.label), "No project monitor assigned")} · ${routingTarget(filter.target)}`,
      status: hubSourceStatus(
        filter.enabled,
        enabledSources.length,
        states.map((state) => state.health.state),
      ),
      configurationPath: "/settings?tab=azure-devops&section=filters",
      ...latestActivity(states.map((state) =>
        state.health.lastSuccessfulPollAt)),
    };
  });
  return [...emailSources, ...azureSources];
}

function hubSourceStatus(
  enabled: boolean,
  enabledBindings: number,
  states: Array<"unknown" | "healthy" | "degraded" | "failed">,
): SourceHealth["status"] {
  if (!enabled) return "disabled";
  if (enabledBindings === 0 || states.length !== enabledBindings) return "idle";
  if (states.includes("failed")) return "offline";
  if (states.includes("degraded") || states.includes("unknown")) return "idle";
  return "online";
}

function sourceLabels(labels: string[], empty: string): string {
  const unique = [...new Set(labels)];
  return unique.length ? unique.join(", ") : empty;
}

function routingTarget(target: { kind: "repository"; repositorySlug: string } | { kind: "service"; service: string }): string {
  return target.kind === "repository" ? target.repositorySlug : target.service;
}

function latestActivity(values: Array<string | undefined>): { lastActivityAt?: string } {
  const lastActivityAt = values
    .filter((value): value is string => Boolean(value))
    .sort((left, right) => right.localeCompare(left))[0];
  return lastActivityAt ? { lastActivityAt } : {};
}

function canaryReleaseHealthy(
  observed: AgentObservedState | undefined,
  version: string,
  deviceBound: boolean,
): boolean {
  const release = observed?.deviceUpdate;
  const wholeDeviceHealthy = release?.currentVersion === version
    && release.desiredVersion === version
    && release.state === "healthy"
    && Object.values(release.componentHealth).length > 0
    && Object.values(release.componentHealth).every((health) => health === "healthy");
  if (wholeDeviceHealthy) return true;
  return !deviceBound
    && observed?.update?.currentVersion === version
    && observed.update.state === "healthy";
}

export function assertExpectedRevision(
  current: Pick<RepositoryDesiredState, "revisionId">,
  expectedRevisionId: string | undefined,
): void {
  if (
    expectedRevisionId
    && current.revisionId !== expectedRevisionId
  ) {
    throw new ConfigurationRevisionConflictError(current.revisionId);
  }
}
