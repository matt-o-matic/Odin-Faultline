import { randomUUID } from "node:crypto";
import {
  CommandEnvelopeSchema,
  CONTRACT_VERSION,
  incidentRepositorySlug,
  type AgentInventory,
  type CommandEnvelope,
  type CommandRecord,
  type TriageTask,
} from "@faultline/contracts";
import { evaluateDeveloperAssignment } from "./developer-assignment.js";
import { agentConfigurationIsCurrent } from "./agent-configuration-relevance.js";
import type { BrokerStore } from "./store.js";
import { developerSupportsEngineOverride } from "./investigation-launch-options.js";

const terminalCommandStates = new Set([
  "succeeded",
  "failed",
  "cancelled",
  "rejected",
  "expired",
  "dead-letter",
]);

export class DeveloperWorkDispatcher {
  private readonly pendingOrganizations = new Set<string>();
  private readonly knownOrganizations = new Set<string>();
  private readonly retryOrganizations = new Set<string>();
  private draining = false;
  private retryTimer: NodeJS.Timeout | undefined;
  private closed = false;
  private readonly unsubscribe: () => void;

  constructor(
    private readonly store: BrokerStore,
    private readonly onError: (error: unknown) => void = () => undefined,
  ) {
    this.unsubscribe = store.onDeveloperWorkAvailable((organizationId) => {
      this.request(organizationId);
    });
  }

  request(organizationId: string): void {
    if (this.closed) return;
    this.knownOrganizations.add(organizationId);
    this.retryOrganizations.delete(organizationId);
    this.pendingOrganizations.add(organizationId);
    if (this.draining) return;
    this.draining = true;
    queueMicrotask(() => void this.drain());
  }

  async initialize(): Promise<void> {
    const backend = this.store.backend;
    const organizationIds = backend.listDeveloperDispatchOrganizationIds
      ? await backend.listDeveloperDispatchOrganizationIds()
      : await backend.listOrganizationIds();
    for (const organizationId of organizationIds) {
      this.request(organizationId);
    }
  }

  sweep(): void {
    for (const organizationId of this.knownOrganizations) {
      this.request(organizationId);
    }
  }

  close(): void {
    this.closed = true;
    this.unsubscribe();
    if (this.retryTimer) clearTimeout(this.retryTimer);
  }

  async dispatchNow(organizationId: string): Promise<void> {
    this.knownOrganizations.add(organizationId);
    await this.store.reconcileApprovedParkedApprovals(organizationId);
    await this.store.recoverStrandedEngineFollowUps(organizationId);
    await this.store.recoverExpiredTriageTaskLeases(organizationId);
    await this.store.recoverExpiredJobLeases(organizationId);
    const snapshot = await this.store.developerDispatchSnapshot(
      organizationId,
    );
    const activeAgentIds = new Set(snapshot.sessions
      .filter((session) => session.state === "active")
      .map((session) => session.agentId));
    const usedTriageTasks = new Set<string>();
    const usedJobs = new Set<string>();

    for (const agent of snapshot.agents) {
      if (
        agent.type !== "developer"
        || agent.status !== "active"
        || !activeAgentIds.has(agent.id)
        || hasPendingCommand(snapshot.commands, agent)
      ) continue;
      const observed = snapshot.observedStates.find(
        (state) => state.agentId === agent.id,
      );
      const station = snapshot.desiredState.configuration.stations.find(
        (candidate) => candidate.stationId === agent.id,
      );
      const assignment = evaluateDeveloperAssignment({
        agent,
        desiredState: snapshot.desiredState,
        observed,
        configurationCurrent: agentConfigurationIsCurrent(
          snapshot.desiredStateRevisions,
          snapshot.desiredState,
          agent,
          observed,
        ),
      });
      if (!assignment.eligible) continue;

      const triageTask = snapshot.triageTasks.find((task) =>
        !usedTriageTasks.has(task.id)
        && supportsTriage(agent, task));
      if (triageTask) {
        try {
          const command = await createDispatchCommand(
            this.store,
            "triage",
            workIdempotencyKey(
              "triage",
              triageTask.id,
              triageTask.attempts,
            ),
            (idempotencyKey) => CommandEnvelopeSchema.parse({
              schemaVersion: CONTRACT_VERSION,
              commandId: `cmd_${randomUUID()}`,
              organizationId,
              target: { kind: "agent", agentId: agent.id },
              type: "developer.triage.start",
              payload: {
                type: "developer.triage.start",
                data: { taskId: triageTask.id },
              },
              requestedBy: "system:developer-dispatch",
              requestedAt: new Date().toISOString(),
              idempotencyKey,
              correlationId: `cor_${triageTask.id}`,
              traceId: `trace_${triageTask.id}`,
              approvalIds: [],
            }),
          );
          usedTriageTasks.add(triageTask.id);
          snapshot.commands.push(command);
        } catch (error) {
          this.markForRetry(organizationId, error);
        }
        continue;
      }

      const active = observed?.capacity?.active ?? 0;
      if (active >= assignment.maximumConcurrent) continue;
      const candidate = snapshot.jobs.find(({ job, incident }) => {
        const pinnedStationId = job.pendingEngineFollowUp?.stationId
          ?? job.pendingVerificationResume?.stationId
          ?? job.pendingOperatorSubmission?.stationId;
        const repositorySlug = job.repositorySlug
          ?? incidentRepositorySlug(incident);
        return !usedJobs.has(job.id)
          && (!pinnedStationId || pinnedStationId === agent.id)
          // A station pinned by its retained session resumes on the
          // recorded route lineage, so the override capability only
          // gates fresh dispatches.
          && Boolean(
            !job.engineRouteOverride
            || pinnedStationId === agent.id
            || agent.capabilities.some((capability) =>
              capability.id === "developer.investigation.route-override"),
          )
          && Boolean(
            station
            && developerSupportsEngineOverride(
              station,
              observed,
              job.engineRouteOverride,
            ),
          )
          && Boolean(
            repositorySlug
            && assignment.repositories.has(repositorySlug),
          );
      });
      if (!candidate) continue;
      const repositorySlug = candidate.job.repositorySlug
        ?? incidentRepositorySlug(candidate.incident);
      if (!repositorySlug) continue;
      try {
        const command = await createDispatchCommand(
          this.store,
          "investigation",
          workIdempotencyKey(
            "investigation",
            candidate.job.id,
            candidate.job.attempts,
          ),
          (idempotencyKey) => CommandEnvelopeSchema.parse({
            schemaVersion: CONTRACT_VERSION,
            commandId: `cmd_${randomUUID()}`,
            organizationId,
            target: { kind: "agent", agentId: agent.id },
            type: "developer.investigation.start",
            payload: {
              type: "developer.investigation.start",
              data: {
                runId: candidate.job.id,
                incidentId: candidate.incident.id,
                repositorySlug,
                policyRevisionId: snapshot.desiredState.revisionId,
              },
            },
            requestedBy: "system:developer-dispatch",
            requestedAt: new Date().toISOString(),
            idempotencyKey,
            correlationId: candidate.job.correlationId,
            traceId: candidate.job.traceId,
            policyRevisionId: snapshot.desiredState.revisionId,
            approvalIds: [],
          }),
        );
        usedJobs.add(candidate.job.id);
        snapshot.commands.push(command);
      } catch (error) {
        this.markForRetry(organizationId, error);
      }
    }
  }

  private async drain(): Promise<void> {
    try {
      while (this.pendingOrganizations.size) {
        const organizationId = this.pendingOrganizations.values().next()
          .value as string;
        this.pendingOrganizations.delete(organizationId);
        try {
          await this.dispatchNow(organizationId);
        } catch (error) {
          this.markForRetry(organizationId, error);
        }
      }
    } finally {
      this.draining = false;
      if (this.pendingOrganizations.size) {
        this.request(this.pendingOrganizations.values().next().value as string);
      }
    }
  }

  private markForRetry(organizationId: string, error: unknown): void {
    this.retryOrganizations.add(organizationId);
    this.onError(error);
    if (this.retryTimer || this.closed) return;
    this.retryTimer = setTimeout(() => {
      this.retryTimer = undefined;
      const organizations = [...this.retryOrganizations];
      this.retryOrganizations.clear();
      for (const candidate of organizations) this.request(candidate);
    }, 5_000);
    this.retryTimer.unref();
  }
}

function supportsTriage(
  agent: AgentInventory,
  task: TriageTask,
): boolean {
  const capabilities = new Set(
    agent.capabilities.map((capability) => capability.id),
  );
  return capabilities.has("engine.classification.nano")
    && (!task.includeMini
      || capabilities.has("engine.classification.mini"));
}

function hasPendingCommand(
  commands: CommandRecord[],
  agent: AgentInventory,
): boolean {
  return commands.some((command) =>
    !commandNeedsRedispatch(command)
    && (
      command.leasedBy === agent.id
      || (
        command.envelope.target.kind === "agent"
        && command.envelope.target.agentId === agent.id
      )
    ));
}

function workIdempotencyKey(
  kind: "triage" | "investigation",
  workId: string,
  attempts: number,
): string {
  return `developer-${kind}-${workId}-${attempts + 1}`;
}

async function createDispatchCommand(
  store: BrokerStore,
  kind: "triage" | "investigation",
  initialIdempotencyKey: string,
  envelopeFor: (idempotencyKey: string) => CommandEnvelope,
): Promise<CommandRecord> {
  const terminalCommandIds = new Set<string>();
  let idempotencyKey = initialIdempotencyKey;
  while (true) {
    const command = await store.createCommand(envelopeFor(idempotencyKey));
    if (!commandNeedsRedispatch(command)) return command;
    const commandId = command.envelope.commandId;
    if (terminalCommandIds.has(commandId)) {
      throw new Error(
        `Developer ${kind} dispatch encountered an idempotency cycle at ${commandId}.`,
      );
    }
    terminalCommandIds.add(commandId);
    idempotencyKey = `developer-${kind}-redispatch-${commandId}`;
  }
}

function commandNeedsRedispatch(command: CommandRecord): boolean {
  if (terminalCommandStates.has(command.state)) return true;
  return ["leased", "acknowledged", "running"].includes(command.state)
    && Boolean(
      command.leaseExpiresAt
      && Date.parse(command.leaseExpiresAt) <= Date.now(),
    );
}
