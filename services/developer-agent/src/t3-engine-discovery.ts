import {
  EngineModelCatalogSchema,
  type EngineAccountReport,
  type EngineModelCatalog,
  type T3EnvironmentReference,
} from "@faultline/contracts";
import {
  T3ContractError,
  T3DependencyError,
  T3AuthError,
  t3EnvironmentReference,
  type T3Transport,
} from "./t3-client.js";
import {
  modelsFromT3Providers,
  providerAccountReport,
  safeT3Failure,
  unavailableAccountReport,
  unavailableCatalog,
} from "./t3-engine-support.js";

/**
 * Everything one discovery pass observes about the operator-managed T3
 * server: its environment, the provider accounts it exposes, the model
 * catalog derived from them, and the per-model reasoning option ids a
 * dispatched turn needs.
 */
export interface T3DiscoveryState {
  environment: T3EnvironmentReference;
  accountReport: EngineAccountReport;
  catalog: EngineModelCatalog;
  reasoningOptionIds: Map<string, string>;
}

export async function discoverT3Catalog(input: {
  adapterId: string;
  transport: T3Transport;
  observedAt: string;
  configurationFailure?: string;
}): Promise<T3DiscoveryState> {
  if (input.configurationFailure) {
    throw new T3DependencyError(input.configurationFailure);
  }
  const [descriptor, config] = await Promise.all([
    input.transport.getEnvironment(),
    input.transport.getServerConfig(),
  ]);
  const reasoningOptionIds = new Map<string, string>();
  for (const provider of config.providers) {
    for (const model of provider.models) {
      const option = model.optionDescriptors.find((descriptor) =>
        descriptor.type === "select"
        && ["reasoningEffort", "reasoning_effort", "reasoning-effort", "effort"]
          .includes(descriptor.id));
      if (option) reasoningOptionIds.set(
        `${provider.instanceId}\u0000${model.slug}`,
        option.id,
      );
    }
  }
  const models = modelsFromT3Providers(config.providers);
  if (!models.length) {
    throw new T3ContractError("T3 returned no provider models in server.getConfig.");
  }
  const available = models.some((model) => model.available);
  return {
    environment: t3EnvironmentReference(
      descriptor,
      input.transport.endpoint,
      "available",
      input.observedAt,
    ),
    accountReport: providerAccountReport(config.providers, input.observedAt),
    catalog: EngineModelCatalogSchema.parse({
      adapterId: input.adapterId,
      observedAt: input.observedAt,
      availability: available ? "available" : "unavailable",
      ...(!available
        ? { unavailableReason: "T3 reports no enabled, installed, authenticated provider models." }
        : {}),
      models,
    }),
    reasoningOptionIds,
  };
}

/**
 * The discovery state a failed pass leaves behind: the adapter keeps the
 * environment identity it already learned, and everything a turn would
 * need becomes explicitly unavailable.
 */
export function unavailableT3Discovery(input: {
  error: unknown;
  endpoint: string;
  previous?: T3EnvironmentReference;
  observedAt: string;
}): T3DiscoveryState {
  const reason = safeT3Failure(
    input.error,
    "The operator-managed T3 server or provider catalog is unavailable.",
  );
  return {
    environment: {
      environmentId: input.previous?.environmentId ?? "t3:unavailable",
      endpoint: input.endpoint,
      ...(input.previous?.platform ? { platform: input.previous.platform } : {}),
      capabilities: { repositoryIdentity: false },
      status: "unavailable",
      observedAt: input.observedAt,
    },
    accountReport: unavailableAccountReport(reason, input.observedAt),
    catalog: {
      ...unavailableCatalog(reason, input.observedAt),
      failureKind: input.error instanceof T3AuthError ? "authentication" : "connection",
    },
    reasoningOptionIds: new Map(),
  };
}
