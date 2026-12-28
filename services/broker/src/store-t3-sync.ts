import {
  T3SyncDemandSchema,
  type AgentInventory,
  type CommandEnvelope,
  type InvestigationJob,
  type T3SyncDemand,
  type T3SyncUpdate,
} from "@faultline/contracts";
import { invalidateJobApprovals } from "./approval-lifecycle.js";
import { appendCommandRecords } from "./store-control.js";
import { appendAudit, isTerminalJob, type BrokerData } from "./store-data.js";
import { applyConversationJobUpdate } from "./store-conversation-update.js";
import { StoreContext } from "./store-context.js";

const DEMAND_TTL_MS = 30_000;
const AGENT_LEASE_TTL_MS = 20_000;

export class T3SyncStore {
  constructor(private readonly context: StoreContext) {}

  async request(
    organizationId: string,
    runId: string,
    viewerId: string,
    actor: string,
    wakeCommand: CommandEnvelope,
    wakeAgent = true,
  ): Promise<{
    demand: T3SyncDemand;
    viewers: Array<{ actor: string; expiresAt: string }>;
    job: InvestigationJob;
    jobChanged: boolean;
  } | undefined> {
    const result = await this.context.mutate((data) => {
      const job = syncableJob(data, organizationId, runId);
      if (!job) return undefined;
      const now = new Date();
      const nowIso = now.toISOString();
      const expiresAt = new Date(now.getTime() + DEMAND_TTL_MS).toISOString();
      let record = data.t3SyncDemands.find((candidate) =>
        candidate.organizationId === organizationId
        && candidate.runId === runId);
      const activeViewers = record?.viewers.filter((viewer) =>
        Date.parse(viewer.expiresAt) > now.getTime()) ?? [];
      const viewers = activeViewers.filter((viewer) =>
        viewer.viewerId !== viewerId);
      viewers.push({ viewerId, actor, expiresAt });
      if (record) {
        record.stationId = job.engineWorkspace!.stationId;
        record.updatedAt = nowIso;
        record.viewers = viewers;
      } else {
        record = {
          organizationId,
          runId,
          stationId: job.engineWorkspace!.stationId,
          createdAt: nowIso,
          updatedAt: nowIso,
          viewers,
        };
        data.t3SyncDemands.push(record);
      }
      const wake = wakeAgent && activeViewers.length === 0;
      let jobChanged = false;
      if (wake) {
        record.wakeRequestedAt = nowIso;
        job.t3Sync = {
          status: "syncing",
          stationId: record.stationId,
          updatedAt: nowIso,
          ...(job.t3Sync?.lastSyncedAt
            ? { lastSyncedAt: job.t3Sync.lastSyncedAt }
            : {}),
          ...(job.t3EventCursor !== undefined
            ? { cursor: job.t3EventCursor }
            : {}),
          verificationStale: job.t3Sync?.verificationStale ?? false,
          ...(job.t3Sync?.workspaceChangedAt
            ? { workspaceChangedAt: job.t3Sync.workspaceChangedAt }
            : {}),
        };
        jobChanged = true;
        appendCommandRecords(data, [{
          ...wakeCommand,
          target: { kind: "agent", agentId: record.stationId },
        }], this.context.tenantLimits);
      }
      return {
        demand: T3SyncDemandSchema.parse({
          runId,
          stationId: record.stationId,
          expiresAt,
        }),
        viewers: [...new Map(viewers.map((viewer) => [viewer.actor, { actor: viewer.actor, expiresAt: viewer.expiresAt }])).values()],
        job,
        jobChanged,
        wake,
      };
    }, {
      organizationId,
      collections: [
        "jobs",
        "t3SyncDemands",
        "commands",
        "agents",
        "audits",
      ],
      appendOnlyCollections: ["audits"],
      locks: [
        { collection: "jobs", ids: [runId] },
        { collection: "t3SyncDemands", ids: [runId] },
        ...(wakeAgent
          ? [
              ...(wakeCommand.target.kind === "agent"
                ? [{ collection: "agents" as const, ids: [wakeCommand.target.agentId] }]
                : []),
              { collection: "commands" as const, ids: [wakeCommand.commandId] },
            ]
          : []),
      ],
    });
    if (result?.wake) {
      this.context.notifyCommandAvailable({
        organizationId,
        agentId: result.demand.stationId,
      });
    }
    return result && {
      demand: result.demand,
      viewers: result.viewers,
      job: result.job,
      jobChanged: result.jobChanged,
    };
  }

  async release(
    organizationId: string,
    runId: string,
    viewerId: string,
    stopCommand?: CommandEnvelope,
  ): Promise<{ job?: InvestigationJob; jobChanged: boolean }> {
    const result = await this.context.mutate((data) => {
      const now = new Date();
      const record = data.t3SyncDemands.find((candidate) =>
        candidate.organizationId === organizationId
        && candidate.runId === runId);
      if (!record) {
        return {
          job: undefined,
          jobChanged: false,
          stop: false,
          stationId: undefined,
        };
      }
      record.viewers = record.viewers.filter((viewer) =>
        viewer.viewerId !== viewerId
        && Date.parse(viewer.expiresAt) > now.getTime());
      record.updatedAt = now.toISOString();
      if (record.viewers.length) {
        return {
          job: undefined,
          jobChanged: false,
          stop: false,
          stationId: undefined,
        };
      }
      data.t3SyncDemands = data.t3SyncDemands.filter((candidate) =>
        candidate !== record);
      if (stopCommand) {
        appendCommandRecords(data, [{
          ...stopCommand,
          target: { kind: "agent", agentId: record.stationId },
        }], this.context.tenantLimits);
      }
      const job = data.jobs.find((candidate) =>
        candidate.organizationId === organizationId
        && candidate.id === runId);
      if (!job?.t3Sync || job.t3Sync.status === "idle") {
        return {
          job,
          jobChanged: false,
          stop: Boolean(stopCommand),
          stationId: record.stationId,
        };
      }
      job.t3Sync = {
        ...job.t3Sync,
        status: "idle",
        updatedAt: now.toISOString(),
      };
      return {
        job,
        jobChanged: true,
        stop: Boolean(stopCommand),
        stationId: record.stationId,
      };
    }, {
      organizationId,
      collections: [
        "jobs",
        "t3SyncDemands",
        "commands",
        "agents",
        "audits",
      ],
      appendOnlyCollections: ["audits"],
      locks: [
        { collection: "jobs", ids: [runId] },
        { collection: "t3SyncDemands", ids: [runId] },
        ...(stopCommand
          ? [{ collection: "commands" as const, ids: [stopCommand.commandId] }]
          : []),
      ],
    });
    if (result.stop && result.stationId) {
      this.context.notifyCommandAvailable({
        organizationId,
        agentId: result.stationId,
      });
    }
    return { job: result.job, jobChanged: result.jobChanged };
  }

  async listActive(agent: AgentInventory): Promise<T3SyncDemand[]> {
    return this.active(agent);
  }

  async getActive(
    agent: AgentInventory,
    runId: string,
  ): Promise<T3SyncDemand | undefined> {
    return (await this.active(agent, runId))[0];
  }

  async update(
    agent: AgentInventory,
    runId: string,
    update: T3SyncUpdate,
  ): Promise<InvestigationJob | undefined> {
    return this.context.mutate((data) => {
      const job = syncableJob(data, agent.organizationId, runId, agent.id);
      if (!job) return undefined;
      const priorPatchDigest = job.patchDigest;
      const evidenceChanged = Boolean(
        update.patchDigest
        && update.patchDigest !== priorPatchDigest
        && (priorPatchDigest
          || job.verification
          || job.publicationCommit
          || job.publicationPolicyHash),
      );
      const userVisibleActivityChanged = Boolean(
        (update.engineSummary !== undefined
          && update.engineSummary !== job.engineSummary)
        || (update.engineActivity !== undefined
          && JSON.stringify(update.engineActivity) !== JSON.stringify(job.engineActivity))
        || (update.t3Session !== undefined
          && JSON.stringify(update.t3Session) !== JSON.stringify(job.t3Sessions?.at(-1)))
        || (update.manifest !== undefined
          && JSON.stringify(update.manifest) !== JSON.stringify(job.manifest))
        || (update.patchDigest !== undefined
          && update.patchDigest !== job.patchDigest),
      );
      if (userVisibleActivityChanged) job.updatedAt = update.syncedAt;
      applyConversationJobUpdate(job, {
        state: job.state,
        ...(update.engineSummary ? { engineSummary: update.engineSummary } : {}),
        ...(update.engineActivity ? { engineActivity: update.engineActivity } : {}),
        ...(update.t3Environment ? { t3Environment: update.t3Environment } : {}),
        ...(update.t3Project ? { t3Project: update.t3Project } : {}),
        ...(update.t3Session
          ? {
              engineSessionId: update.t3Session.sessionId,
              engineSessionResumable: true,
              t3ThreadId: update.t3Session.threadId,
              t3EventCursor: update.t3Session.cursor,
              t3Sessions: [update.t3Session],
            }
          : {}),
      }, data);
      if (update.manifest) job.manifest = update.manifest;
      if (update.patchDigest) job.patchDigest = update.patchDigest;
      if (job.engineWorkspace && update.diskUsageBytes !== undefined && update.diskUsageObservedAt) {
        job.engineWorkspace.diskUsageBytes = update.diskUsageBytes;
        job.engineWorkspace.diskUsageObservedAt = update.diskUsageObservedAt;
      }
      if (evidenceChanged) {
        job.verification = undefined;
        job.publicationCommit = undefined;
        job.publicationPolicyHash = undefined;
        job.providerRequestDigest = undefined;
        invalidateJobApprovals(
          data,
          job.organizationId,
          job.id,
          agent.id,
          update.syncedAt,
          "Direct T3 activity changed the retained workspace, invalidating prior verification and publication approval.",
          "all",
        );
        appendAudit(data, {
          organizationId: job.organizationId,
          actor: agent.id,
          action: "investigation.t3.external-workspace-changed",
          targetType: "job",
          targetId: job.id,
          reason: "Direct T3 activity changed the retained workspace.",
          outcome: "succeeded",
        });
      }
      job.t3Sync = {
        status: update.status,
        stationId: agent.id,
        updatedAt: update.syncedAt,
        ...(update.status === "current"
          ? { lastSyncedAt: update.syncedAt }
          : job.t3Sync?.lastSyncedAt
            ? { lastSyncedAt: job.t3Sync.lastSyncedAt }
            : {}),
        ...(update.t3Session
          ? { cursor: update.t3Session.cursor }
          : job.t3Sync?.cursor !== undefined
            ? { cursor: job.t3Sync.cursor }
            : {}),
        ...(update.detail ? { detail: update.detail } : {}),
        verificationStale: evidenceChanged
          || job.t3Sync?.verificationStale
          || false,
        ...(evidenceChanged
          ? { workspaceChangedAt: update.syncedAt }
          : job.t3Sync?.workspaceChangedAt
            ? { workspaceChangedAt: job.t3Sync.workspaceChangedAt }
            : {}),
      };
      return job;
    }, {
      organizationId: agent.organizationId,
      locks: [
        { collection: "jobs", ids: [runId] },
        { collection: "t3SessionRecords" },
        { collection: "approvals" },
        { collection: "audits" },
      ],
    });
  }

  private async active(
    agent: AgentInventory,
    runId?: string,
  ): Promise<T3SyncDemand[]> {
    return this.context.mutate((data) => {
      const now = Date.now();
      const nowIso = new Date(now).toISOString();
      const leaseExpiresAt = new Date(now + AGENT_LEASE_TTL_MS).toISOString();
      const demands: T3SyncDemand[] = [];
      data.t3SyncDemands = data.t3SyncDemands.filter((record) => {
        if (record.organizationId !== agent.organizationId) return true;
        record.viewers = record.viewers.filter((viewer) =>
          Date.parse(viewer.expiresAt) > now);
        if (!record.viewers.length) {
          markT3SyncIdle(data, record.organizationId, record.runId, nowIso);
          return false;
        }
        if (record.stationId !== agent.id
          || (runId && record.runId !== runId)) return true;
        if (!syncableJob(data, agent.organizationId, record.runId, agent.id)) {
          markT3SyncIdle(data, record.organizationId, record.runId, nowIso);
          return false;
        }
        record.leaseExpiresAt = leaseExpiresAt;
        record.updatedAt = nowIso;
        demands.push(T3SyncDemandSchema.parse({
          runId: record.runId,
          stationId: record.stationId,
          expiresAt: record.viewers.reduce((latest, viewer) =>
            viewer.expiresAt > latest ? viewer.expiresAt : latest,
          record.viewers[0]!.expiresAt),
        }));
        return true;
      });
      return demands;
    }, {
      organizationId: agent.organizationId,
      locks: [
        { collection: "jobs" },
        { collection: "t3SyncDemands" },
      ],
    });
  }
}

function markT3SyncIdle(
  data: BrokerData,
  organizationId: string,
  runId: string,
  updatedAt: string,
): void {
  const job = data.jobs.find((candidate) =>
    candidate.organizationId === organizationId
    && candidate.id === runId);
  if (!job?.t3Sync || job.t3Sync.status === "idle") return;
  job.t3Sync = { ...job.t3Sync, status: "idle", updatedAt };
}

function syncableJob(
  data: BrokerData,
  organizationId: string,
  runId: string,
  stationId?: string,
): InvestigationJob | undefined {
  const job = data.jobs.find((candidate) =>
    candidate.organizationId === organizationId
    && candidate.id === runId);
  if (!job
    || job.engineId !== "t3"
    || !job.t3ThreadId
    || !job.engineSessionId
    || job.archivedAt
    || !isTerminalJob(job.state)
    || job.engineWorkspace?.status !== "retained"
    || (stationId && job.engineWorkspace.stationId !== stationId)) {
    return undefined;
  }
  return job;
}
