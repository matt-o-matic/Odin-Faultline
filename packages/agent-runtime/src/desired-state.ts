import { realpath } from "node:fs/promises";
import { basename, dirname, isAbsolute, relative, resolve, sep } from "node:path";
import {
  AgentReleaseRolloutSchema,
  AzureDevOpsIngestionConfigurationSchema,
  DeviceReleaseOverrideSchema,
  EmailIngestionConfigurationSchema,
  MonitorSourceDefinitionSchema,
  ProviderRegistrationSchema,
  RepositoryConfigurationSchema,
  RepositoryDesiredStateEnvelopeSchema,
  RepositoryDesiredStateSchema,
  RepositoryPolicySchema,
  RetentionPolicySchema,
  StationPolicySchema,
  TriagePolicySchema,
  type AgentInventory,
  type AgentReleaseControl,
  type RepositoryConfiguration,
  type RepositoryDesiredState,
} from "@faultline/contracts";

export interface ConfigurationEntityFailure {
  entityType: string;
  entityId?: string;
  reason: string;
}

export type DesiredStateValidation =
  | {
      accepted: true;
      state: RepositoryDesiredState;
      releaseControl?: AgentReleaseControl;
      configurationFailures: ConfigurationEntityFailure[];
    }
  | {
      accepted: false;
      revisionId?: string;
      reason: string;
      releaseControl?: AgentReleaseControl;
    };

export async function validateDesiredState(input: unknown, options: {
  agent: AgentInventory;
  previous?: RepositoryDesiredState;
}): Promise<DesiredStateValidation> {
  const envelope = RepositoryDesiredStateEnvelopeSchema.safeParse(input);
  if (!envelope.success) {
    return {
      accepted: false,
      reason: `Desired-state envelope validation failed: ${envelope.error.issues[0]?.message ?? "unknown field"}`,
    };
  }
  const releaseControl = envelope.data.organizationId === options.agent.organizationId
    && envelope.data.releaseControl?.stationId === options.agent.id
    ? envelope.data.releaseControl
    : undefined;
  if (envelope.data.organizationId !== options.agent.organizationId) {
    return {
      accepted: false,
      revisionId: envelope.data.revisionId,
      reason: "Desired state belongs to a different organization.",
    };
  }
  const compatible = compatibleConfiguration(
    envelope.data.configuration,
    options.previous?.configuration,
  );
  const parsed = RepositoryDesiredStateSchema.safeParse({
    ...(input as Record<string, unknown>),
    configuration: compatible.configuration,
  });
  if (!parsed.success) {
    return {
      accepted: false,
      revisionId: envelope.data.revisionId,
      reason: `Desired-state schema validation failed: ${parsed.error.issues[0]?.message ?? "unknown field"}`,
      releaseControl,
    };
  }
  const state = parsed.data;
  if (
    options.previous
    && state.revisionId !== options.previous.revisionId
    && new Date(state.authoredAt).getTime()
      <= new Date(options.previous.authoredAt).getTime()
  ) {
    return { accepted: false, revisionId: state.revisionId, reason: "Desired state is older than the currently applied revision.", releaseControl };
  }

  const capabilityIds = new Set(options.agent.capabilities.map((capability) => capability.id));
  const station = state.configuration.stations.find((candidate) => candidate.stationId === options.agent.id);
  const unsupportedEnabledCapability = station?.enabledCapabilities.find((capability) => !capabilityIds.has(capability));
  if (unsupportedEnabledCapability) {
    return { accepted: false, revisionId: state.revisionId, reason: `Enabled capability ${unsupportedEnabledCapability} is not advertised by this agent.`, releaseControl };
  }
  if (options.agent.type === "developer" && station) {
    const invalidRoot = station.sourceFolders.find((path) => !safeAbsolute(path));
    if (invalidRoot) return { accepted: false, revisionId: state.revisionId, reason: `Source folder is not a normalized absolute path: ${invalidRoot}`, releaseControl };
    if (station.worktreeRoot && !safeAbsolute(station.worktreeRoot)) return { accepted: false, revisionId: state.revisionId, reason: "Worktree root must be a normalized absolute path.", releaseControl };
    for (const policy of state.configuration.repositories) {
      if (policy.eligibleStationIds.length > 0 && !policy.eligibleStationIds.includes(options.agent.id)) continue;
      const unsafeInstruction = policy.setupDocs.find(
        (path) => !safeRepositoryRelativePath(path),
      );
      if (unsafeInstruction) {
        return { accepted: false, revisionId: state.revisionId, reason: `Repository ${policy.slug} contains an unsafe instruction-document path.`, releaseControl };
      }
      const unsafeVerificationPath = [
        ...policy.verification.focused.flatMap((focused) => focused.paths),
        ...policy.verification.uiPaths,
      ].find((path) => !safeRepositoryRelativePath(path));
      if (unsafeVerificationPath) {
        return { accepted: false, revisionId: state.revisionId, reason: `Repository ${policy.slug} contains an unsafe verification path.`, releaseControl };
      }
      if (!capabilityIds.has(`provider.${policy.scm.adapterId}`)) {
        return { accepted: false, revisionId: state.revisionId, reason: `SCM adapter ${policy.scm.adapterId} is not supported by this station.`, releaseControl };
      }
      if (!capabilityIds.has(`tracker.${policy.tracker.adapterId}`)) {
        return { accepted: false, revisionId: state.revisionId, reason: `Tracker adapter ${policy.tracker.adapterId} is not supported by this station.`, releaseControl };
      }
      const checkout = policy.checkoutSelections.find((selection) => selection.stationId === options.agent.id)?.path;
      if (checkout && !(await insideAny(station.sourceFolders, checkout))) {
        return { accepted: false, revisionId: state.revisionId, reason: `Checkout for ${policy.slug} escapes the station source folders.`, releaseControl };
      }
    }
    const hasEngineCapabilities = [...capabilityIds].some(
      (capability) => capability.startsWith("engine."),
    );
    if (hasEngineCapabilities
      && !capabilityIds.has(`engine.${station.engineSettings.adapterId}`)) {
      return { accepted: false, revisionId: state.revisionId, reason: `Engine adapter ${station.engineSettings.adapterId} is not supported by this station.`, releaseControl };
    }
    const unsupportedRouteAdapter = Object.values(
      station.engineRouting.routes,
    ).find((route) =>
      route?.adapterId
      && !capabilityIds.has(`engine.${route.adapterId}`));
    if (unsupportedRouteAdapter?.adapterId) {
      return {
        accepted: false,
        revisionId: state.revisionId,
        reason: `Engine routing adapter ${unsupportedRouteAdapter.adapterId} is not supported by this station.`,
        releaseControl,
      };
    }
  }

  if (options.agent.type === "monitor") {
    for (const source of state.configuration.monitorSources) {
      if (!source.monitorAgentIds.includes(options.agent.id)) continue;
      if (!capabilityIds.has(`monitor.source.${source.adapterId}`)) {
        return { accepted: false, revisionId: state.revisionId, reason: `Source adapter ${source.adapterId} is not supported by this monitor.`, releaseControl };
      }
      if (source.adapterId === "flat-file" && source.paths.some((path) => !safeAbsolute(path))) {
        return { accepted: false, revisionId: state.revisionId, reason: `Flat-file source ${source.id} contains a non-absolute or non-normalized path.`, releaseControl };
      }
    }
  }
  return {
    accepted: true,
    state,
    releaseControl,
    configurationFailures: compatible.failures,
  };
}

function compatibleConfiguration(
  input: unknown,
  previous?: RepositoryConfiguration,
): {
  configuration: RepositoryConfiguration;
  failures: ConfigurationEntityFailure[];
} {
  const value = input && typeof input === "object" && !Array.isArray(input)
    ? input as Record<string, unknown>
    : {};
  const fallback = previous ?? RepositoryConfigurationSchema.parse({});
  const failures: ConfigurationEntityFailure[] = [];
  const repositories = compatibleEntities(
    value.repositories,
    RepositoryPolicySchema,
    fallback.repositories,
    "repository",
    (entity) => stringField(entity, "slug"),
    failures,
  );
  const stations = compatibleEntities(
    value.stations,
    StationPolicySchema,
    fallback.stations,
    "station",
    (entity) => stringField(entity, "stationId"),
    failures,
  );
  const monitorSources = compatibleEntities(
    value.monitorSources,
    MonitorSourceDefinitionSchema,
    fallback.monitorSources,
    "monitor-source",
    (entity) => stringField(entity, "id"),
    failures,
  );
  const providerRegistrations = compatibleEntities(
    value.providerRegistrations,
    ProviderRegistrationSchema,
    fallback.providerRegistrations,
    "provider-registration",
    (entity) => stringField(entity, "id"),
    failures,
  );
  const deviceReleaseOverrides = compatibleEntities(
    value.deviceReleaseOverrides,
    DeviceReleaseOverrideSchema,
    fallback.deviceReleaseOverrides,
    "device-release-override",
    (entity) => {
      const platform = stringField(entity, "platform");
      const architecture = stringField(entity, "architecture");
      return platform && architecture ? `${platform}:${architecture}` : undefined;
    },
    failures,
  );
  const configuration = RepositoryConfigurationSchema.parse({
    repositories,
    stations,
    monitorSources,
    providerRegistrations,
    deviceReleaseOverrides,
    retention: compatibleValue(
      value.retention,
      RetentionPolicySchema,
      fallback.retention,
      "retention",
      failures,
    ),
    triage: compatibleValue(
      value.triage,
      TriagePolicySchema,
      fallback.triage,
      "triage",
      failures,
    ),
    agentRelease: compatibleOptionalValue(
      value.agentRelease,
      AgentReleaseRolloutSchema,
      fallback.agentRelease,
      "agent-release",
      failures,
    ),
    emailIngestion: compatibleOptionalValue(
      value.emailIngestion,
      EmailIngestionConfigurationSchema,
      fallback.emailIngestion,
      "email-ingestion",
      failures,
    ),
    azureDevOpsIngestion: compatibleOptionalValue(
      value.azureDevOpsIngestion,
      AzureDevOpsIngestionConfigurationSchema,
      fallback.azureDevOpsIngestion,
      "azure-devops-ingestion",
      failures,
    ),
  });
  return { configuration, failures };
}

interface CompatibleSchema<Value> {
  safeParse(input: unknown):
    | { success: true; data: Value }
    | { success: false; error: { issues: Array<{ message: string }> } };
}

function compatibleEntities<Value>(
  input: unknown,
  schema: CompatibleSchema<Value>,
  previous: Value[],
  entityType: string,
  identify: (value: unknown) => string | undefined,
  failures: ConfigurationEntityFailure[],
): Value[] {
  if (!Array.isArray(input)) {
    failures.push({ entityType, reason: "Expected an array." });
    return previous;
  }
  const priorById = new Map(previous.flatMap((entity) => {
    const id = identify(entity);
    return id ? [[id, entity] as const] : [];
  }));
  return input.flatMap((entity) => {
    const parsed = schema.safeParse(entity);
    if (parsed.success) return [parsed.data];
    const entityId = identify(entity);
    failures.push({
      entityType,
      entityId,
      reason: parsed.error.issues[0]?.message ?? "Invalid entity.",
    });
    const prior = entityId ? priorById.get(entityId) : undefined;
    return prior ? [prior] : [];
  });
}

function compatibleValue<Value>(
  input: unknown,
  schema: CompatibleSchema<Value>,
  previous: Value,
  entityType: string,
  failures: ConfigurationEntityFailure[],
): Value {
  const parsed = schema.safeParse(input);
  if (parsed.success) return parsed.data;
  failures.push({
    entityType,
    reason: parsed.error.issues[0]?.message ?? "Invalid configuration.",
  });
  return previous;
}

function compatibleOptionalValue<Value>(
  input: unknown,
  schema: CompatibleSchema<Value>,
  previous: Value | undefined,
  entityType: string,
  failures: ConfigurationEntityFailure[],
): Value | undefined {
  if (input === undefined) return undefined;
  const parsed = schema.safeParse(input);
  if (parsed.success) return parsed.data;
  failures.push({
    entityType,
    reason: parsed.error.issues[0]?.message ?? "Invalid configuration.",
  });
  return previous;
}

function stringField(input: unknown, field: string): string | undefined {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return undefined;
  }
  const value = (input as Record<string, unknown>)[field];
  return typeof value === "string" ? value : undefined;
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

function safeAbsolute(path: string): boolean {
  return isAbsolute(path) && !path.replace(/\\/g, "/").split("/").includes("..") && !path.includes("\0");
}

async function insideAny(roots: string[], target: string): Promise<boolean> {
  if (!safeAbsolute(target)) return false;
  let resolvedTarget: string;
  try { resolvedTarget = await canonical(target); } catch { return false; }
  for (const root of roots) {
    if (!safeAbsolute(root)) continue;
    let resolvedRoot: string;
    try { resolvedRoot = await canonical(root); } catch { continue; }
    const candidate = relative(resolvedRoot, resolvedTarget);
    if (candidate === "" || (candidate !== ".." && !candidate.startsWith(`..${sep}`) && !isAbsolute(candidate))) return true;
  }
  return false;
}

async function canonical(path: string): Promise<string> {
  let candidate = resolve(path);
  const missing: string[] = [];
  for (;;) {
    try {
      return resolve(await realpath(candidate), ...missing);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      const parent = dirname(candidate);
      if (parent === candidate) return resolve(path);
      missing.unshift(basename(candidate));
      candidate = parent;
    }
  }
}
