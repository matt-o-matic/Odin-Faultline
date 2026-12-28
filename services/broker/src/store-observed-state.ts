import { createHash } from "node:crypto";
import {
  AgentObservedStateSchema,
  DeviceReleaseStateSchema,
  type AgentInventory,
  type AgentObservedState,
} from "@faultline/contracts";
import { normalizeCompletedDeviceUpdate } from "./device-update-observation.js";
import { StoreContext } from "./store-context.js";
import { latestDesiredState } from "./store-data.js";

export class ObservedStateStore {
  private readonly hashes = new Map<string, string>();

  constructor(private readonly context: StoreContext) {}

  async updateObservedState(
    agent: AgentInventory,
    input: AgentObservedState,
  ): Promise<AgentObservedState> {
    const observed = AgentObservedStateSchema.parse(input);
    if (
      observed.organizationId !== agent.organizationId
      || observed.agentId !== agent.id
    ) {
      throw new Error(
        "Observed state does not match the authenticated agent.",
      );
    }
    const acceptedObserved = normalizeCompletedDeviceUpdate(observed);
    const activeCommandIds = [...new Set(observed.activeCommands)];
    const includesDeviceUpdate = Boolean(
      acceptedObserved.deviceUpdate && agent.deviceId,
    );
    const hash = observedStateHash(acceptedObserved);
    if (
      this.hashes.get(agent.id) === hash
      && this.context.backend.touchObservedState
      && await this.context.backend.touchObservedState(
        agent.organizationId,
        agent.id,
        acceptedObserved.observedAt,
      )
    ) {
      // An unchanged heartbeat cannot change any assignment. Work events
      // notify dispatch themselves, and the one-minute sweep covers lease
      // expiry and other time-based recovery, so an idle Hub stays idle.
      return acceptedObserved;
    }
    const result = await this.context.mutate((data) => {
      const record = data.agents.find((candidate) =>
        candidate.id === agent.id
        && candidate.organizationId === agent.organizationId);
      if (!record || record.status !== "active") {
        throw new Error("Agent is not active.");
      }
      const desired = latestDesiredState(
        data.repositoryDesiredStates,
        agent.organizationId,
      );
      if (observed.appliedRevisionId) {
        const applied = data.repositoryDesiredStates.find((revision) =>
          revision.organizationId === agent.organizationId
          && revision.revisionId === observed.appliedRevisionId);
        if (
          !applied
          || applied.authoredBy !== observed.appliedRevisionAuthor
        ) {
          throw new Error(
            "Observed applied revision or author is not a known tenant revision.",
          );
        }
      }
      if (
        observed.rejectedRevisionId
        && !data.repositoryDesiredStates.some((revision) =>
          revision.organizationId === agent.organizationId
          && revision.revisionId === observed.rejectedRevisionId)
      ) {
        throw new Error(
          "Observed rejected revision is not a known tenant revision.",
        );
      }
      const station = desired?.configuration.stations.find(
        (policy) => policy.stationId === agent.id,
      );
      if (
        station
        && observed.capacity
        && observed.capacity.maximum
          !== station.maxConcurrentInvestigations
      ) {
        throw new Error(
          "Observed capacity does not match the current station policy.",
        );
      }
      if (acceptedObserved.capabilities) {
        record.capabilities = acceptedObserved.capabilities;
      }
      record.lastHeartbeatAt = new Date().toISOString();
      const leaseExpiresAt = new Date(Date.now() + 45_000).toISOString();
      const activeIds = new Set(observed.activeCommands);
      for (const command of data.commands) {
        if (
          command.leasedBy === agent.id
          && command.organizationId === agent.organizationId
          && activeIds.has(command.envelope.commandId)
          && ["leased", "acknowledged", "running"].includes(command.state)
        ) {
          command.leaseExpiresAt = leaseExpiresAt;
        }
      }
      data.observedStates = data.observedStates.filter(
        (candidate) => candidate.agentId !== agent.id,
      );
      data.observedStates.push(acceptedObserved);
      if (acceptedObserved.deviceUpdate) {
        if (!record.deviceId) {
          throw new Error(
            "Legacy endpoint cannot report whole-Device release state.",
          );
        }
        const device = data.devices.find((candidate) =>
          candidate.organizationId === agent.organizationId
          && candidate.deviceId === record.deviceId);
        if (!device) {
          throw new Error(
            "Observed Device release target is unavailable.",
          );
        }
        const release = DeviceReleaseStateSchema.parse({
          ...acceptedObserved.deviceUpdate,
          schemaVersion: 1,
          deviceId: record.deviceId,
          organizationId: agent.organizationId,
          platform: record.platform,
        });
        data.deviceReleaseStates = data.deviceReleaseStates.filter(
          (candidate) =>
            candidate.organizationId !== agent.organizationId
            || candidate.deviceId !== record.deviceId,
        );
        data.deviceReleaseStates.push(release);
        device.desiredReleaseVersion = release.desiredVersion;
        device.pendingReleaseVersion = release.stagedVersion;
        device.previousReleaseVersion = release.previousVersion;
        device.rolloutRing = release.rolloutRing;
        if (release.state === "healthy") {
          device.currentReleaseVersion = release.currentVersion;
          device.pendingReleaseVersion = undefined;
        }
      }
      return acceptedObserved;
    }, {
      organizationId: agent.organizationId,
      desiredStateRevisionIds: [observed.appliedRevisionId, observed.rejectedRevisionId]
        .filter((id): id is string => Boolean(id)),
      collections: [
        "agents",
        "observedStates",
        "repositoryDesiredStates",
        ...(activeCommandIds.length ? ["commands" as const] : []),
        ...(includesDeviceUpdate
          ? ["devices" as const, "deviceReleaseStates" as const]
          : []),
      ],
      locks: [
        { collection: "agents", ids: [agent.id] },
        { collection: "observedStates", ids: [agent.id] },
        ...(activeCommandIds.length
          ? [{ collection: "commands" as const, ids: activeCommandIds }]
          : []),
        ...(includesDeviceUpdate && agent.deviceId
          ? [
              { collection: "devices" as const, ids: [agent.deviceId] },
              {
                collection: "deviceReleaseStates" as const,
                ids: [agent.deviceId],
              },
            ]
          : []),
      ],
    });
    this.hashes.set(agent.id, hash);
    // Dispatch reads only developer stations' observed state.
    if (agent.type === "developer") this.context.notifyDeveloperWorkAvailable(agent.organizationId);
    return result;
  }

  async listObservedStates(
    organizationId: string,
  ): Promise<AgentObservedState[]> {
    return (await this.context.read({
      organizationId,
      collections: ["observedStates"],
    })).observedStates.filter(
      (state) => state.organizationId === organizationId,
    );
  }
}

function observedStateHash(observed: AgentObservedState): string {
  return createHash("sha256")
    .update(JSON.stringify({ ...observed, observedAt: undefined }))
    .digest("base64url");
}
