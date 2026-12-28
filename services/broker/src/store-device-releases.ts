import { isDeepStrictEqual } from "node:util";
import {
  DeviceReleaseOverrideRequestSchema,
  RepositoryConfigurationSchema,
  type DeviceInstallerArtifact,
  type DeviceReleaseOverrideRequest,
  type RepositoryDesiredState,
} from "@faultline/contracts";
import {
  agentsWithoutEligibleDeviceRelease,
  applyPublishedDeviceReleasePolicy,
  requestedDeviceReleaseOverride,
} from "./device-release-policy.js";
import { ConfigurationRevisionConflictError } from "./store-configuration.js";
import { StoreContext } from "./store-context.js";
import type { StateTransactionScope } from "./state-backend-types.js";
import {
  appendAudit,
  appendDesiredState,
  createRepositoryRevision,
  desiredStateFor,
} from "./store-data.js";

export interface DeviceReleasePolicyRevision {
  desiredState: RepositoryDesiredState;
  previousRevisionId: string;
}

export class DeviceReleaseStore {
  constructor(private readonly context: StoreContext) {}

  async saveDeviceReleaseOverride(
    input: DeviceReleaseOverrideRequest,
    releases: readonly DeviceInstallerArtifact[],
    author: string,
    organizationId: string,
    expectedRevisionId?: string,
  ): Promise<RepositoryDesiredState> {
    const request = DeviceReleaseOverrideRequestSchema.parse(input);
    return this.context.mutate((data) => {
      const current = desiredStateFor(data, organizationId);
      assertExpectedRevision(current, expectedRevisionId);
      const override = requestedDeviceReleaseOverride(releases, request);
      const deviceReleaseOverrides = current.configuration.deviceReleaseOverrides
        .filter((candidate) =>
          candidate.platform !== request.platform
          || candidate.architecture !== request.architecture);
      if (override) deviceReleaseOverrides.push(override);
      const configuration = applyPublishedDeviceReleasePolicy({
        configuration: RepositoryConfigurationSchema.parse({
          ...current.configuration,
          deviceReleaseOverrides,
        }),
        agents: data.agents.filter((agent) =>
          agent.organizationId === organizationId),
        devices: data.devices.filter((device) =>
          device.organizationId === organizationId),
        observedStates: data.observedStates.filter((state) =>
          state.organizationId === organizationId),
        releases,
      });
      const action = override ? "Downgraded" : "Restored automatic";
      const next = createRepositoryRevision(
        configuration,
        author,
        organizationId,
        current.authoredAt,
        `${action} ${request.platform}/${request.architecture} Device release policy to ${request.version}`,
      );
      appendDesiredState(data, next);
      appendAudit(data, {
        organizationId,
        actor: author,
        action: override
          ? "device-release.override-downgrade"
          : "device-release.override-clear",
        targetType: "device-release",
        targetId: `${request.platform}/${request.architecture}/${request.version}`,
        outcome: "succeeded",
        beforeRevisionId: current.revisionId,
        afterRevisionId: next.revisionId,
      });
      return next;
    }, deviceReleaseMutationScope(organizationId));
  }

  async reconcilePublishedDeviceReleases(
    releases: readonly DeviceInstallerArtifact[],
    author = "system:device-releases",
  ): Promise<DeviceReleasePolicyRevision[]> {
    const data = await this.context.read({ collections: ["agents"] });
    const organizationIds = [...new Set(data.agents.map((agent) =>
      agent.organizationId))].sort();
    const revisions: DeviceReleasePolicyRevision[] = [];
    for (const organizationId of organizationIds) {
      const revision = await this.context.mutate((tenantData) => {
        const current = desiredStateFor(tenantData, organizationId);
        const agents = tenantData.agents.filter((agent) =>
          agent.organizationId === organizationId);
        const devices = tenantData.devices.filter((device) =>
          device.organizationId === organizationId);
        const observedStates = tenantData.observedStates.filter((state) =>
          state.organizationId === organizationId);
        const unmatched = agentsWithoutEligibleDeviceRelease({
          agents,
          devices,
          observedStates,
          releases,
          overrides: current.configuration.deviceReleaseOverrides,
        });
        if (unmatched.length) {
          appendAudit(tenantData, {
            organizationId,
            actor: author,
            action: "device-release.no-eligible-release",
            targetType: "device-release",
            targetId: "published-installers",
            reason: `${unmatched.length} active endpoint(s) have no compatible published Device release: ${unmatched.slice(0, 20).map((agent) => agent.id).join(", ")}`,
            outcome: "partial",
          });
        }
        const configuration = applyPublishedDeviceReleasePolicy({
          configuration: current.configuration,
          agents,
          devices,
          observedStates,
          releases,
        });
        if (isDeepStrictEqual(configuration, current.configuration)) {
          return undefined;
        }
        const next = createRepositoryRevision(
          configuration,
          author,
          organizationId,
          current.authoredAt,
          "Applied the published Device installer policy",
        );
        appendDesiredState(tenantData, next);
        appendAudit(tenantData, {
          organizationId,
          actor: author,
          action: "device-release.reconcile-published",
          targetType: "device-release",
          targetId: "published-installers",
          outcome: "succeeded",
          beforeRevisionId: current.revisionId,
          afterRevisionId: next.revisionId,
        });
        return {
          desiredState: next,
          previousRevisionId: current.revisionId,
        };
      }, deviceReleaseMutationScope(organizationId));
      if (revision) revisions.push(revision);
    }
    return revisions;
  }
}

function assertExpectedRevision(
  current: RepositoryDesiredState,
  expectedRevisionId?: string,
): void {
  if (expectedRevisionId && current.revisionId !== expectedRevisionId) {
    throw new ConfigurationRevisionConflictError(current.revisionId);
  }
}

function deviceReleaseMutationScope(
  organizationId: string,
): StateTransactionScope {
  return {
    organizationId,
    collections: [
      "repositoryDesiredStates",
      "agents",
      "audits",
      "observedStates",
      "devices",
    ],
    appendOnlyCollections: ["audits"],
    locks: [
      { collection: "repositoryDesiredStates" },
      { collection: "agents" },
      { collection: "observedStates" },
      { collection: "devices" },
    ],
  };
}
