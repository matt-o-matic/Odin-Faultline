import { createHash, randomUUID } from "node:crypto";
import { RepositoryConfigurationSchema } from "@faultline/contracts";
import type { BrokerData } from "./store-data.js";
import {
  appendAudit,
  appendDesiredState,
  createRepositoryRevision,
  desiredStateFor,
  isTerminalJob,
} from "./store-data.js";
import { StoreContext } from "./store-context.js";
import {
  capableActiveDeveloperStations,
  developerFleetConverged,
  DUPLICATE_CLASSIFICATION_CAPABILITY,
} from "./legacy-duplicate-retirement.js";

const resetCollections = [
  "incidents",
  "jobs",
  "triageTasks",
  "agents",
  "commands",
  "commandAttempts",
  "approvals",
  "repositoryDesiredStates",
  "artifacts",
  "artifactDeletionJobs",
  "audits",
] as const;

const inFlightCommandStates = new Set([
  "leased",
  "acknowledged",
  "running",
]);

export interface TenantHistoryResetPreview {
  organizationId: string;
  semanticClusteringEnabled: boolean;
  developerFleetConverged: boolean;
  incidents: number;
  jobs: number;
  triageTasks: number;
  approvals: number;
  commands: number;
  commandAttempts: number;
  artifacts: number;
  retainedWorkspaces: number;
  activeJobLeases: number;
  activeCommands: number;
  incapableActiveDeveloperIds: string[];
  retainedWorkspaceJobIds: string[];
}

export interface TenantHistoryResetResult extends TenantHistoryResetPreview {
  artifactsQueued: number;
  auditId: string;
}

export class HistoryResetStore {
  constructor(private readonly context: StoreContext) {}

  async previewTenantHistoryReset(
    organizationId: string,
  ): Promise<TenantHistoryResetPreview> {
    const data = await this.context.read({
      organizationId,
      collections: [...resetCollections],
    });
    return resetPreview(data, organizationId);
  }

  async resetTenantHistory(
    organizationId: string,
    actor: string,
    expectedPreviewToken: string,
    migration: {
      activateSemanticClustering?: boolean;
      acknowledgedIncapableDeveloperIds?: readonly string[];
      confirmedRemovedWorkspaceJobIds?: readonly string[];
    } = {},
  ): Promise<TenantHistoryResetResult> {
    return this.context.mutate((data) => {
      const preview = resetPreview(data, organizationId);
      if (tenantHistoryResetToken(preview) !== expectedPreviewToken) {
        throw new Error(
          "Tenant history changed after preview; run the dry-run again before resetting it.",
        );
      }
      const acknowledgedIncapableDevelopers = sameIds(
        migration.acknowledgedIncapableDeveloperIds ?? [],
        preview.incapableActiveDeveloperIds,
      );
      const capableDevelopers = capableActiveDeveloperStations(
        data,
        organizationId,
      );
      if (!preview.semanticClusteringEnabled
        && !migration.activateSemanticClustering) {
        throw new Error(
          "Enable semantic clustering before resetting tenant history.",
        );
      }
      if (!preview.developerFleetConverged
        && (!acknowledgedIncapableDevelopers
          || capableDevelopers.length === 0)) {
        throw new Error(
          "Acknowledge every incapable active developer station and keep at least one duplicate-capable station enrolled before resetting tenant history.",
        );
      }
      if (preview.retainedWorkspaces > 0 && !sameIds(
        migration.confirmedRemovedWorkspaceJobIds ?? [],
        preview.retainedWorkspaceJobIds,
      )) {
        throw new Error(
          "Confirm the exact retained workspace job IDs after removing their worktrees before resetting tenant history.",
        );
      }
      if (preview.activeJobLeases > 0 || preview.activeCommands > 0) {
        throw new Error(
          "Stop active investigation work before resetting tenant history.",
        );
      }

      const jobIds = new Set(data.jobs
        .filter((job) => job.organizationId === organizationId)
        .map((job) => job.id));
      const incidentIds = new Set(data.incidents
        .filter((incident) => incident.organizationId === organizationId)
        .map((incident) => incident.id));
      const commandIds = resetCommands(data, organizationId)
        .map((command) => command.envelope.commandId);
      const commandIdSet = new Set(commandIds);
      const now = new Date().toISOString();
      let artifactsQueued = 0;

      if (!preview.semanticClusteringEnabled) {
        const current = desiredStateFor(data, organizationId);
        const configuration = RepositoryConfigurationSchema.parse({
          ...current.configuration,
          triage: {
            ...current.configuration.triage,
            semanticClustering: true,
          },
        });
        const next = createRepositoryRevision(
          configuration,
          actor,
          organizationId,
          current.authoredAt,
          "Enabled semantic clustering during the approved tenant history reset",
        );
        appendDesiredState(data, next);
        appendAudit(data, {
          organizationId,
          actor,
          action: "triage-policy.save",
          targetType: "organization",
          targetId: organizationId,
          reason: preview.incapableActiveDeveloperIds.length
            ? `Enabled with ${preview.incapableActiveDeveloperIds.length} acknowledged legacy station(s); incapable stations remain claim-blocked.`
            : "Enabled during the approved tenant history reset.",
          outcome: "succeeded",
          beforeRevisionId: current.revisionId,
          afterRevisionId: next.revisionId,
        });
      }

      for (const job of data.jobs) {
        if (job.organizationId !== organizationId
          || !preview.retainedWorkspaceJobIds.includes(job.id)
          || !job.engineWorkspace) continue;
        job.engineWorkspace = {
          ...job.engineWorkspace,
          status: "removed",
          removedAt: now,
          detail: "Workspace removal was verified before the approved tenant history reset.",
        };
        appendAudit(data, {
          organizationId,
          actor,
          action: "investigation.workspace.removed",
          targetType: "job",
          targetId: job.id,
          reason: "Verified absent before tenant history reset.",
          outcome: "succeeded",
        });
      }

      for (const artifact of resetArtifacts(
        data,
        organizationId,
        jobIds,
        incidentIds,
      )) {
        if (data.artifactDeletionJobs.some((deletion) =>
          deletion.organizationId === organizationId
          && deletion.artifactId === artifact.id)) continue;
        data.artifactDeletionJobs.push({
          id: `del_${randomUUID()}`,
          organizationId,
          artifactId: artifact.id,
          category: artifact.category,
          objectKey: artifact.objectKey,
          state: "queued",
          attempts: 0,
          createdAt: now,
          updatedAt: now,
        });
        artifactsQueued += 1;
      }

      data.commandAttempts = data.commandAttempts.filter((attempt) =>
        attempt.organizationId !== organizationId
        || !commandIdSet.has(attempt.commandId));
      data.commands = data.commands.filter((command) =>
        command.organizationId !== organizationId
        || !commandIdSet.has(command.envelope.commandId));
      data.approvals = data.approvals.filter((approval) =>
        approval.organizationId !== organizationId);
      data.triageTasks = data.triageTasks.filter((task) =>
        task.organizationId !== organizationId);
      data.jobs = data.jobs.filter((job) =>
        job.organizationId !== organizationId);
      data.incidents = data.incidents.filter((incident) =>
        incident.organizationId !== organizationId);

      const audit = appendAudit(data, {
        organizationId,
        actor,
        action: "tenant.history.reset",
        targetType: "organization",
        targetId: organizationId,
        reason: [
          `${preview.incidents} incident(s)`,
          `${preview.jobs} investigation(s)`,
          `${preview.triageTasks} triage task(s)`,
          `${preview.approvals} approval(s)`,
          `${preview.commands} investigation command(s)`,
          `${preview.commandAttempts} command attempt(s) removed`,
          `${artifactsQueued} artifact deletion(s) queued`,
        ].join("; "),
        outcome: "succeeded",
      });
      return { ...preview, artifactsQueued, auditId: audit.id };
    }, {
      organizationId,
      collections: [...resetCollections],
      appendOnlyCollections: ["audits"],
      locks: resetCollections.map((collection) => ({ collection })),
    });
  }
}

export function tenantHistoryResetToken(
  preview: TenantHistoryResetPreview,
): string {
  return createHash("sha256").update(JSON.stringify(preview)).digest("hex");
}

function resetPreview(
  data: BrokerData,
  organizationId: string,
): TenantHistoryResetPreview {
  const jobs = data.jobs.filter((job) =>
    job.organizationId === organizationId);
  const incidents = data.incidents.filter((incident) =>
    incident.organizationId === organizationId);
  const triageTasks = data.triageTasks.filter((task) =>
    task.organizationId === organizationId);
  const commands = resetCommands(data, organizationId);
  const commandIds = new Set(commands.map((command) =>
    command.envelope.commandId));
  const jobIds = new Set(jobs.map((job) => job.id));
  const incidentIds = new Set(incidents.map((incident) => incident.id));
  const activeDevelopers = data.agents.filter((agent) =>
    agent.organizationId === organizationId
    && agent.type === "developer"
    && agent.status === "active");
  const incapableActiveDeveloperIds = activeDevelopers
    .filter((agent) => !agent.capabilities.some((capability) =>
      capability.id === DUPLICATE_CLASSIFICATION_CAPABILITY))
    .map((agent) => agent.id)
    .sort();
  const retainedWorkspaceJobIds = jobs.filter((job) =>
    ["retained", "cleanup-pending"].includes(
      job.engineWorkspace?.status ?? "",
    ))
    .map((job) => job.id)
    .sort();
  return {
    organizationId,
    semanticClusteringEnabled: desiredStateFor(data, organizationId)
      .configuration.triage.semanticClustering,
    developerFleetConverged: developerFleetConverged(data, organizationId),
    incidents: incidents.length,
    jobs: jobs.length,
    triageTasks: triageTasks.length,
    approvals: data.approvals.filter((approval) =>
      approval.organizationId === organizationId).length,
    commands: commands.length,
    commandAttempts: data.commandAttempts.filter((attempt) =>
      attempt.organizationId === organizationId
      && commandIds.has(attempt.commandId)).length,
    artifacts: resetArtifacts(
      data,
      organizationId,
      jobIds,
      incidentIds,
    ).length,
    retainedWorkspaces: retainedWorkspaceJobIds.length,
    activeJobLeases: jobs.filter((job) =>
      !isTerminalJob(job.state)
      && (job.claimedBy !== undefined
        || job.leaseExpiresAt !== undefined)).length,
    activeCommands: commands.filter((command) =>
      inFlightCommandStates.has(command.state)).length,
    incapableActiveDeveloperIds,
    retainedWorkspaceJobIds,
  };
}

function sameIds(
  actual: readonly string[],
  expected: readonly string[],
): boolean {
  const normalized = [...new Set(actual)].sort();
  return normalized.length === expected.length
    && normalized.every((id, index) => id === expected[index]);
}

function resetCommands(data: BrokerData, organizationId: string) {
  return data.commands.filter((command) =>
    command.organizationId === organizationId
    && (
      command.envelope.type === "developer.triage.start"
      || command.envelope.type.startsWith("developer.investigation.")
    ));
}

function resetArtifacts(
  data: BrokerData,
  organizationId: string,
  jobIds: ReadonlySet<string>,
  incidentIds: ReadonlySet<string>,
) {
  return data.artifacts.filter((artifact) =>
    artifact.organizationId === organizationId
    && (
      (artifact.jobId !== undefined && jobIds.has(artifact.jobId))
      || (artifact.incidentId !== undefined
        && incidentIds.has(artifact.incidentId))
    ));
}
