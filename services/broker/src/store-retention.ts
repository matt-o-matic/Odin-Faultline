import { randomUUID } from "node:crypto";
import { activityRetentionCutoff } from "./run-activity-history.js";
import {
  AUTHENTICATION_ORGANIZATION_ID,
  type ArtifactRecord,
} from "@faultline/contracts";
import {
  type ArtifactDeletionJob,
  type ClaimedArtifactDeletion,
} from "./retention-data.js";
import { BROKER_RETENTION_MAP } from "./retention-policy.js";
import { StoreContext } from "./store-context.js";
import {
  currentT3RetentionSettings,
  isT3RetentionCategory,
  t3ArtifactExpired,
} from "./t3-retention.js";
import {
  appendAudit,
  desiredStateFor,
  latestDesiredState,
  type BrokerData,
} from "./store-data.js";

export interface RetentionSweepResult {
  organizationsProcessed: number;
  queuedArtifactDeletions: number;
  detailedRecordsPruned: number;
  highLevelRecordsDeleted: number;
}

export interface RetentionAuditContext {
  actor: string;
  correlationId?: string;
  traceId?: string;
}

const terminalJobs = new Set([
  "complete",
  "failed",
  "cancelled",
  "duplicate",
]);
const terminalCommands = new Set([
  "succeeded",
  "failed",
  "cancelled",
  "rejected",
  "expired",
  "dead-letter",
]);
const terminalDevices = new Set(["decommissioned", "revoked"]);
const terminalEndpoints = new Set(["decommissioned", "revoked"]);
const terminalEnrollments = new Set(["completed", "cancelled", "abandoned"]);
const terminalDecommissions = new Set(["cancelled", "revoked", "failed"]);
const terminalReleases = new Set(["healthy", "rolled_back", "failed", "current"]);
const deletionLeaseMilliseconds = 2 * 60_000;
const maximumRetryDelayMilliseconds = 6 * 60 * 60_000;

export class RetentionStore {
  constructor(private readonly context: StoreContext) {
    void BROKER_RETENTION_MAP;
  }

  async runRetentionSweep(now = new Date()): Promise<RetentionSweepResult> {
    const authenticationRecordsPruned = await this.context.mutate(
      (data) => sweepAuthenticationData(data, now),
      {
        organizationId: AUTHENTICATION_ORGANIZATION_ID,
        collections: ["oidcAuthorizationTransactions"],
        locks: [{ collection: "oidcAuthorizationTransactions" }],
      },
    );
    const result = await this.sweepOrganizations(
      (await this.context.listOrganizationIds()).filter((organizationId) =>
        organizationId !== AUTHENTICATION_ORGANIZATION_ID),
      now,
      { actor: "system:retention" },
    );
    result.detailedRecordsPruned += authenticationRecordsPruned;
    return result;
  }

  async runTenantRetentionSweep(
    organizationId: string,
    now = new Date(),
    audit: RetentionAuditContext = { actor: "system:retention" },
  ): Promise<RetentionSweepResult> {
    return this.sweepOrganizations([organizationId], now, audit);
  }

  private async sweepOrganizations(
    organizations: readonly string[],
    now: Date,
    audit: RetentionAuditContext,
  ): Promise<RetentionSweepResult> {
    const result: RetentionSweepResult = {
      organizationsProcessed: 0,
      queuedArtifactDeletions: 0,
      detailedRecordsPruned: 0,
      highLevelRecordsDeleted: 0,
    };
    for (const organizationId of organizations) {
      const scope = {
        organizationId,
        locks: retentionLocks(),
        replaceCollections: ["audits" as const],
      };
      let tenant: Omit<RetentionSweepResult, "organizationsProcessed">;
      try {
        const transcriptPruned = await this.context.backend.pruneRunActivity?.(organizationId, activityRetentionCutoff(now)) ?? 0;
        tenant = await this.context.mutate(
          (data) => {
            const swept = sweepTenant(data, organizationId, now);
            swept.detailedRecordsPruned += transcriptPruned;
            appendRetentionAudit(
              data,
              organizationId,
              audit,
              "succeeded",
              swept,
            );
            return swept;
          },
          scope,
        );
      } catch (error) {
        await this.context.mutate((data) => {
          appendRetentionAudit(
            data,
            organizationId,
            audit,
            "failed",
          );
        }, { organizationId, locks: [{ collection: "audits" }] })
          .catch(() => undefined);
        throw error;
      }
      result.organizationsProcessed += 1;
      result.queuedArtifactDeletions += tenant.queuedArtifactDeletions;
      result.detailedRecordsPruned += tenant.detailedRecordsPruned;
      result.highLevelRecordsDeleted += tenant.highLevelRecordsDeleted;
    }
    return result;
  }

  async claimArtifactDeletionJobs(
    workerId: string,
    limit = 25,
    now = new Date(),
  ): Promise<ClaimedArtifactDeletion[]> {
    const maximum = Math.max(1, Math.min(100, Math.trunc(limit)));
    const claimed: ClaimedArtifactDeletion[] = [];
    for (const organizationId of await this.context
      .listArtifactDeletionOrganizationIds(now.toISOString())) {
      if (claimed.length >= maximum) break;
      const tenantClaims = await this.context.mutateArtifactDeletion({
        organizationId, limit: maximum - claimed.length, now: now.toISOString(),
      }, (data) => {
        const nowIso = now.toISOString();
        const candidates = data.artifactDeletionJobs
          .filter((job) => job.organizationId === organizationId
            && job.objectKey
            && eligibleForClaim(job, nowIso))
          .sort((left, right) =>
            (left.nextAttemptAt ?? left.createdAt).localeCompare(right.nextAttemptAt ?? right.createdAt)
            || left.id.localeCompare(right.id))
          .slice(0, maximum - claimed.length);
        return candidates.map((job) => {
          const claimToken = `${workerId}:${randomUUID()}`;
          job.state = "leased";
          job.claimToken = claimToken;
          job.leaseExpiresAt = new Date(now.getTime() + deletionLeaseMilliseconds).toISOString();
          job.attempts += 1;
          job.updatedAt = nowIso;
          return {
            id: job.id,
            organizationId: job.organizationId,
            artifactId: job.artifactId,
            category: job.category,
            objectKey: job.objectKey!,
            claimToken,
            attempts: job.attempts,
          };
        });
      });
      claimed.push(...tenantClaims);
    }
    return claimed;
  }

  async completeArtifactDeletion(
    organizationId: string,
    jobId: string,
    claimToken: string,
    now = new Date(),
  ): Promise<boolean> {
    return this.context.mutateArtifactDeletion({ organizationId, jobId, includeArtifact: true }, (data) => {
      const job = claimedJob(data.artifactDeletionJobs, organizationId, jobId, claimToken);
      if (!job) return false;
      data.artifacts = data.artifacts.filter((artifact) =>
        artifact.organizationId !== organizationId || artifact.id !== job.artifactId);
      job.state = "completed";
      job.completedAt = now.toISOString();
      job.updatedAt = job.completedAt;
      job.objectKey = undefined;
      job.claimToken = undefined;
      job.leaseExpiresAt = undefined;
      job.nextAttemptAt = undefined;
      job.failureCode = undefined;
      return true;
    });
  }

  async failArtifactDeletion(
    organizationId: string,
    jobId: string,
    claimToken: string,
    now = new Date(),
  ): Promise<boolean> {
    return this.context.mutateArtifactDeletion({ organizationId, jobId, includeArtifact: false }, (data) => {
      const job = claimedJob(data.artifactDeletionJobs, organizationId, jobId, claimToken);
      if (!job) return false;
      const retryDelay = Math.min(
        maximumRetryDelayMilliseconds,
        60_000 * 2 ** Math.min(10, Math.max(0, job.attempts - 1)),
      );
      job.state = "retry_wait";
      job.failureCode = "object-delete-failed";
      job.nextAttemptAt = new Date(now.getTime() + retryDelay).toISOString();
      job.updatedAt = now.toISOString();
      job.claimToken = undefined;
      job.leaseExpiresAt = undefined;
      return true;
    });
  }

  async listArtifactDeletionJobs(organizationId: string): Promise<ArtifactDeletionJob[]> {
    return (await this.context.read({
      organizationId,
      collections: ["artifactDeletionJobs"],
    })).artifactDeletionJobs
      .filter((job) => job.organizationId === organizationId)
      .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt));
  }
}

function appendRetentionAudit(
  data: BrokerData,
  organizationId: string,
  audit: RetentionAuditContext,
  outcome: "succeeded" | "failed",
  swept?: Omit<RetentionSweepResult, "organizationsProcessed">,
): void {
  appendAudit(data, {
    organizationId,
    actor: audit.actor,
    action: "retention.sweep",
    targetType: "organization",
    targetId: organizationId,
    reason: outcome === "succeeded"
      ? "Tenant retention policy enforced."
      : "Tenant retention policy enforcement failed.",
    outcome,
    correlationId: audit.correlationId,
    traceId: audit.traceId,
    counts: swept ? {
      queuedArtifactDeletions: swept.queuedArtifactDeletions,
      detailedRecordsPruned: swept.detailedRecordsPruned,
      highLevelRecordsDeleted: swept.highLevelRecordsDeleted,
    } : undefined,
  });
}

function retentionLocks() {
  return [
    { collection: "artifactDeletionJobs" as const },
    { collection: "artifacts" as const },
    { collection: "jobs" as const },
    { collection: "incidents" as const },
    { collection: "approvals" as const },
    { collection: "audits" as const },
    { collection: "devices" as const },
    { collection: "deviceEndpoints" as const },
    { collection: "pairingKeys" as const },
    { collection: "enrollmentTransactions" as const },
    { collection: "decommissionRequests" as const },
    { collection: "deviceReleaseStates" as const },
    { collection: "repositoryDesiredStates" as const },
    { collection: "agents" as const },
    { collection: "observedStates" as const },
    { collection: "agentSessions" as const },
    { collection: "commands" as const },
    { collection: "accessTokens" as const },
    { collection: "tenantMemberships" as const },
    { collection: "portalSessions" as const },
  ];
}

function sweepTenant(
  data: BrokerData,
  organizationId: string,
  now: Date,
): Omit<RetentionSweepResult, "organizationsProcessed"> {
  const retention = desiredStateFor(data, organizationId).configuration.retention;
  const detailedCutoff = new Date(now.getTime() - retention.detailedDays * 86_400_000).toISOString();
  const highLevelCutoff = new Date(now.getTime() - retention.highLevelDays * 86_400_000).toISOString();
  const nowIso = now.toISOString();
  const t3Retention = currentT3RetentionSettings();
  let queuedArtifactDeletions = 0;
  let detailedRecordsPruned = 0;
  let highLevelRecordsDeleted = 0;

  for (const artifact of data.artifacts) {
    const expired = isT3RetentionCategory(artifact.category)
      ? t3ArtifactExpired(artifact, now, t3Retention)
      : artifact.expiresAt <= nowIso;
    if (artifact.organizationId !== organizationId
      || !expired
      || data.artifactDeletionJobs.some((job) =>
        job.organizationId === organizationId && job.artifactId === artifact.id)) continue;
    data.artifactDeletionJobs.push(deletionJob(artifact, nowIso));
    queuedArtifactDeletions += 1;
  }
  for (const key of data.pairingKeys) {
    if (key.organizationId === organizationId && key.status === "available" && key.expiresAt <= nowIso) {
      key.status = "expired";
      key.sealedDisplaySecret = undefined;
    }
    const terminalAt = key.consumedAt ?? key.revokedAt ?? key.expiresAt;
    if (key.organizationId === organizationId
      && !["available", "reserved"].includes(key.status)
      && terminalAt < detailedCutoff
      && (key.secretHash !== undefined || key.sealedDisplaySecret !== undefined)) {
      key.secretHash = undefined;
      key.sealedDisplaySecret = undefined;
      key.retentionPrunedAt = nowIso;
      detailedRecordsPruned += 1;
    }
  }

  for (const incident of data.incidents) {
    if (incident.organizationId !== organizationId) continue;
    if (!incident.error) {
      console.warn(
        `[broker-retention] Preserving schema-invalid incident ${incident.id}; detailed retention was skipped.`,
      );
      continue;
    }
    if (incident.lastSeenAt >= detailedCutoff) continue;
    const prior = JSON.stringify([
      incident.error,
      incident.triage,
      incident.timeline,
      incident.recurrence?.recentOccurrences,
    ]);
    incident.error.message = incident.title;
    incident.error.stack = undefined;
    incident.error.attributes = {};
    incident.triage = undefined;
    if (incident.recurrence) {
      incident.recurrence.recentOccurrences = undefined;
    }
    incident.timeline = incident.timeline.filter((event) =>
      ["issue", "pull-request", "job", "status"].includes(event.kind));
    if (prior !== JSON.stringify([
      incident.error,
      incident.triage,
      incident.timeline,
      incident.recurrence?.recentOccurrences,
    ])) detailedRecordsPruned += 1;
  }
  for (const job of data.jobs) {
    if (
      job.organizationId !== organizationId
      || job.updatedAt >= detailedCutoff
      || job.pendingEngineFollowUp
      || job.pendingVerificationResume
      || job.pendingOperatorSubmission
      || job.engineWorkspace?.status === "retained"
      || job.engineWorkspace?.status === "cleanup-pending"
      // Pruning the manifest, verification, or policy hash would make a
      // live approval's subject unverifiable; keep the evidence while
      // any approval is still pending or approved.
      || data.approvals.some((approval) =>
        approval.organizationId === organizationId
        && approval.jobId === job.id
        && ["pending", "approved"].includes(approval.status))
    ) continue;
    const prior = JSON.stringify([
      job.codexThreadId,
      job.engineSessionId,
      job.engineSummary,
      job.engineRoutes,
      job.manifest,
      job.verification,
      job.providerAudits,
      job.publicationCommit,
      job.publicationPolicyHash,
      job.duplicateCandidates,
    ]);
    job.codexThreadId = undefined;
    job.engineSessionId = undefined;
    job.engineSummary = undefined;
    job.engineRoutes = [];
    job.manifest = undefined;
    job.verification = undefined;
    job.providerAudits = undefined;
    job.publicationCommit = undefined;
    job.publicationPolicyHash = undefined;
    job.duplicateCandidates = [];
    if (prior !== JSON.stringify([
      job.codexThreadId,
      job.engineSessionId,
      job.engineSummary,
      job.engineRoutes,
      job.manifest,
      job.verification,
      job.providerAudits,
      job.publicationCommit,
      job.publicationPolicyHash,
      job.duplicateCandidates,
    ])) detailedRecordsPruned += 1;
  }
  for (const observed of data.observedStates) {
    if (observed.organizationId !== organizationId || observed.observedAt >= detailedCutoff) continue;
    const prior = JSON.stringify([
      observed.sourceHealth,
      observed.checkouts,
      observed.engineAccounts,
      observed.engineAccountReports,
      observed.engineRouting,
      observed.repositoryCatalog,
      observed.connection?.lastError,
    ]);
    observed.sourceHealth = undefined;
    observed.checkouts = undefined;
    observed.engineAccounts = undefined;
    observed.engineAccountReports = undefined;
    observed.engineRouting = undefined;
    observed.repositoryCatalog = undefined;
    if (observed.connection) observed.connection.lastError = undefined;
    if (prior !== JSON.stringify([
      observed.sourceHealth,
      observed.checkouts,
      observed.engineAccounts,
      observed.engineAccountReports,
      observed.engineRouting,
      observed.repositoryCatalog,
      observed.connection?.lastError,
    ])) detailedRecordsPruned += 1;
  }
  detailedRecordsPruned += removeWhere(data.agentSessions, (session) =>
    session.organizationId === organizationId
    && session.state !== "active"
    && Boolean(session.closedAt && session.closedAt < detailedCutoff),
  (next) => { data.agentSessions = next; });
  for (const command of data.commands) {
    if (command.organizationId !== organizationId
      || command.updatedAt >= detailedCutoff
      || !terminalCommands.has(command.state)) continue;
    if (command.message !== undefined || command.result !== undefined) detailedRecordsPruned += 1;
    command.message = undefined;
    command.result = undefined;
  }
  for (const receipt of data.mutationReceipts) {
    if (receipt.organizationId !== organizationId || receipt.createdAt >= detailedCutoff) continue;
    if (receipt.payload !== undefined) detailedRecordsPruned += 1;
    receipt.payload = undefined;
  }
  for (const transaction of data.enrollmentTransactions) {
    const terminalAt = transaction.completedAt ?? transaction.cancelledAt ?? transaction.createdAt;
    if (transaction.organizationId !== organizationId
      || !terminalEnrollments.has(transaction.state)
      || !terminalAt
      || terminalAt >= detailedCutoff) continue;
    const prior = JSON.stringify([
      transaction.proofNonceHash,
      transaction.proofNonceExpiresAt,
      transaction.setupTokenHash,
      transaction.setupTokenExpiresAt,
      transaction.finalizeNonceHash,
      transaction.finalizeNonceExpiresAt,
      transaction.failureDetail,
      transaction.steps,
    ]);
    transaction.proofNonceHash = undefined;
    transaction.proofNonceExpiresAt = undefined;
    transaction.setupTokenHash = undefined;
    transaction.setupTokenExpiresAt = undefined;
    transaction.finalizeNonceHash = undefined;
    transaction.finalizeNonceExpiresAt = undefined;
    transaction.failureDetail = undefined;
    transaction.steps = transaction.steps.map((step) => ({ ...step, failureDetail: undefined }));
    transaction.retentionPrunedAt = nowIso;
    if (prior !== JSON.stringify([
      transaction.proofNonceHash,
      transaction.proofNonceExpiresAt,
      transaction.setupTokenHash,
      transaction.setupTokenExpiresAt,
      transaction.finalizeNonceHash,
      transaction.finalizeNonceExpiresAt,
      transaction.failureDetail,
      transaction.steps,
    ])) detailedRecordsPruned += 1;
  }

  detailedRecordsPruned += removeWhere(data.triageTasks, (task) =>
    task.organizationId === organizationId && task.updatedAt < detailedCutoff, (next) => { data.triageTasks = next; });
  detailedRecordsPruned += removeWhere(data.eventReceipts, (receipt) =>
    receipt.organizationId === organizationId && receipt.receivedAt < detailedCutoff, (next) => { data.eventReceipts = next; });
  detailedRecordsPruned += removeWhere(data.commandAttempts, (attempt) =>
    attempt.organizationId === organizationId && attempt.updatedAt < detailedCutoff, (next) => { data.commandAttempts = next; });
  detailedRecordsPruned += removeWhere(data.enrollmentTokens, (token) =>
    token.organizationId === organizationId
    && (token.usedAt ?? token.expiresAt) < detailedCutoff, (next) => { data.enrollmentTokens = next; });
  detailedRecordsPruned += removeWhere(data.accessTokens, (token) =>
    token.organizationId === organizationId && token.expiresAt <= nowIso, (next) => { data.accessTokens = next; });
  detailedRecordsPruned += removeWhere(data.usedAgentNonces, (nonce) =>
    nonce.organizationId === organizationId && nonce.usedAt < detailedCutoff, (next) => { data.usedAgentNonces = next; });
  detailedRecordsPruned += removeWhere(data.emailCredentials, (credential) =>
    credential.organizationId === organizationId
    && Boolean(credential.revokedAt && credential.revokedAt < detailedCutoff),
  (next) => { data.emailCredentials = next; });
  detailedRecordsPruned += removeWhere(data.emailDeliveryReceipts, (receipt) =>
    receipt.organizationId === organizationId && receipt.receivedAt < detailedCutoff,
  (next) => { data.emailDeliveryReceipts = next; });
  detailedRecordsPruned += removeWhere(data.emailIntakes, (intake) =>
    intake.organizationId === organizationId && intake.updatedAt < detailedCutoff,
  (next) => { data.emailIntakes = next; });
  detailedRecordsPruned += removeWhere(data.emailAttachments, (attachment) =>
    attachment.organizationId === organizationId && attachment.createdAt < detailedCutoff,
  (next) => { data.emailAttachments = next; });
  highLevelRecordsDeleted += removeWhere(data.emailConversations, (conversation) =>
    conversation.organizationId === organizationId && conversation.lastActivityAt < highLevelCutoff,
  (next) => { data.emailConversations = next; });

  for (const session of data.portalSessions) {
    if (session.organizationId !== organizationId
      || session.revokedAt
      || (session.idleExpiresAt > nowIso
        && session.absoluteExpiresAt > nowIso)) continue;
    session.revokedAt = session.idleExpiresAt < session.absoluteExpiresAt
      ? session.idleExpiresAt
      : session.absoluteExpiresAt;
    session.revocationReason = "expired";
  }

  const activeIncidentIds = new Set(data.jobs
    .filter((job) => job.organizationId === organizationId && !terminalJobs.has(job.state))
    .map((job) => job.incidentId));
  const expiredIncidentIds = new Set(data.incidents
    .filter((incident) =>
      incident.organizationId === organizationId
      && Boolean(incident.error)
      && incident.lastSeenAt < highLevelCutoff
      && !activeIncidentIds.has(incident.id))
    .map((incident) => incident.id));
  highLevelRecordsDeleted += removeWhere(data.incidents, (incident) =>
    expiredIncidentIds.has(incident.id), (next) => { data.incidents = next; });
  highLevelRecordsDeleted += removeWhere(data.jobs, (job) =>
    job.organizationId === organizationId
    && (expiredIncidentIds.has(job.incidentId)
      || (terminalJobs.has(job.state) && job.updatedAt < highLevelCutoff)), (next) => { data.jobs = next; });
  highLevelRecordsDeleted += removeWhere(data.triageTasks, (task) =>
    task.organizationId === organizationId && expiredIncidentIds.has(task.incidentId), (next) => { data.triageTasks = next; });
  highLevelRecordsDeleted += removeWhere(data.approvals, (approval) =>
    approval.organizationId === organizationId
    && (expiredIncidentIds.has(approval.incidentId)
      || (approval.decidedAt ?? approval.requestedAt) < highLevelCutoff), (next) => { data.approvals = next; });
  highLevelRecordsDeleted += removeWhere(data.commands, (command) =>
    command.organizationId === organizationId
    && terminalCommands.has(command.state)
    && command.updatedAt < highLevelCutoff, (next) => { data.commands = next; });
  highLevelRecordsDeleted += removeWhere(data.audits, (audit) =>
    audit.organizationId === organizationId && audit.at < highLevelCutoff, (next) => { data.audits = next; });
  highLevelRecordsDeleted += removeWhere(data.mutationReceipts, (receipt) =>
    receipt.organizationId === organizationId && receipt.createdAt < highLevelCutoff, (next) => { data.mutationReceipts = next; });

  const latestRevisionId = latestDesiredState(data.repositoryDesiredStates, organizationId)?.revisionId;
  highLevelRecordsDeleted += removeWhere(data.repositoryDesiredStates, (revision) =>
    revision.organizationId === organizationId
    && revision.revisionId !== latestRevisionId
    && revision.authoredAt < highLevelCutoff, (next) => { data.repositoryDesiredStates = next; });

  const removedDeviceIds = new Set(data.devices.filter((device) =>
    device.organizationId === organizationId
    && terminalDevices.has(device.lifecycleState)
    && lifecycleTimestamp(data, device.deviceId, device.decommissionRequestId, device.lastSeenAt ?? device.enrolledAt) < highLevelCutoff)
    .map((device) => device.deviceId));
  highLevelRecordsDeleted += removeWhere(data.devices, (device) =>
    device.organizationId === organizationId && removedDeviceIds.has(device.deviceId), (next) => { data.devices = next; });
  const removedEndpointIds = new Set(data.deviceEndpoints.filter((endpoint) =>
    endpoint.organizationId === organizationId
    && (removedDeviceIds.has(endpoint.deviceId)
      || (terminalEndpoints.has(endpoint.lifecycleState)
        && lifecycleTimestamp(data, endpoint.endpointId, endpoint.decommissionRequestId, endpoint.lastSeenAt) < highLevelCutoff)))
    .map((endpoint) => endpoint.endpointId));
  highLevelRecordsDeleted += removeWhere(data.deviceEndpoints, (endpoint) =>
    endpoint.organizationId === organizationId && removedEndpointIds.has(endpoint.endpointId), (next) => { data.deviceEndpoints = next; });
  highLevelRecordsDeleted += removeWhere(data.agents, (agent) =>
    agent.organizationId === organizationId
    && (removedEndpointIds.has(agent.id)
      || (agent.status === "revoked" && Boolean(agent.revokedAt && agent.revokedAt < highLevelCutoff))), (next) => { data.agents = next; });
  highLevelRecordsDeleted += removeWhere(data.observedStates, (observed) =>
    observed.organizationId === organizationId && removedEndpointIds.has(observed.agentId), (next) => { data.observedStates = next; });
  highLevelRecordsDeleted += removeWhere(data.agentSessions, (session) =>
    session.organizationId === organizationId && removedEndpointIds.has(session.agentId), (next) => { data.agentSessions = next; });
  highLevelRecordsDeleted += removeWhere(data.pairingKeys, (key) =>
    key.organizationId === organizationId
    && !["available", "reserved"].includes(key.status)
    && (key.consumedAt ?? key.revokedAt ?? key.expiresAt) < highLevelCutoff, (next) => { data.pairingKeys = next; });
  highLevelRecordsDeleted += removeWhere(data.enrollmentTransactions, (transaction) =>
    transaction.organizationId === organizationId
    && terminalEnrollments.has(transaction.state)
    && (transaction.completedAt ?? transaction.cancelledAt ?? transaction.createdAt) < highLevelCutoff,
  (next) => { data.enrollmentTransactions = next; });
  highLevelRecordsDeleted += removeWhere(data.decommissionRequests, (request) =>
    request.organizationId === organizationId
    && terminalDecommissions.has(request.state)
    && request.updatedAt < highLevelCutoff, (next) => { data.decommissionRequests = next; });
  highLevelRecordsDeleted += removeWhere(data.deviceReleaseStates, (release) =>
    release.organizationId === organizationId
    && terminalReleases.has(release.state)
    && (removedDeviceIds.has(release.deviceId)
      || (!data.devices.some((device) => device.deviceId === release.deviceId)
        && (release.completedAt ?? release.startedAt ?? release.requestedAt) < highLevelCutoff)),
  (next) => { data.deviceReleaseStates = next; });
  highLevelRecordsDeleted += removeWhere(data.artifactDeletionJobs, (job) =>
    job.organizationId === organizationId
    && job.state === "completed"
    && Boolean(job.completedAt && job.completedAt < highLevelCutoff),
  (next) => { data.artifactDeletionJobs = next; });
  highLevelRecordsDeleted += removeWhere(data.portalSessions, (session) =>
    session.organizationId === organizationId
    && Boolean(session.revokedAt && session.revokedAt < highLevelCutoff),
  (next) => { data.portalSessions = next; });
  const retainedMembershipIds = new Set(data.portalSessions
    .filter((session) => session.organizationId === organizationId)
    .map((session) => session.membershipId));
  highLevelRecordsDeleted += removeWhere(data.tenantMemberships, (membership) =>
    membership.organizationId === organizationId
    && membership.status === "disabled"
    && Boolean(membership.disabledAt
      && membership.disabledAt < highLevelCutoff)
    && !retainedMembershipIds.has(membership.membershipId),
  (next) => { data.tenantMemberships = next; });

  return { queuedArtifactDeletions, detailedRecordsPruned, highLevelRecordsDeleted };
}

function deletionJob(artifact: ArtifactRecord, now: string): ArtifactDeletionJob {
  return {
    id: `del_${randomUUID()}`,
    organizationId: artifact.organizationId,
    artifactId: artifact.id,
    category: artifact.category,
    objectKey: artifact.objectKey,
    state: "queued",
    attempts: 0,
    createdAt: now,
    updatedAt: now,
  };
}

function sweepAuthenticationData(data: BrokerData, now: Date): number {
  const cutoff = new Date(now.getTime() - 30 * 86_400_000).toISOString();
  return removeWhere(
    data.oidcAuthorizationTransactions,
    (transaction) => (transaction.consumedAt ?? transaction.expiresAt)
      < cutoff,
    (next) => {
      data.oidcAuthorizationTransactions = next;
    },
  );
}

function eligibleForClaim(job: ArtifactDeletionJob, now: string): boolean {
  if (job.state === "queued") return true;
  if (job.state === "retry_wait") return !job.nextAttemptAt || job.nextAttemptAt <= now;
  return job.state === "leased" && Boolean(job.leaseExpiresAt && job.leaseExpiresAt <= now);
}

function claimedJob(
  jobs: ArtifactDeletionJob[],
  organizationId: string,
  jobId: string,
  claimToken: string,
): ArtifactDeletionJob | undefined {
  return jobs.find((job) =>
    job.organizationId === organizationId
    && job.id === jobId
    && job.state === "leased"
    && job.claimToken === claimToken);
}

function lifecycleTimestamp(
  data: BrokerData,
  targetId: string,
  requestId: string | undefined,
  fallback: string | undefined,
): string {
  const request = requestId
    ? data.decommissionRequests.find((candidate) => candidate.decommissionRequestId === requestId)
    : undefined;
  const audit = data.audits
    .filter((candidate) => candidate.targetId === targetId
      && (candidate.action.includes("decommission") || candidate.action === "device.force-remove"))
    .sort((left, right) => right.at.localeCompare(left.at))[0];
  return request?.updatedAt ?? audit?.at ?? fallback ?? new Date().toISOString();
}

function removeWhere<T>(
  values: T[],
  predicate: (value: T) => boolean,
  assign: (remaining: T[]) => void,
): number {
  const remaining = values.filter((value) => !predicate(value));
  const removed = values.length - remaining.length;
  if (removed) assign(remaining);
  return removed;
}
