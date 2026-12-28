import {
  ProviderBindingSchema,
  resolveRegisteredProviderBinding,
  type ProviderAdapter,
  type ProviderAuthenticationObservation,
  type ProviderRegistration,
  type RepositoryConfiguration,
  type RepositoryPolicy,
} from "@faultline/contracts";
import { GitHubProviderAdapter } from "./github.js";
import { JiraTrackerAdapter } from "./jira.js";
import { AzureDevOpsTrackerAdapter } from "./azure-devops.js";
import type { BrokerRequest } from "./worker-support.js";

/**
 * Adapter composition belongs at the station edge. The worker consumes only
 * the provider contract so adding an adapter never changes investigation core.
 */
export function bundledProviderAdapters(brokerRequest?: BrokerRequest): ProviderAdapter[] {
  return [
    new GitHubProviderAdapter(),
    new JiraTrackerAdapter(),
    ...(brokerRequest ? [new AzureDevOpsTrackerAdapter(brokerRequest)] : []),
  ];
}

export function resolveStationRepositoryPolicies(
  configuration: RepositoryConfiguration,
  organizationId: string,
): RepositoryPolicy[] {
  for (const registration of configuration.providerRegistrations) {
    if (registration.organizationId !== organizationId) {
      throw new Error(
        `Provider registration ${registration.id} belongs to another tenant.`,
      );
    }
  }
  return configuration.repositories.flatMap((policy) => {
    const scmRegistration = registrationFor(
      configuration.providerRegistrations,
      policy.scm.registrationId,
    );
    const trackerRegistration = registrationFor(
      configuration.providerRegistrations,
      policy.tracker.registrationId,
    );
    if (!scmRegistration || !trackerRegistration) {
      throw new Error(
        `Repository ${policy.slug} references an unknown provider registration.`,
      );
    }
    if (!scmRegistration.enabled || !trackerRegistration.enabled) return [];
    return [{
      ...policy,
      scm: resolveRegisteredProviderBinding(
        configuration.providerRegistrations,
        policy.scm,
        "scm",
        policy.slug,
      ),
      tracker: resolveRegisteredProviderBinding(
        configuration.providerRegistrations,
        policy.tracker,
        "tracker",
        policy.slug,
      ),
    }];
  });
}

export async function observeProviderRegistrations(
  registrations: readonly ProviderRegistration[],
  adapters: readonly ProviderAdapter[],
): Promise<ProviderAuthenticationObservation[]> {
  const byId = new Map(adapters.map((adapter) => [adapter.id, adapter]));
  if (registrations.length === 0) {
    return Promise.all(adapters.map(async (adapter) => ({
      adapterId: adapter.id,
      capabilities: [...adapter.capabilities].sort(),
      ...await adapter.probeAuthentication(),
    })));
  }
  return Promise.all(registrations.map(async (registration) => {
    const adapter = byId.get(registration.adapterId);
    const capabilities = adapter
      ? [...adapter.capabilities].sort()
      : [];
    if (!registration.enabled) {
      return {
        adapterId: registration.adapterId,
        registrationId: registration.id,
        capabilities,
        authenticated: false,
        detail: "Disabled by broker desired state.",
      };
    }
    if (!adapter) {
      return {
        adapterId: registration.adapterId,
        registrationId: registration.id,
        capabilities,
        authenticated: false,
        detail: "This provider adapter is not bundled in the station release.",
      };
    }
    const binding = ProviderBindingSchema.parse({
      adapterId: registration.adapterId,
      registrationId: registration.id,
      ...(registration.baseUrl ? { baseUrl: registration.baseUrl } : {}),
      ...(registration.adapterId === "jira" && registration.organizationOrProject
        ? { projectKey: registration.organizationOrProject }
        : {}),
    });
    return {
      adapterId: registration.adapterId,
      registrationId: registration.id,
      capabilities,
      ...await adapter.probeAuthentication(binding),
    };
  }));
}

function registrationFor(
  registrations: readonly ProviderRegistration[],
  registrationId: string | undefined,
): ProviderRegistration | undefined {
  return registrationId
    ? registrations.find((registration) => registration.id === registrationId)
    : undefined;
}
