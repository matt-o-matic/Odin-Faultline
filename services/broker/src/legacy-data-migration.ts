import { createHash } from "node:crypto";
import {
  DeviceEndpointRecordSchema,
  DeviceRecordSchema,
  ProviderRegistrationSchema,
  RepositoryDesiredStateSchema,
  type DeviceEndpointRecord,
  type DeviceRecord,
  type RepositoryDesiredState,
} from "@faultline/contracts";
import { agentSigningAlgorithm } from "./agent-signing-key.js";
import type { AgentRecord } from "./store-data.js";

export function backfillLegacyAgentDevices(
  agents: AgentRecord[],
  devices: DeviceRecord[],
  endpoints: DeviceEndpointRecord[],
): void {
  for (const agent of agents) {
    const existingEndpoint = endpoints.find((endpoint) =>
      endpoint.organizationId === agent.organizationId
      && endpoint.endpointId === agent.id);
    const existingDevice = devices.find((device) =>
      device.organizationId === agent.organizationId
      && device.deviceId === (
        existingEndpoint?.deviceId ?? agent.deviceId
      ));
    if (existingEndpoint && existingDevice) {
      linkEndpointToDevice(existingDevice, existingEndpoint.endpointId);
      synchronizeAgentFromEndpoint(agent, existingEndpoint);
      continue;
    }
    const digest = createHash("sha256")
      .update(`${agent.organizationId}\n${agent.id}`, "utf8")
      .digest("hex")
      .slice(0, 32);
    const deviceId = existingEndpoint?.deviceId
      ?? agent.deviceId
      ?? `dvc_legacy_${digest}`;
    const role = agent.type === "monitor" ? "intake" : "developer";
    const lifecycleState = existingEndpoint?.lifecycleState
      ?? agent.lifecycleState ?? (
      agent.status === "revoked"
        ? "revoked"
        : agent.status === "active"
          ? "active"
          : "setup"
    );
    const healthState = existingEndpoint?.healthState
      ?? agent.healthState ?? (
      agent.status === "revoked"
        ? "stale"
        : agent.lastHeartbeatAt
          ? "healthy"
          : "unknown"
    );
    const readinessState = existingEndpoint?.readinessState
      ?? agent.readinessState
      ?? (agent.status === "active" ? "ready" : "not_ready");
    const algorithm = agent.keyAlgorithm
      ?? agentSigningAlgorithm(
        agent.publicKeyJwk as unknown as Record<string, unknown>,
      );
    let device = existingDevice;
    if (!device) {
      device = DeviceRecordSchema.parse({
        deviceId,
        organizationId: agent.organizationId,
        hostname: agent.displayName,
        friendlyName: agent.displayName,
        platform: agent.platform,
        assuranceLevel: "reduced",
        assuranceProvider: "legacy_unbound",
        assuranceEvidence: {
          provider: "legacy_unbound",
          hardwareBacked: false,
          platformDetail:
            "Migrated endpoint; Device binding requires explicit re-enrollment.",
        },
        identityState: "legacy_unbound",
        lifecycleState,
        healthState,
        endpointIds: [agent.id],
        currentReleaseVersion: agent.installedVersion ?? "legacy",
        rolloutRing: "stable",
        enrolledAt: agent.enrolledAt,
        lastSeenAt: agent.lastHeartbeatAt,
      });
      devices.push(device);
    }
    let endpoint = existingEndpoint;
    if (!endpoint) {
      endpoint = DeviceEndpointRecordSchema.parse({
        endpointId: agent.id,
        deviceId,
        organizationId: agent.organizationId,
        role,
        lifecycleState,
        healthState,
        readinessState,
        credential: {
          algorithm,
          publicJwk: agent.publicKeyJwk,
        },
        capabilities: agent.capabilities,
        installedVersion: agent.installedVersion ?? "legacy",
        lastSeenAt: agent.lastHeartbeatAt,
      });
      endpoints.push(endpoint);
    }
    linkEndpointToDevice(device, endpoint.endpointId);
    synchronizeAgentFromEndpoint(agent, endpoint);
  }
}

export function migrateLegacyProviderRegistrations(
  desiredState: RepositoryDesiredState,
): RepositoryDesiredState {
  const repositories = desiredState.configuration.repositories;
  const needsGitHubRegistration = repositories.some((repository) =>
    (repository.scm.adapterId === "github" && !repository.scm.registrationId)
    || (
      repository.tracker.adapterId === "github"
      && !repository.tracker.registrationId
    ));
  if (!needsGitHubRegistration) return desiredState;
  const registrations = [...desiredState.configuration.providerRegistrations];
  let github = registrations.find((registration) =>
    registration.adapterId === "github"
    && (registration.baseUrl ?? "https://github.com")
      === "https://github.com");
  if (!github) {
    const now = desiredState.authoredAt;
    github = ProviderRegistrationSchema.parse({
      id: `prg_migrated_github_${createHash("sha256")
        .update(desiredState.organizationId)
        .digest("hex")
        .slice(0, 24)}`,
      organizationId: desiredState.organizationId,
      adapterId: "github",
      label: "Migrated GitHub",
      baseUrl: "https://github.com",
      enabled: true,
      createdAt: now,
      updatedAt: now,
    });
    registrations.push(github);
  }
  const githubRegistration = github;
  return RepositoryDesiredStateSchema.parse({
    ...desiredState,
    configuration: {
      ...desiredState.configuration,
      providerRegistrations: registrations,
      repositories: repositories.map((repository) => ({
        ...repository,
        scm: repository.scm.adapterId === "github"
          && !repository.scm.registrationId
          ? {
              ...repository.scm,
              registrationId: githubRegistration.id,
            }
          : repository.scm,
        tracker: repository.tracker.adapterId === "github"
          && !repository.tracker.registrationId
          ? {
              ...repository.tracker,
              registrationId: githubRegistration.id,
            }
          : repository.tracker,
      })),
    },
  });
}

function linkEndpointToDevice(
  device: DeviceRecord,
  endpointId: string,
): void {
  if (device.endpointIds.includes(endpointId)) return;
  if (device.endpointIds.length >= 2) {
    throw new Error(
      `Device ${device.deviceId} cannot accept another migrated endpoint.`,
    );
  }
  device.endpointIds.push(endpointId);
}

function synchronizeAgentFromEndpoint(
  agent: AgentRecord,
  endpoint: DeviceEndpointRecord,
): void {
  agent.deviceId = endpoint.deviceId;
  agent.role = endpoint.role;
  agent.lifecycleState = endpoint.lifecycleState;
  agent.healthState = endpoint.healthState;
  agent.readinessState = endpoint.readinessState;
  agent.installedVersion = endpoint.installedVersion;
  agent.keyAlgorithm = endpoint.credential.algorithm;
}
