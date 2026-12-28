import { withRunActivity } from "./run-activity.js";
import {
  FileStateBackend,
  PostgresStateBackend,
  type StateBackend,
  type StateLockCollection,
  type StateReadScope,
  type StateTransactionScope,
} from "./state-backend.js";
import {
  emptyData,
  normalizeData,
  type AgentRecord,
  type BrokerData,
} from "./store-data.js";
import { convergeCanonicalIncidentClusters } from "./store-canonical-incident-migration.js";
import { strandedEngineFollowUp } from "./store-conversation-recovery.js";
import {
  tenantResourceLimits,
  type TenantResourceLimits,
} from "./tenant-limits.js";
import type { CommandTarget } from "@faultline/contracts";
import {
  AgentInventorySchema,
  ApprovalRecordSchema,
  RepositoryDesiredStateSchema,
  type ApprovalRecord,
  type TriageTask,
} from "@faultline/contracts";
import {
  artifactPageFromRecords,
  type ArtifactPage,
  type ArtifactPageRequest,
} from "./state-backend-artifacts.js";
import type {
  ArtifactDeletionWorkset,
  IncidentIngestionWorksetInput,
  IncidentWorksetOptions,
} from "./state-backend-types.js";

export interface CommandAvailableSignal {
  organizationId: string;
  target?: CommandTarget;
  agentId?: string;
}

export interface StoreOptions {
  projectRoot?: string;
  recurrenceWindowMinutes?: number;
  compatibilityMonitorAgentIds?: readonly string[];
  pairingDisplaySecret?: string;
  tenantLimits?: Partial<TenantResourceLimits>;
  emailCredentialKey?: string;
}

export class StoreContext {
  readonly projectRoot: string;
  readonly backend: StateBackend;
  readonly recurrenceWindowMinutes: number;
  readonly compatibilityMonitorAgentIds: ReadonlySet<string>;
  readonly pairingDisplaySecret: string | undefined;
  readonly tenantLimits: TenantResourceLimits;
  readonly emailCredentialKey: string | undefined;
  private globalMutationChain: Promise<unknown> = Promise.resolve();
  private readonly tenantMutationChains = new Map<string, Promise<unknown>>();
  private readonly commandAvailableListeners = new Set<
    (signal: CommandAvailableSignal) => void
  >();
  private readonly developerWorkAvailableListeners = new Set<
    (organizationId: string) => void
  >();

  constructor(backend: string | StateBackend, options: StoreOptions = {}) {
    this.projectRoot = options.projectRoot ?? process.cwd();
    this.backend = typeof backend === "string" ? new FileStateBackend(backend) : backend;
    this.recurrenceWindowMinutes = options.recurrenceWindowMinutes ?? 24 * 60;
    this.compatibilityMonitorAgentIds = new Set(options.compatibilityMonitorAgentIds ?? []);
    this.tenantLimits = tenantResourceLimits(options.tenantLimits);
    this.emailCredentialKey = options.emailCredentialKey
      ?? process.env.FAULTLINE_EMAIL_CREDENTIAL_KEY;
    this.pairingDisplaySecret = options.pairingDisplaySecret
      ?? process.env.FAULTLINE_PAIRING_DISPLAY_SECRET
      ?? (process.env.NODE_ENV === "production" ? undefined : process.env.FAULTLINE_SESSION_SECRET);
  }

  async initialize(): Promise<void> {
    await this.backend.initialize(emptyData());
    if (this.backend instanceof PostgresStateBackend) return;
    const data = await this.read();
    convergeCanonicalIncidentClusters(data.incidents, data.jobs);
    await this.write(data);
  }

  async read(scope?: StateReadScope): Promise<BrokerData> {
    return normalizeData(
      await this.backend.read(scope),
      scope?.organizationId,
      scope?.collections === undefined,
    );
  }

  async readAll(): Promise<BrokerData> {
    return this.read();
  }

  async readConsoleDetail(input: import("./state-backend-console-detail.js").ConsoleDetailRequest): Promise<BrokerData & { linkedDuplicateCount: number; linkedDuplicateOccurrences: number; combinedIncidentCount: number }> {
    if (this.backend.readConsoleDetail) {
      const document = await this.backend.readConsoleDetail(input) as Record<string, unknown>;
      return { ...normalizeData(document, input.organizationId, false),
        linkedDuplicateCount: Number(document.linkedDuplicateCount ?? 0),
        combinedIncidentCount: Number(document.combinedIncidentCount ?? 0),
        linkedDuplicateOccurrences: Number(document.linkedDuplicateOccurrences ?? 0) };
    }
    const data = await this.read({ organizationId: input.organizationId,
      collections: ["jobs", "incidents", "agents", "observedStates", "repositoryDesiredStates", "approvals"] });
    data.jobs = data.jobs.map(({ engineActivity: _activity, ...job }) => job);
    const incidentId = input.incidentId ?? data.jobs.find((job) => job.id === input.jobId)?.incidentId;
    const linked = data.incidents.filter((incident) => incident.duplicateOfIncidentId === incidentId);
    return { ...data, linkedDuplicateCount: linked.length,
      combinedIncidentCount: data.incidents.filter((incident) => !incident.duplicateOfIncidentId && incident.combinedInvestigation?.primaryIncidentId === incidentId).length,
      linkedDuplicateOccurrences: linked.reduce((sum, incident) => sum + incident.occurrences, 0) };
  }

  async listOrganizationIds(): Promise<string[]> {
    return this.backend.listOrganizationIds();
  }

  async listArtifactDeletionOrganizationIds(now: string): Promise<string[]> {
    return this.backend.listArtifactDeletionOrganizationIds(now);
  }

  async readDeveloperDispatchData(organizationId: string): Promise<BrokerData> {
    if (this.backend.readDeveloperDispatchDocument) {
      return normalizeData(
        await this.backend.readDeveloperDispatchDocument(organizationId),
        organizationId,
        false,
      );
    }
    return this.read({
      organizationId,
      collections: [
        "agents",
        "observedStates",
        "repositoryDesiredStates",
        "agentSessions",
        "commands",
        "triageTasks",
        "jobs",
        "incidents",
      ],
    });
  }

  async listExpiredJobLeaseRefs(
    organizationId: string,
    now: string,
  ): Promise<Array<{ jobId: string; incidentId: string }>> {
    if (this.backend.listExpiredJobLeaseRefs) {
      return this.backend.listExpiredJobLeaseRefs(organizationId, now);
    }
    const data = await this.read({
      organizationId,
      collections: ["jobs"],
    });
    return data.jobs.flatMap((job) =>
      job.organizationId === organizationId
        && job.state !== "queued"
        && ![
          "duplicate",
          "possible-duplicate",
          "blocked",
          "cancelled",
          "failed",
          "complete",
        ].includes(job.state)
        && Boolean(job.leaseExpiresAt && job.leaseExpiresAt <= now)
        ? [{ jobId: job.id, incidentId: job.incidentId }]
        : []);
  }

  async listExpiredTriageTaskLeaseRefs(
    organizationId: string,
    now: string,
  ): Promise<Array<{ taskId: string }>> {
    if (this.backend.listExpiredTriageTaskLeaseRefs) {
      return this.backend.listExpiredTriageTaskLeaseRefs(organizationId, now);
    }
    const data = await this.read({
      organizationId,
      collections: ["triageTasks"],
    });
    return data.triageTasks.flatMap((task) =>
      task.organizationId === organizationId
        && task.state === "claimed"
        && Boolean(task.leaseExpiresAt && task.leaseExpiresAt <= now)
        ? [{ taskId: task.id }]
        : []);
  }

  async listDueAzureDevOpsSourceRefs(observedAt: string) {
    if (this.backend.azureDevOpsReader?.listDueSourceRefs) {
      return this.backend.azureDevOpsReader.listDueSourceRefs(observedAt);
    }
    const data = await this.read({
      collections: ["repositoryDesiredStates", "azureDevOpsSourceStates"],
    });
    const byTenant = new Map<string, typeof data.repositoryDesiredStates[number]>();
    for (const state of data.repositoryDesiredStates) {
      const current = byTenant.get(state.organizationId);
      if (!current || state.authoredAt > current.authoredAt) {
        byTenant.set(state.organizationId, state);
      }
    }
    const observed = Date.parse(observedAt);
    return [...byTenant.values()].flatMap((desired) =>
      (desired.configuration.azureDevOpsIngestion?.sources ?? []).flatMap((source) => {
        if (!source.enabled) return [];
        const state = data.azureDevOpsSourceStates.find((candidate) =>
          candidate.organizationId === desired.organizationId
          && candidate.sourceId === source.id);
        const lastPoll = Date.parse(
          state?.health.lastSuccessfulPollAt
            ?? state?.health.lastCheckedAt
            ?? "",
        );
        if (Number.isFinite(lastPoll)
          && lastPoll + source.pollIntervalSeconds * 1_000 > observed) {
          return [];
        }
        if (state?.leaseExpiresAt
          && Date.parse(state.leaseExpiresAt) > observed) return [];
        return [{ organizationId: desired.organizationId, sourceId: source.id }];
      }),
    );
  }

  async listArtifactsPage(input: ArtifactPageRequest): Promise<ArtifactPage> {
    if (this.backend.listArtifactsPage) {
      return this.backend.listArtifactsPage(input);
    }
    const data = await this.read({
      organizationId: input.organizationId,
      collections: ["artifacts", "artifactDeletionJobs"],
    });
    return artifactPageFromRecords(data.artifacts, data.artifactDeletionJobs, input);
  }

  async findPortalSessionByTokenHash(
    tokenHash: string,
  ): Promise<Record<string, unknown> | undefined> {
    if (this.backend.findPortalSessionByTokenHash) {
      return this.backend.findPortalSessionByTokenHash(tokenHash);
    }
    return (await this.read({
      collections: ["portalSessions"],
    })).portalSessions.find((session) => session.tokenHash === tokenHash);
  }

  async findAgentById(agentId: string): Promise<AgentRecord | undefined> {
    const found = this.backend.findAgentById
      ? await this.backend.findAgentById(agentId)
      : (await this.read({ collections: ["agents"] }))
        .agents.find((agent) => agent.id === agentId);
    return agentRecord(found);
  }

  async authenticateAgentAccessToken(
    tokenHash: string,
    now: string,
    expected?: { organizationId: string; agentId: string },
  ): Promise<AgentRecord | undefined> {
    if (this.backend.authenticateAgentAccessToken) {
      const found = await this.backend.authenticateAgentAccessToken(
        tokenHash,
        now,
        expected,
      );
      return agentRecord(found);
    }
    const data = await this.read(expected ? {
      organizationId: expected.organizationId,
      collections: ["agents", "accessTokens"],
    } : {
      collections: ["agents", "accessTokens"],
    });
    const token = data.accessTokens.find((candidate) =>
      candidate.tokenHash === tokenHash && candidate.expiresAt > now);
    return token ? data.agents.find((agent) =>
      agent.id === token.agentId
      && agent.status === "active"
      && (!expected || (
        agent.id === expected.agentId
        && agent.organizationId === expected.organizationId
      ))) : undefined;
  }

  async findApprovalById(
    organizationId: string,
    approvalId: string,
  ): Promise<ApprovalRecord | undefined> {
    const found = this.backend.findApprovalById
      ? await this.backend.findApprovalById(organizationId, approvalId)
      : (await this.read({ organizationId, collections: ["approvals"] }))
        .approvals.find((approval) => approval.id === approvalId);
    const parsed = ApprovalRecordSchema.safeParse(found);
    return parsed.success ? parsed.data : undefined;
  }

  async findTriageTaskById(
    taskId: string,
  ): Promise<TriageTask | undefined> {
    const found = this.backend.findTriageTaskById
      ? await this.backend.findTriageTaskById(taskId)
      : (await this.read({ collections: ["triageTasks"] }))
        .triageTasks.find((task) => task.id === taskId);
    if (!found) return undefined;
    return normalizeData(
      { triageTasks: [found] },
      undefined,
      false,
    ).triageTasks[0];
  }

  async listStrandedEngineFollowUpJobRefs(
    organizationId: string,
  ): Promise<Array<{ jobId: string; incidentId: string }>> {
    if (this.backend.listStrandedEngineFollowUpJobRefs) {
      return this.backend.listStrandedEngineFollowUpJobRefs(organizationId);
    }
    const data = await this.read({
      organizationId,
      collections: ["jobs"],
    });
    return data.jobs
      .filter((job) =>
        job.organizationId === organizationId
        && strandedEngineFollowUp(job))
      .map((job) => ({ jobId: job.id, incidentId: job.incidentId }));
  }

  async listApprovedParkedApprovalRefs(organizationId: string) {
    if (this.backend.listApprovedParkedApprovalRefs) {
      return this.backend.listApprovedParkedApprovalRefs(organizationId);
    }
    const data = await this.read({
      organizationId,
      collections: ["approvals", "jobs"],
    });
    return data.approvals.flatMap((approval) => {
      if (approval.status !== "approved") return [];
      const job = data.jobs.find((candidate) =>
        candidate.id === approval.jobId);
      if (
        !job
        || job.claimedBy
        || ![
          "awaiting-issue-approval",
          "awaiting-publication-approval",
        ].includes(job.state)
        || (
          approval.type !== "issue-publication"
          && !job.pendingVerificationResume
        )
      ) return [];
      return [{
        approvalId: approval.id,
        jobId: job.id,
        incidentId: job.incidentId,
      }];
    });
  }

  async findEmailIntakeByReceipt(
    organizationId: string,
    receiptId: string,
  ): Promise<unknown | undefined> {
    if (this.backend.emailReader)
      return this.backend.emailReader.findIntakeByReceipt(organizationId, receiptId);
    return (await this.read({ organizationId, collections: ["emailIntakes"] }))
      .emailIntakes.find((intake) => intake.receiptId === receiptId);
  }

  async findLatestDesiredState(
    organizationId: string,
  ): Promise<unknown | undefined> {
    if (this.backend.emailReader)
      return this.backend.emailReader.findLatestDesiredState(organizationId);
    return (await this.read({ organizationId, collections: ["repositoryDesiredStates"] }))
      .repositoryDesiredStates
      .sort((left, right) => right.authoredAt.localeCompare(left.authoredAt)
        || right.revisionId.localeCompare(left.revisionId))[0];
  }

  async findEmailCredentialById(
    organizationId: string,
    credentialId: string,
  ): Promise<unknown | undefined> {
    if (this.backend.emailReader)
      return this.backend.emailReader.findCredentialById(organizationId, credentialId);
    return (await this.read({ organizationId, collections: ["emailCredentials"] }))
      .emailCredentials.find((credential) => credential.id === credentialId);
  }

  async findEmailReprocessJobById(
    organizationId: string,
    jobId: string,
  ): Promise<unknown | undefined> {
    if (this.backend.emailReader)
      return this.backend.emailReader.findReprocessJobById(organizationId, jobId);
    return (await this.read({ organizationId, collections: ["emailReprocessJobs"] }))
      .emailReprocessJobs.find((job) => job.id === jobId);
  }

  async findIncidentEmailEvidence(
    organizationId: string,
    incidentId: string,
  ): Promise<unknown | undefined> {
    if (this.backend.emailReader?.findIncidentEvidence)
      return this.backend.emailReader.findIncidentEvidence(organizationId, incidentId);
    const data = await this.read({
      organizationId,
      collections: ["incidents", "emailIntakes", "emailAttachments", "emailDeliveryReceipts"],
    });
    const incident = data.incidents.find((candidate) => candidate.id === incidentId);
    const intake = incident?.email?.intakeId
      ? data.emailIntakes.find((candidate) => candidate.id === incident.email?.intakeId)
      : undefined;
    if (!incident || !intake) return undefined;
    const attachmentIds = new Set(intake.attachmentIds);
    const receipt = data.emailDeliveryReceipts.find((candidate) =>
      candidate.organizationId === organizationId && candidate.id === intake.receiptId);
    return {
      incident,
      intake,
      attachments: data.emailAttachments.filter((attachment) => attachmentIds.has(attachment.id)),
      ...(receipt ? { receipt } : {}),
    };
  }

  async listDueEmailAccountRefs(
    observedAt: string,
  ): Promise<Array<{ organizationId: string; accountId: string }>> {
    if (this.backend.emailReader?.listDueAccountRefs) {
      return this.backend.emailReader.listDueAccountRefs(observedAt);
    }
    const data = await this.read({
      collections: ["repositoryDesiredStates", "emailAccountStates"],
    });
    const latest = new Map<string, typeof data.repositoryDesiredStates[number]>();
    for (const state of data.repositoryDesiredStates) {
      const current = latest.get(state.organizationId);
      if (!current || state.authoredAt > current.authoredAt
        || (state.authoredAt === current.authoredAt
          && state.revisionId > current.revisionId)) {
        latest.set(state.organizationId, state);
      }
    }
    const now = Date.parse(observedAt);
    const refs: Array<{ organizationId: string; accountId: string }> = [];
    for (const value of latest.values()) {
      const desired = RepositoryDesiredStateSchema.safeParse(value);
      if (!desired.success) continue;
      for (const account of desired.data.configuration.emailIngestion?.accounts ?? []) {
        if (!account.enabled) continue;
        const state = data.emailAccountStates.find((candidate) =>
          candidate.organizationId === desired.data.organizationId
          && candidate.accountId === account.id);
        const lastSuccess = state?.health.lastSuccessfulPollAt
          ? Date.parse(state.health.lastSuccessfulPollAt)
          : Number.NEGATIVE_INFINITY;
        const failureDelay = state?.health.consecutiveFailures
          ? Math.min(
              300_000,
              account.pollIntervalSeconds * 1_000
                * 2 ** Math.min(5, state.health.consecutiveFailures),
            )
          : 0;
        const lastChecked = state?.health.lastCheckedAt
          ? Date.parse(state.health.lastCheckedAt)
          : Number.NEGATIVE_INFINITY;
        if (now - lastSuccess < account.pollIntervalSeconds * 1_000
          || now - lastChecked < failureDelay
          || (state?.leaseExpiresAt && Date.parse(state.leaseExpiresAt) > now)) continue;
        refs.push({
          organizationId: desired.data.organizationId,
          accountId: account.id,
        });
      }
    }
    return refs;
  }

  async listPendingEmailReclassificationRefs(): Promise<Array<{
    organizationId: string;
    intakeId: string;
  }>> {
    if (this.backend.emailReader?.listPendingReclassificationRefs) {
      return this.backend.emailReader.listPendingReclassificationRefs();
    }
    const data = await this.read({ collections: ["emailIntakes"] });
    return data.emailIntakes
      .filter((intake) => intake.reclassification?.status === "queued"
        || intake.reclassification?.status === "running")
      .sort((left, right) => left.updatedAt.localeCompare(right.updatedAt))
      .slice(0, 100)
      .map((intake) => ({
        organizationId: intake.organizationId,
        intakeId: intake.id,
      }));
  }

  async mutate<T>(
    operation: (data: BrokerData) => T,
    scope?: StateTransactionScope,
  ): Promise<T> {
    if (
      this.backend instanceof PostgresStateBackend
      && (
        !scope?.organizationId
        || (
          !scope.locks?.length
          && !scope.appendOnlyCollections?.length
          && !scope.replaceCollections?.length
        )
      )
    ) {
      throw new Error(
        "PostgreSQL mutations require an organization and declared write set.",
      );
    }
    const inferredScope = scope
      && scope.collections === undefined
      && (
        scope.locks?.length
        || scope.appendOnlyCollections?.length
        || scope.replaceCollections?.length
      )
      ? {
          ...scope,
          collections: [...new Set(
            [
              ...(scope.locks ?? []).map((lock) => lock.collection),
              ...(scope.appendOnlyCollections ?? []),
              ...(scope.replaceCollections ?? []),
            ],
          )],
        }
      : scope;
    const appendOnly = new Set<StateLockCollection>(inferredScope?.appendOnlyCollections ?? []);
    const replace = new Set(inferredScope?.replaceCollections ?? []);
    if (
      inferredScope?.organizationId
      && inferredScope.collections?.includes("audits")
      && !replace.has("audits")
    ) appendOnly.add("audits");
    const scopedTransaction = inferredScope
      ? {
          ...inferredScope,
          locks: inferredScope.locks?.filter((lock) => !appendOnly.has(lock.collection)),
          ...(appendOnly.size > 0 ? { appendOnlyCollections: [...appendOnly] } : {}),
        }
      : undefined;
    if (this.backend.transaction) {
      return this.backend.transaction((document) => {
        const data = normalizeData(
          document,
          scopedTransaction?.organizationId,
          scopedTransaction?.collections === undefined,
        );
        const result = withRunActivity(data, operation);
        return { document: data, result };
      }, scopedTransaction);
    }
    return this.scheduleFileMutation(scopedTransaction?.organizationId, async () => {
      const data = normalizeData(
        await this.backend.read(scopedTransaction),
        scopedTransaction?.organizationId,
        scopedTransaction?.collections === undefined,
      );
      const result = withRunActivity(data, operation);
      await this.write(data, scopedTransaction);
      return result;
    });
  }

  async mutateAll<T>(
    operation: (data: BrokerData) => T,
  ): Promise<T> {
    if (this.backend instanceof PostgresStateBackend) {
      throw new Error(
        "Whole-database PostgreSQL mutations are disabled; declare a tenant and write set.",
      );
    }
    return this.mutate(operation);
  }

  async mutateArtifactCreation<T>(
    input: { organizationId: string; operationKey?: string; jobId?: string; incidentId?: string },
    operation: (data: BrokerData, artifactCount: number) => T,
  ): Promise<T> {
    if (this.backend.transactionArtifactCreation) {
      return this.backend.transactionArtifactCreation(input, (document, count) => {
        const data = normalizeData(document, input.organizationId, false);
        return { document: data, result: operation(data, count) };
      });
    }
    return this.mutate((data) => operation(data, data.artifacts.filter(
      (artifact) => artifact.organizationId === input.organizationId).length), {
      organizationId: input.organizationId,
      collections: ["artifacts", "artifactDeletionJobs", "jobs", "incidents", "audits"],
      appendOnlyCollections: ["audits"],
      locks: [
        { collection: "artifacts" },
        { collection: "artifactDeletionJobs" },
        { collection: "jobs" },
        { collection: "incidents" },
      ],
    });
  }

  async mutateArtifactDeletion<T>(
    input: ArtifactDeletionWorkset,
    operation: (data: BrokerData) => T,
  ): Promise<T> {
    if (this.backend.transactionArtifactDeletion) {
      return this.backend.transactionArtifactDeletion(input, (document) => {
        const data = normalizeData(document, input.organizationId, false);
        return { document: data, result: operation(data) };
      });
    }
    const includeArtifact = "jobId" in input && input.includeArtifact;
    return this.mutate(operation, {
      organizationId: input.organizationId,
      collections: ["artifactDeletionJobs", ...(includeArtifact ? ["artifacts" as const] : [])],
      locks: [
        { collection: "artifactDeletionJobs", ...("jobId" in input ? { ids: [input.jobId] } : {}) },
        ...(includeArtifact ? [{ collection: "artifacts" as const }] : []),
      ],
    });
  }

  async mutateIncidentWorkset<T>(
    organizationId: string,
    incidentId: string,
    operation: (data: BrokerData) => T,
    options?: IncidentWorksetOptions,
  ): Promise<T> {
    if (this.backend.transactionIncidentWorkset) {
      return this.backend.transactionIncidentWorkset(
        organizationId,
        incidentId,
        (document) => {
          const data = normalizeData(document, organizationId, false);
          return { document: data, result: withRunActivity(data, operation) };
        },
        options,
      );
    }
    return this.mutate(operation, {
      organizationId,
      collections: ["incidents", "jobs", "triageTasks", "approvals", "audits"],
      appendOnlyCollections: ["audits"],
      locks: [
        { collection: "incidents", ids: [incidentId] },
        { collection: "jobs" },
        { collection: "triageTasks" },
        { collection: "approvals" },
      ],
    });
  }

  async mutateIncidentIngestion<T>(
    input: IncidentIngestionWorksetInput,
    operation: (data: BrokerData, pendingTriageCount?: number) => T,
  ): Promise<T> {
    if (this.backend.transactionIncidentIngestion) {
      return this.backend.transactionIncidentIngestion(
        input,
        (document) => {
          const pendingTriageCount = Number(
            (document as Record<string, unknown>)._pendingTriageCount,
          );
          const data = normalizeData(document, input.organizationId, false);
          return {
            document: data,
            result: withRunActivity(data, (current) => operation(
              current,
              Number.isFinite(pendingTriageCount)
                ? pendingTriageCount
                : undefined,
            )),
          };
        },
      );
    }
    return this.mutate((data) => operation(data), {
      organizationId: input.organizationId,
      collections: [
        "incidents",
        "triageTasks",
        "repositoryDesiredStates",
        "audits",
        ...(input.azureDevOps
          ? [
              "azureDevOpsIntakes" as const,
              "azureDevOpsWorkItemLinks" as const,
            ]
          : []),
        ...(input.eventReceiptId ? ["eventReceipts" as const] : []),
        ...(input.odin ? ["odinSources", "odinReceipts", "artifacts"] as const : []),
      ],
      appendOnlyCollections: ["audits"],
      locks: [
        { collection: "incidents" },
        { collection: "triageTasks" },
        ...(input.azureDevOps
          ? [
              {
                collection: "azureDevOpsIntakes" as const,
                ids: [input.azureDevOps.intakeId],
              },
              {
                collection: "azureDevOpsWorkItemLinks" as const,
                ids: [input.azureDevOps.linkId],
              },
            ]
          : []),
        ...(input.odin ? [{ collection: "odinSources" as const, ids: [input.odin.sourceId] }, { collection: "odinReceipts" as const, ids: [input.odin.receiptId] }, { collection: "artifacts" as const }] : []),
        ...(input.eventReceiptId
          ? [{ collection: "eventReceipts" as const, ids: [input.eventReceiptId] }]
          : []),
      ],
    });
  }

  async mutateJobWorkset<T>(
    organizationId: string,
    jobId: string,
    incidentId: string,
    includeT3SessionRecords: boolean,
    operation: (data: BrokerData) => T,
    claimantId?: string,
    includeCommands = false,
  ): Promise<T> {
    if (this.backend.transactionJobWorkset) {
      return this.backend.transactionJobWorkset(
        organizationId,
        jobId,
        incidentId,
        includeT3SessionRecords,
        (document) => {
          const data = normalizeData(document, organizationId, false);
          return { document: data, result: withRunActivity(data, operation) };
        },
        claimantId,
        includeCommands,
      );
    }
    return this.scheduleFileMutation(organizationId, async () => {
      const collections: StateLockCollection[] = [
        "jobs",
        ...(includeCommands ? ["agents" as const, "commands" as const] : []),
        ...(includeT3SessionRecords ? ["t3SessionRecords" as const] : []),
        "incidents",
        "approvals",
        "audits",
      ];
      const data = normalizeData(
        await this.backend.read({ organizationId, collections }),
        organizationId,
        false,
      );
      const approvalIds = data.approvals
        .filter((approval) => approval.jobId === jobId)
        .map((approval) => approval.id);
      const worksetJob = data.jobs.find((job) => job.id === jobId);
      const incidentIds = [...new Set([
        incidentId,
        ...(worksetJob?.combinedIncidentIds ?? []),
      ])];
      const scope: StateTransactionScope = {
        organizationId,
        collections,
        appendOnlyCollections: ["audits"],
        locks: [
          { collection: "jobs", ids: [jobId] },
          ...(includeCommands ? [{ collection: "commands" as const }] : []),
          ...(includeT3SessionRecords
            ? [{ collection: "t3SessionRecords" as const }]
            : []),
          { collection: "incidents", ids: incidentIds },
          ...(approvalIds.length
            ? [{ collection: "approvals" as const, ids: approvalIds }]
            : []),
        ],
      };
      const result = withRunActivity(data, operation);
      await this.write(data, scope);
      return result;
    });
  }

  private scheduleFileMutation<T>(
    organizationId: string | undefined,
    operation: () => Promise<T>,
  ): Promise<T> {
    const prior = organizationId
      ? Promise.all([
          this.globalMutationChain,
          this.tenantMutationChains.get(organizationId) ?? Promise.resolve(),
        ])
      : Promise.all([
          this.globalMutationChain,
          ...this.tenantMutationChains.values(),
        ]);
    const pending = prior.then(operation);
    const settled = pending.catch(() => undefined);
    if (organizationId) {
      this.tenantMutationChains.set(organizationId, settled);
    } else {
      this.globalMutationChain = settled;
    }
    return pending;
  }

  onCommandAvailable(
    listener: (signal: CommandAvailableSignal) => void,
  ): () => void {
    this.commandAvailableListeners.add(listener);
    return () => this.commandAvailableListeners.delete(listener);
  }

  notifyCommandAvailable(signal: CommandAvailableSignal): void {
    for (const listener of this.commandAvailableListeners) listener(signal);
  }

  onDeveloperWorkAvailable(
    listener: (organizationId: string) => void,
  ): () => void {
    this.developerWorkAvailableListeners.add(listener);
    return () => this.developerWorkAvailableListeners.delete(listener);
  }

  notifyDeveloperWorkAvailable(organizationId: string): void {
    for (const listener of this.developerWorkAvailableListeners) {
      listener(organizationId);
    }
  }

  private async write(data: BrokerData, scope?: StateTransactionScope): Promise<void> {
    await this.backend.write(data, scope);
  }
}

function agentRecord(
  found: Record<string, unknown> | AgentRecord | undefined,
): AgentRecord | undefined {
  if (!found || typeof found.publicKeyJwk !== "object") return undefined;
  const parsed = AgentInventorySchema.safeParse(found);
  return parsed.success
    ? { ...found, ...parsed.data } as AgentRecord
    : undefined;
}
