import { randomUUID } from "node:crypto";
import {
  CommandEnvelopeSchema,
  CONTRACT_VERSION,
  type RepositoryDesiredState,
} from "@faultline/contracts";
import { agentConfigurationChanged } from "./agent-configuration-relevance.js";
import type { BrokerStore } from "./store.js";

export interface StationLimitChange {
  stationId: string;
  displayName: string;
  fromMinutes: number;
  toMinutes: number;
}

type StationLimitStore = Pick<
  BrokerStore,
  "getRepositoryDesiredState" | "saveStationPolicy" | "listAgents" | "createCommands"
>;

/** The stations whose execution limit would change. Writes nothing. */
export function planStationExecutionLimit(
  current: RepositoryDesiredState,
  stationIds: readonly string[],
  maxExecutionMinutes: number,
): StationLimitChange[] {
  return stationIds.flatMap((stationId) => {
    const station = current.configuration.stations.find((item) =>
      item.stationId === stationId);
    if (!station) throw new Error(`No station policy exists for ${stationId}.`);
    const fromMinutes = station.resourceLimits.maxExecutionMinutes;
    return fromMinutes === maxExecutionMinutes
      ? []
      : [{ stationId, displayName: station.displayName, fromMinutes, toMinutes: maxExecutionMinutes }];
  });
}

/**
 * Saves each station's policy with the new execution limit through the same
 * revisioned, audited path as the console's Station Policy drawer, then asks
 * each affected agent to apply the resulting configuration.
 */
export async function applyStationExecutionLimit(
  store: StationLimitStore,
  input: {
    organizationId: string;
    stationIds: readonly string[];
    maxExecutionMinutes: number;
    actor: string;
    confirmRevision: string;
  },
) {
  const initial = await store.getRepositoryDesiredState(input.organizationId);
  if (initial.revisionId !== input.confirmRevision) {
    throw new Error("The confirmation revision does not match current desired state.");
  }
  const changes = planStationExecutionLimit(initial, input.stationIds, input.maxExecutionMinutes);
  let current = initial;
  for (const change of changes) {
    const station = current.configuration.stations.find((item) =>
      item.stationId === change.stationId)!;
    current = await store.saveStationPolicy({
      ...station,
      resourceLimits: { ...station.resourceLimits, maxExecutionMinutes: input.maxExecutionMinutes },
    }, input.actor, input.organizationId, current.revisionId);
  }
  const agents = changes.length ? await store.listAgents(input.organizationId) : [];
  const targets = agents.filter((agent) =>
    agent.status === "active" && agentConfigurationChanged(initial, current, agent));
  const commands = await store.createCommands(targets.map((agent) => {
    const type = agent.type === "monitor"
      ? "monitor.configuration.apply"
      : "developer.configuration.apply";
    return CommandEnvelopeSchema.parse({
      schemaVersion: CONTRACT_VERSION,
      commandId: `cmd_${randomUUID()}`,
      organizationId: input.organizationId,
      target: { kind: "agent", agentId: agent.id },
      type,
      payload: { type, data: { revisionId: current.revisionId } },
      requestedBy: input.actor,
      requestedAt: new Date().toISOString(),
      idempotencyKey: `configuration-${current.revisionId}-${agent.id}`,
      correlationId: `config_${current.revisionId}`,
      traceId: `trace_${randomUUID()}`,
      policyRevisionId: current.revisionId,
      approvalIds: [],
    });
  }));
  return {
    previousRevisionId: initial.revisionId,
    revisionId: current.revisionId,
    changes,
    commandIds: commands.map((command) => command.envelope.commandId),
    targetAgentIds: targets.map((agent) => agent.id).sort(),
  };
}
