import {
  ProviderBindingSchema,
  type ProviderAdapterId,
  type ProviderBinding,
  type ProviderCapability,
  type ProviderRegistration,
} from "./provider-contracts.js";

export type ProviderBindingRole = "scm" | "tracker";

export const PROVIDER_ROLE_CAPABILITIES: Readonly<
  Record<ProviderBindingRole, readonly ProviderCapability[]>
> = {
  scm: [
    "repository-resolution",
    "checkout-materialization",
    "change-publication",
    "reference-status",
    "authentication-probe",
  ],
  tracker: [
    "duplicate-search",
    "issue-operations",
    "reference-status",
    "authentication-probe",
  ],
};

export const BUNDLED_PROVIDER_CAPABILITIES: Readonly<
  Partial<Record<ProviderAdapterId, readonly ProviderCapability[]>>
> = {
  github: [
    "repository-resolution",
    "checkout-materialization",
    "duplicate-search",
    "issue-operations",
    "change-publication",
    "reference-status",
    "authentication-probe",
  ],
  jira: [
    "duplicate-search",
    "issue-operations",
    "reference-status",
    "authentication-probe",
  ],
  "azure-devops": [
    "duplicate-search",
    "issue-operations",
    "reference-status",
    "authentication-probe",
  ],
};

export function providerSupportsRole(
  adapterId: ProviderAdapterId,
  role: ProviderBindingRole,
  capabilities: readonly ProviderCapability[] | ReadonlySet<ProviderCapability>
    = BUNDLED_PROVIDER_CAPABILITIES[adapterId] ?? [],
): boolean {
  const available = capabilities instanceof Set
    ? capabilities
    : new Set(capabilities);
  return PROVIDER_ROLE_CAPABILITIES[role].every(
    (capability) => available.has(capability),
  );
}

export function resolveRegisteredProviderBinding(
  registrations: readonly ProviderRegistration[],
  binding: ProviderBinding,
  role: ProviderBindingRole,
  repositorySlug: string,
): ProviderBinding {
  if (!binding.registrationId) {
    throw new Error(
      `Repository ${repositorySlug} has no registered ${role} provider.`,
    );
  }
  const registration = registrations.find(
    (candidate) => candidate.id === binding.registrationId,
  );
  if (
    !registration
    || !registration.enabled
    || registration.adapterId !== binding.adapterId
  ) {
    throw new Error(
      `Repository ${repositorySlug} references an unavailable `
      + `${binding.adapterId} registration.`,
    );
  }
  if (!providerSupportsRole(registration.adapterId, role)) {
    throw new Error(
      `${registration.adapterId} does not provide the required ${role} capabilities.`,
    );
  }

  const scope = registration.organizationOrProject?.trim();
  if (registration.adapterId === "github") {
    const owner = repositorySlug.split("/", 1)[0] ?? "";
    if (scope && owner.toLowerCase() !== scope.toLowerCase()) {
      throw new Error(
        `Repository ${repositorySlug} is outside provider scope ${scope}.`,
      );
    }
    if (binding.projectKey) {
      throw new Error("GitHub bindings cannot carry a tracker project key.");
    }
  }

  let projectKey = binding.projectKey;
  if (registration.adapterId === "jira") {
    if (role !== "tracker") {
      throw new Error("Jira cannot be used as an SCM provider.");
    }
    projectKey ??= scope;
    if (!projectKey) {
      throw new Error("A Jira tracker binding requires a project key.");
    }
    if (scope && projectKey.toLowerCase() !== scope.toLowerCase()) {
      throw new Error(
        `Jira project ${projectKey} is outside provider scope ${scope}.`,
      );
    }
  }
  if (registration.adapterId === "azure-devops") {
    if (role !== "tracker") {
      throw new Error("Azure DevOps is configured as a tracker in this release.");
    }
    projectKey ??= binding.projectKey;
    if (!projectKey) {
      throw new Error("An Azure DevOps tracker binding requires a project.");
    }
  }

  if (binding.baseUrl && binding.baseUrl !== registration.baseUrl) {
    throw new Error(
      `Repository ${repositorySlug} cannot override its registered provider host.`,
    );
  }
  return ProviderBindingSchema.parse({
    adapterId: registration.adapterId,
    registrationId: registration.id,
    ...(registration.baseUrl ? { baseUrl: registration.baseUrl } : {}),
    ...(projectKey ? { projectKey } : {}),
    ...(binding.closeStatus ? { closeStatus: binding.closeStatus } : {}),
  });
}
