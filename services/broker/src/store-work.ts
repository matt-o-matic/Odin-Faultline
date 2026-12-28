import { randomUUID } from "node:crypto";
import { reconcilePublicationOutcome, reconcileRecordedPublication } from "./publication-outcome.js";
import { startAutomaticPrBabysitting } from "./store-pr-babysitting.js";
import {
  ArtifactRecordSchema,
  DEFAULT_ORGANIZATION_ID,
  InvestigationJobSchema,
  fingerprintError,
  incidentRepositorySlug,
  sanitizeObservedError,
  type ArtifactCategory,
  type ArtifactRecord,
  type AgentInventory,
  type ErrorEventDelivery,
  type Incident,
  type IncidentDetail,
  type InvestigationLeaseClaim,
  type InvestigationLeaseRenewalResponse,
  type InvestigationJob,
  type JobUpdate,
  type ObservedError,
  type RunDetail,
  type ProviderObjectReference,
  type TriageTask,
  type EventSignatureSuppression,
} from "@faultline/contracts";
import { StoreContext } from "./store-context.js";
import { projectIncidentStationReadiness } from "./incident-station-readiness.js";
import { normalizeIncident } from "./incident-state-normalization.js";
import {
  appendAudit,
  recordErrorInDocument,
  compareJobs,
  stateForJob,
  statusForJob,
  isTerminalJob,
  humanizeJobState,
  recordJobTimelineEvent,
  desiredStateFor,
  type BrokerData,
} from "./store-data.js";
import {
  invalidateJobApprovals,
  isAwaitingApprovalState,
} from "./approval-lifecycle.js";
import { requeuePendingFollowUp } from "./store-conversation-recovery.js";
import { applyConversationJobUpdate } from "./store-conversation-update.js";
import { mergeRunFollowUps } from "@faultline/contracts";
import {
  activeRunApproval,
  runPresentation,
} from "./store-run-projection.js";
import { canTransitionClaimedJob } from "./investigation-transitions.js";
import { JOB_LEASE_MILLISECONDS, JOB_LEASE_SECONDS } from "./job-state.js";
import {
  artifactDeletionPending,
  chargeJobExecution,
  incidentForInvestigation,
} from "./store-work-helpers.js";
import { assertTenantQuota } from "./tenant-limits.js";
import { queueApprovedWorkspaceCleanup } from "./workspace-cleanup.js";
import { recoverExpiredJobLeasesInData } from "./store-lease-recovery.js";
import { developerSupportsEngineOverride } from "./investigation-launch-options.js";
import { syncCombinedIncidents } from "./store-combined-incidents.js";
import { projectIncidentDetail } from "./store-incident-detail.js";
import type {
  ArtifactPage,
  ArtifactPageRequest,
} from "./state-backend-artifacts.js";
import { ArtifactMetadataError } from "./state-backend-artifacts.js";

const retainedStationGraceMilliseconds = 10 * 60_000;

export class WorkStore {
  constructor(private readonly context: StoreContext) {}

  async listRunActivity(input: import("./run-activity-history.js").RunActivityRequest) {
    if (!this.context.backend.listRunActivity) throw new Error("Transcript history is unavailable.");
    return this.context.backend.listRunActivity(input);
  }

  async recordedProviderAuditReferences(
    agent: AgentInventory,
    jobId: string,
    references: ProviderObjectReference[],
  ): Promise<ProviderObjectReference[] | undefined> {
    const data = await this.context.read({
      organizationId: agent.organizationId,
      collections: ["jobs", "incidents"],
    });
    const job = data.jobs.find((candidate) => candidate.id === jobId
      && candidate.organizationId === agent.organizationId
      && candidate.claimedBy === agent.id
      && Boolean(candidate.leaseExpiresAt && candidate.leaseExpiresAt > new Date().toISOString()));
    if (!job) return undefined;
    const repository = (candidate: InvestigationJob) => candidate.repositorySlug
      ?? data.incidents.find((incident) => incident.id === candidate.incidentId
        && incident.organizationId === agent.organizationId)?.error.repository?.slug;
    const slug = repository(job);
    if (!slug) return [];
    const recorded = data.jobs.filter((candidate) => candidate.id !== job.id
      && candidate.organizationId === agent.organizationId && repository(candidate) === slug)
      .flatMap((candidate) => candidate.providerReferences);
    return references.filter((reference) => reference.organizationId === agent.organizationId
      && recorded.some((known) => known.organizationId === reference.organizationId
        && known.adapterId === reference.adapterId && known.kind === reference.kind
        && known.externalId === reference.externalId && known.url === reference.url));
  }

  async getIncident(id: string, organizationId?: string): Promise<Incident | undefined> {
    // Callers broadcast or check one incident on hot agent paths; never hydrate the tenant's whole incident collection for it.
    if (organizationId && this.context.backend.findIncidentById) {
      const found = await this.context.backend.findIncidentById(organizationId, id);
      return found ? normalizeIncident(found, organizationId) : undefined;
    }
    return (await this.context.read({
      ...(organizationId ? { organizationId } : {}),
      collections: ["incidents"],
    })).incidents.find((incident) => incident.id === id && (!organizationId || incident.organizationId === organizationId));
  }

  async getIncidentDetail(
    id: string,
    organizationId: string,
  ): Promise<IncidentDetail | undefined> {
    return projectIncidentDetail(this.context, id, organizationId);
  }

  async getRunDetail(
    jobId: string,
    organizationId: string,
  ): Promise<RunDetail | undefined> {
    const data = await this.context.readConsoleDetail({ organizationId, jobId });
    const job = data.jobs.find((candidate) =>
      candidate.id === jobId
      && candidate.organizationId === organizationId);
    if (!job) return undefined;
    const incident = data.incidents.find((candidate) =>
      candidate.id === job.incidentId
      && candidate.organizationId === organizationId);
    if (!incident) return undefined;
    const stationReadiness = projectIncidentStationReadiness({
      agents: data.agents,
      desiredState: desiredStateFor(data, organizationId),
      desiredStateRevisions: data.repositoryDesiredStates,
      observedStates: data.observedStates,
      repositorySlug: job.repositorySlug ?? incidentRepositorySlug(incident),
    });
    const assignedAgent = job.claimedBy
      ? data.agents.find((candidate) =>
          candidate.id === job.claimedBy
          && candidate.organizationId === organizationId)
      : undefined;
    const assignedObserved = assignedAgent
      ? data.observedStates.find((candidate) =>
          candidate.agentId === assignedAgent.id
          && candidate.organizationId === organizationId)
      : undefined;
    const assignedReadiness = assignedAgent
      ? stationReadiness.find((candidate) =>
          candidate.stationId === assignedAgent.id)
      : undefined;
    const queued = job.state === "queued"
      ? data.jobs
          .filter((candidate) =>
            candidate.organizationId === organizationId
            && candidate.state === "queued")
          .sort(compareJobs)
      : [];
    const queueIndex = queued.findIndex((candidate) => candidate.id === job.id);
    const approval = activeRunApproval(
      data.approvals,
      job.id,
      organizationId,
    );
    return {
      job,
      incident,
      ...(approval ? { approval } : {}),
      ...(queueIndex >= 0
        ? { queue: { position: queueIndex + 1, total: queued.length } }
        : {}),
      ...(assignedAgent
        ? {
            assignedStation: {
              stationId: assignedAgent.id,
              label: assignedAgent.displayName,
              lifecycleState: assignedAgent.lifecycleState,
              healthState: assignedAgent.healthState,
              readinessState: assignedAgent.readinessState,
              connectionState: assignedObserved?.connection?.state,
              observedAt: assignedObserved?.observedAt,
              activeInvestigations: assignedObserved?.capacity?.active,
              maximumConcurrent: assignedReadiness?.maximumConcurrent,
            },
          }
        : {}),
      stationReadiness,
      ...(job.recurrenceContext ? { recurrence: job.recurrenceContext } : {}),
      ...runPresentation(job, data.agents, approval),
    };
  }

  async recordError(error: ObservedError): Promise<{
    incident: Incident;
    created: boolean;
    triageTask?: TriageTask;
    suppressedBy?: EventSignatureSuppression;
  }> {
    const sanitized = sanitizeObservedError(error);
    const result = await this.context.mutateIncidentIngestion({
      organizationId: error.organizationId,
      fingerprint: fingerprintError(sanitized),
      repositorySlug: sanitized.repository?.slug,
      service: sanitized.service,
      environment: sanitized.environment,
    }, (data, pendingTriageCount) => recordErrorInDocument(
      data,
      sanitized,
      this.context.recurrenceWindowMinutes,
      {
        correlationId: `cor_${randomUUID()}`,
        traceId: `trace_${randomUUID()}`,
      },
      this.context.tenantLimits.pendingTriage,
      pendingTriageCount,
    ));
    if (result.triageTask) {
      this.context.notifyDeveloperWorkAvailable(error.organizationId);
    }
    return result;
  }

  async recordErrorBatch(organizationId: string, deliveries: ErrorEventDelivery[]): Promise<{
    acknowledged: string[];
    results: Array<{
      incident: Incident;
      created: boolean;
      suppressedBy?: EventSignatureSuppression;
    }>;
  }> {
    const result: {
      acknowledged: string[];
      results: Array<{
        incident: Incident;
        created: boolean;
        suppressedBy?: EventSignatureSuppression;
      }>;
    } = { acknowledged: [], results: [] };
    for (const delivery of deliveries) {
      if (delivery.error.organizationId !== organizationId) {
        throw new Error("Cross-tenant event delivery rejected.");
      }
      const sanitized = sanitizeObservedError(delivery.error);
      const recorded = await this.context.mutateIncidentIngestion({
        organizationId,
        fingerprint: fingerprintError(sanitized),
        repositorySlug: sanitized.repository?.slug,
        service: sanitized.service,
        environment: sanitized.environment,
        eventReceiptId: delivery.deliveryId,
      }, (data, pendingTriageCount) => {
        if (data.eventReceipts.some((receipt) =>
          receipt.organizationId === organizationId
          && receipt.deliveryId === delivery.deliveryId)) return undefined;
        const item = recordErrorInDocument(
          data,
          sanitized,
          this.context.recurrenceWindowMinutes,
          {
            correlationId: delivery.correlationId
              ?? `cor_${delivery.deliveryId}`,
            traceId: delivery.traceId ?? `trace_${randomUUID()}`,
          },
          this.context.tenantLimits.pendingTriage,
          pendingTriageCount,
        );
        data.eventReceipts.push({
          organizationId,
          deliveryId: delivery.deliveryId,
          receivedAt: new Date().toISOString(),
        });
        return item;
      });
      result.acknowledged.push(delivery.deliveryId);
      if (recorded) {
        result.results.push({
          incident: recorded.incident,
          created: recorded.created,
          ...(recorded.suppressedBy
            ? { suppressedBy: recorded.suppressedBy }
            : {}),
        });
      }
    }
    if (result.results.some((item) => item.incident.state === "open" && !item.suppressedBy)) {
      this.context.notifyDeveloperWorkAvailable(organizationId);
    }
    return result;
  }

  async claimNextJob(
    workerId: string,
    eligibleRepositories?: Set<string>,
    organizationId = DEFAULT_ORGANIZATION_ID,
    leaseSeconds = JOB_LEASE_SECONDS,
    maximumConcurrent = Number.MAX_SAFE_INTEGER,
    constraints?: { jobId?: string; incidentId?: string; repositorySlug?: string },
  ): Promise<(InvestigationJob & {
    incident: Incident;
    combinedIncidents?: Incident[];
    semanticClustering?: boolean;
  }) | undefined> {
    const claim = (data: BrokerData) => {
      const now = new Date().toISOString();
      recoverExpiredJobLeasesInData(data, organizationId, now);
      releaseUnavailableStationPins(data, workerId, organizationId, now);
      // With semantic clustering on, a station without the duplicate
      // capability runs older gate code that would park new legacy
      // possible-duplicate holds — it must not claim investigations in
      // this tenant, whatever order it enrolled or activated in.
      const claimant = data.agents.find((agent) =>
        agent.id === workerId
        && (!organizationId || agent.organizationId === organizationId));
      const claimantDesiredState = claimant
        ? desiredStateFor(data, claimant.organizationId)
        : undefined;
      const claimantStation = claimantDesiredState?.configuration.stations.find(
        (candidate) => candidate.stationId === claimant?.id,
      );
      const claimantObserved = claimant
        ? data.observedStates.find((candidate) =>
            candidate.agentId === claimant.id
            && candidate.organizationId === claimant.organizationId)
        : undefined;
      if (
        claimant
        && claimantDesiredState?.configuration.triage.semanticClustering
        && !claimant.capabilities.some((capability) =>
          capability.id === "engine.classification.duplicate")
      ) {
        return undefined;
      }
      const activeForWorker = data.jobs.filter((item) =>
        item.claimedBy === workerId
        && (!organizationId || item.organizationId === organizationId)
        && item.state !== "queued"
        && !isTerminalJob(item.state)
        && Boolean(item.leaseExpiresAt && item.leaseExpiresAt > now)).length;
      if (activeForWorker >= Math.max(1, Math.floor(maximumConcurrent))) return undefined;
      const job = data.jobs.filter((item) => {
        if (item.state !== "queued" || (organizationId && item.organizationId !== organizationId)) return false;
        const pinnedStationId = item.pendingEngineFollowUp?.stationId
          ?? item.pendingVerificationResume?.stationId
          ?? item.pendingOperatorSubmission?.stationId;
        if (pinnedStationId && pinnedStationId !== workerId) return false;
        if (constraints?.jobId && item.id !== constraints.jobId) return false;
        if (constraints?.incidentId && item.incidentId !== constraints.incidentId) return false;
        const incident = data.incidents.find((candidate) => candidate.id === item.incidentId);
        if (!incident || !["open", "active"].includes(incident.state)) return false;
        if (item.engineRouteOverride) {
          // Stations without the route-override capability run older
          // worker code that would claim the job and silently fall back
          // to automatic routing — they must not claim fresh override
          // jobs. A station pinned by its retained session resumes on
          // the recorded route lineage, so the pin bypasses the gate.
          if (
            pinnedStationId !== workerId
            && !claimant?.capabilities.some((capability) =>
              capability.id === "developer.investigation.route-override")
          ) return false;
          if (
            !claimantStation
            || !developerSupportsEngineOverride(
              claimantStation,
              claimantObserved,
              item.engineRouteOverride,
            )
          ) return false;
        }
        const slug = item.repositorySlug ?? incidentRepositorySlug(incident);
        if (constraints?.repositorySlug && constraints.repositorySlug !== slug) return false;
        if (!eligibleRepositories) return true;
        return Boolean(
          slug
          && eligibleRepositories.has(slug)
        );
      }).sort((left, right) => compareJobs(left, right))[0];
      if (!job) return undefined;
      const incident = data.incidents.find((item) => item.id === job.incidentId);
      if (!incident) return undefined;

      job.state = "claimed";
      job.claimedBy = workerId;
      job.leasedAt = now;
      job.leaseExpiresAt = new Date(Date.now() + leaseSeconds * 1_000).toISOString();
      job.attempts += 1;
      job.executionAccountingAt = now;
      job.updatedAt = now;
      incident.state = "active";
      incident.status = "investigating";
      incident.timeline.unshift({
        id: randomUUID(),
        at: now,
        kind: "job",
        label: "Developer worker claimed incident",
        detail: workerId,
      });
      syncCombinedIncidents(data, job, now, {
        label: "Developer worker claimed combined incident",
        detail: `${workerId} · ${job.id}`,
      });
      const combinedIncidents = (job.combinedIncidentIds ?? []).flatMap((id) => {
        const combined = data.incidents.find((candidate) => candidate.id === id
          && candidate.organizationId === job.organizationId
          && candidate.combinedInvestigation?.jobId === job.id);
        return combined ? [combined] : [];
      });
      // The claim carries the tenant's clustering switch so the station
      // duplicate gate stops producing legacy possible-duplicate holds
      // once semantic classification governs duplicates.
      return {
        ...job,
        incident: incidentForInvestigation(incident, job),
        ...(combinedIncidents.length ? { combinedIncidents } : {}),
        semanticClustering: desiredStateFor(data, job.organizationId)
          .configuration.triage.semanticClustering,
      };
    };
    if (!constraints?.jobId) {
      const dispatchData = await this.context.readDeveloperDispatchData(
        organizationId,
      );
      const selected = claim(structuredClone(dispatchData));
      if (!selected) return undefined;
      return this.claimNextJob(
        workerId,
        eligibleRepositories,
        organizationId,
        leaseSeconds,
        maximumConcurrent,
        { ...constraints, jobId: selected.id },
      );
    }
    if (constraints.jobId) {
      const [selected, dispatchData] = await Promise.all([
        this.getJob(constraints.jobId, organizationId),
        this.context.readDeveloperDispatchData(organizationId),
      ]);
      if (!selected) return undefined;
      return this.context.mutateJobWorkset(
        organizationId,
        selected.id,
        selected.incidentId,
        false,
        (data) => claim({
          ...data,
          agents: dispatchData.agents,
          observedStates: dispatchData.observedStates,
          repositoryDesiredStates: dispatchData.repositoryDesiredStates,
        }),
        workerId,
      );
    }
    return undefined;
  }

  async renewJobLeases(
    agent: AgentInventory,
    claims: InvestigationLeaseClaim[],
    leaseSeconds = JOB_LEASE_SECONDS,
  ): Promise<InvestigationLeaseRenewalResponse> {
    const now = new Date().toISOString();
    const leaseExpiresAt = new Date(Date.now() + leaseSeconds * 1_000).toISOString();
    if (this.context.backend.renewInvestigationLeases) {
      const result = await this.context.backend.renewInvestigationLeases({
        organizationId: agent.organizationId,
        agentId: agent.id,
        claims,
        observedAt: now,
        leaseExpiresAt,
      });
      const renewedClaims = new Set(result.renewed.map(
        (claim) => `${claim.jobId}:${claim.claimAttempt}`,
      ));
      return {
        renewed: claims
          .filter((claim) => renewedClaims.has(`${claim.jobId}:${claim.claimAttempt}`))
          .map((claim) => ({ ...claim, leaseExpiresAt })),
        rejected: claims.filter(
          (claim) => !renewedClaims.has(`${claim.jobId}:${claim.claimAttempt}`),
        ),
      };
    }
    return this.context.mutate((data) => {
      const renewed: InvestigationLeaseRenewalResponse["renewed"] = [];
      const rejected: InvestigationLeaseRenewalResponse["rejected"] = [];
      for (const claim of claims) {
        const job = data.jobs.find((candidate) =>
          candidate.id === claim.jobId
          && candidate.organizationId === agent.organizationId
          && candidate.claimedBy === agent.id
          && candidate.attempts === claim.claimAttempt
          && !isTerminalJob(candidate.state)
          && Boolean(candidate.leaseExpiresAt && candidate.leaseExpiresAt > now));
        const incident = job
          ? data.incidents.find((candidate) =>
              candidate.id === job.incidentId
              && candidate.organizationId === agent.organizationId)
          : undefined;
        if (!job || (incident?.state !== "active" && !job.cancellationRequestedAt)) {
          rejected.push(claim);
          continue;
        }
        job.leaseExpiresAt = leaseExpiresAt;
        chargeJobExecution(job, now);
        renewed.push({ ...claim, leaseExpiresAt });
      }
      return { renewed, rejected };
    }, {
      organizationId: agent.organizationId,
      collections: ["jobs", "incidents"],
      locks: [
        { collection: "jobs", ids: claims.map((claim) => claim.jobId) },
      ],
    });
  }

  async acceptJobCancellation(
    agent: AgentInventory,
    claim: InvestigationLeaseClaim,
  ): Promise<InvestigationJob | undefined> {
    return this.context.mutate((data) => {
      const job = data.jobs.find((candidate) =>
        candidate.id === claim.jobId
        && candidate.organizationId === agent.organizationId
        && candidate.claimedBy === agent.id
        && candidate.attempts === claim.claimAttempt
        && !isTerminalJob(candidate.state));
      if (!job?.cancellationRequestedAt) return undefined;
      job.cancellationAcceptedAt ??= new Date().toISOString();
      job.updatedAt = job.cancellationAcceptedAt;
      appendAudit(data, {
        organizationId: agent.organizationId,
        actor: agent.id,
        action: "investigation.cancel.accept",
        targetType: "job",
        targetId: job.id,
        outcome: "succeeded",
      });
      return job;
    }, {
      organizationId: agent.organizationId,
      locks: [
        { collection: "jobs" },
        { collection: "audits" },
      ],
    });
  }

  async getJob(
    jobId: string,
    organizationId?: string,
  ): Promise<InvestigationJob | undefined> {
    if (organizationId && this.context.backend.findJobById) {
      const found = await this.context.backend.findJobById(organizationId, jobId);
      return found ? InvestigationJobSchema.parse(found) : undefined;
    }
    return (await this.context.read({
      organizationId,
      collections: ["jobs"],
    })).jobs.find((candidate) =>
      candidate.id === jobId
      && (!organizationId || candidate.organizationId === organizationId));
  }

  async createArtifact(input: {
    organizationId: string;
    actor: string;
    category: ArtifactCategory;
    operationKey?: string;
    objectKey: string;
    contentType: string;
    byteLength: number;
    sha256: string;
    incidentId?: string;
    jobId?: string;
    expiresAt: string;
    filename?: string;
    uploadedBy?: string;
  }): Promise<ArtifactRecord> {
    return this.context.mutateArtifactCreation(input, (data, artifactCount) => {
      const existing = input.operationKey
        ? data.artifacts.find((artifact) => artifact.organizationId === input.organizationId && artifact.operationKey === input.operationKey)
        : undefined;
      if (existing) {
        if (artifactDeletionPending(data, existing.id)) {
          throw new ArtifactMetadataError("Artifact idempotency key refers to content whose retention deletion has started.", 409);
        }
        if (existing.sha256 !== input.sha256 || existing.category !== input.category || existing.jobId !== input.jobId || existing.incidentId !== input.incidentId) {
          throw new ArtifactMetadataError("Artifact idempotency key was reused for different content.", 409);
        }
        return existing;
      }
      if (input.jobId && !data.jobs.some((job) => job.id === input.jobId && job.organizationId === input.organizationId)) {
        throw new ArtifactMetadataError("Artifact job does not belong to this organization.", 400);
      }
      if (input.incidentId && !data.incidents.some((incident) => incident.id === input.incidentId && incident.organizationId === input.organizationId)) {
        throw new ArtifactMetadataError("Artifact incident does not belong to this organization.", 400);
      }
      assertTenantQuota(
        "artifacts",
        artifactCount,
        1,
        this.context.tenantLimits.artifacts,
      );
      const artifact = ArtifactRecordSchema.parse({
        id: `art_${randomUUID()}`,
        organizationId: input.organizationId,
        category: input.category,
        operationKey: input.operationKey,
        incidentId: input.incidentId,
        jobId: input.jobId,
        objectKey: input.objectKey,
        contentType: input.contentType,
        byteLength: input.byteLength,
        sha256: input.sha256,
        createdAt: new Date().toISOString(),
        expiresAt: input.expiresAt,
        ...(input.filename ? { filename: input.filename } : {}),
        ...(input.uploadedBy ? { uploadedBy: input.uploadedBy } : {}),
      });
      data.artifacts.push(artifact);
      appendAudit(data, { organizationId: input.organizationId, actor: input.actor, action: "artifact.create", targetType: "artifact", targetId: artifact.id, outcome: "succeeded" });
      return artifact;
    });
  }

  async listArtifacts(organizationId: string, jobId?: string): Promise<ArtifactRecord[]> {
    const data = await this.context.read({
      organizationId,
      collections: ["artifacts", "artifactDeletionJobs"],
    });
    return data.artifacts.filter((artifact) =>
      artifact.organizationId === organizationId
      && (!jobId || artifact.jobId === jobId)
      && !artifactDeletionPending(data, artifact.id));
  }

  async listArtifactPage(input: ArtifactPageRequest): Promise<ArtifactPage> {
    return this.context.listArtifactsPage(input);
  }

  async getArtifact(organizationId: string, artifactId: string): Promise<ArtifactRecord | undefined> {
    if (this.context.backend.findArtifactById) {
      const parsed = ArtifactRecordSchema.safeParse(
        await this.context.backend.findArtifactById(organizationId, artifactId),
      );
      return parsed.success ? parsed.data : undefined;
    }
    const data = await this.context.read({
      organizationId,
      collections: ["artifacts", "artifactDeletionJobs"],
    });
    return data.artifacts.find((artifact) =>
      artifact.organizationId === organizationId
      && artifact.id === artifactId
      && !artifactDeletionPending(data, artifact.id));
  }

  async getArtifactByOperationKey(organizationId: string, operationKey: string): Promise<ArtifactRecord | undefined> {
    if (this.context.backend.findArtifactByOperationKey) {
      const parsed = ArtifactRecordSchema.safeParse(
        await this.context.backend.findArtifactByOperationKey(organizationId, operationKey),
      );
      return parsed.success ? parsed.data : undefined;
    }
    const data = await this.context.read({
      organizationId,
      collections: ["artifacts", "artifactDeletionJobs"],
    });
    return data.artifacts.find((artifact) =>
      artifact.organizationId === organizationId
      && artifact.operationKey === operationKey
      && !artifactDeletionPending(data, artifact.id));
  }

  async updateJob(
    jobId: string,
    update: JobUpdate,
    claim?: { organizationId: string; workerId: string; claimAttempt: number },
  ): Promise<InvestigationJob | undefined> {
    const existingJob = await this.getJob(jobId, claim?.organizationId);
    if (!existingJob) return undefined;
    const job = await this.context.mutateJobWorkset(
      existingJob.organizationId,
      jobId,
      existingJob.incidentId,
      Boolean(update.t3Sessions),
      (data) => {
      const job = data.jobs.find((item) =>
        item.id === jobId
        && (!claim || (item.organizationId === claim.organizationId
          && item.claimedBy === claim.workerId
          && item.attempts === claim.claimAttempt
          && Boolean(item.leaseExpiresAt && item.leaseExpiresAt > new Date().toISOString()))));
      if (!job) return undefined;
      const retainedEngineFollowUpResume = Boolean(
        claim
        && job.state === "claimed"
        && update.state === "running-engine"
        && job.pendingEngineFollowUp?.stationId === claim.workerId
        && job.engineSessionId
        && job.engineSessionResumable === true
        && job.engineWorkspace?.status === "retained"
        && job.engineWorkspace.stationId === claim.workerId,
      );
      if (
        claim
        && !retainedEngineFollowUpResume
        && !canTransitionClaimedJob(job.state, update.state)
      ) {
        throw new Error(`Invalid investigation transition ${job.state} -> ${update.state}.`);
      }
      if (claim && job.cancellationAcceptedAt && update.state !== "cancelled") {
        throw new Error("An accepted investigation cancellation may only complete as cancelled.");
      }
      if (
        update.state === "awaiting-operator-submission"
        && job.control !== "operator"
      ) {
        throw new Error(
          "Only an operator-controlled run can hold for operator submission.",
        );
      }
      const foreignReference = [
        ...(update.providerReferences ?? []),
        ...(update.duplicateCandidates ?? []),
      ].find((reference) => reference.organizationId !== job.organizationId);
      if (foreignReference) {
        throw new Error(
          "Investigation provider references must belong to the job's organization.",
        );
      }
      if (update.engineRoutes?.some((event) => event.runId !== job.id)) {
        throw new Error(
          "Investigation engine-route events must belong to the updated job.",
        );
      }
      const incident = data.incidents.find((item) => item.id === job.incidentId);
      if (
        incident?.state === "closed"
        && (claim || update.state !== job.state)
      ) return undefined;
      const now = new Date().toISOString();
      const priorState = job.state;
      chargeJobExecution(job, now);

      // Entering the parked state requires a fresh context: retained
      // context from an earlier park may describe a different match.
      if (
        update.state === "awaiting-recurrence-decision"
        && !update.recurrenceContext
        && job.state !== "awaiting-recurrence-decision"
      ) {
        throw new Error(
          "A recurrence decision cannot park without its matched tracker context.",
        );
      }
      job.state = update.state;
      job.updatedAt = now;
      job.message = update.message;
      applyConversationJobUpdate(job, update, data);
      job.manifest = update.manifest ?? job.manifest;
      job.patchDigest = update.patchDigest ?? job.patchDigest;
      job.providerOperationKey =
        update.providerOperationKey ?? job.providerOperationKey;
      job.providerRequestDigest =
        update.providerRequestDigest ?? job.providerRequestDigest;
      job.verification = update.verification ?? job.verification;
      if (update.verification?.passed && job.t3Sync?.verificationStale) {
        job.t3Sync = {
          ...job.t3Sync,
          verificationStale: false,
          updatedAt: now,
        };
      }
      job.providerAudits = update.providerAudits ?? job.providerAudits;
      job.publicationCommit = update.publicationCommit
        ?? job.publicationCommit;
      if (job.prBabysitting?.phase === "clean"
        && (update.state === "running-engine" || update.state === "running-codex"
          || (update.publicationCommit && update.publicationCommit !== job.prBabysitting.headSha))) {
        job.prBabysitting.phase = "off";
        job.prBabysitting.message = "Work changed after the last clear review. Check reviews again.";
        job.prBabysitting.updatedAt = now;
      }
      job.publicationPolicyHash = update.publicationPolicyHash
        ?? job.publicationPolicyHash;
      job.investigationComment =
        update.investigationComment ?? job.investigationComment;
      job.recurrenceComment =
        update.recurrenceComment ?? job.recurrenceComment;
      job.sessionCleanup = update.sessionCleanup ?? job.sessionCleanup;
      job.duplicateCandidates = update.duplicateCandidates ?? job.duplicateCandidates;
      job.recurrenceContext = update.recurrenceContext ?? job.recurrenceContext;
      if (update.providerReferences) {
        const references = new Map((job.providerReferences ?? []).map((reference) => [`${reference.adapterId}:${reference.kind}:${reference.externalId}`, reference]));
        for (const reference of update.providerReferences) references.set(`${reference.adapterId}:${reference.kind}:${reference.externalId}`, reference);
        job.providerReferences = [...references.values()];
        if (job.followUps) job.followUps = mergeRunFollowUps(job);
      }
      reconcileRecordedPublication(job, now);
      if (priorState !== "complete"
        && job.state === "complete"
        && !job.sessionCleanup
        && Boolean(job.engineSessionId)
        && job.providerReferences.some((reference) =>
          reference.kind === "issue" || reference.kind === "work-item")
        && job.providerReferences.some((reference) =>
          reference.kind === "pull-request"
          || reference.kind === "merge-request")) {
        job.sessionCleanup = {
          eligibleAt: now,
          status: "pending",
          attempts: 0,
          nextCheckAt: new Date(Date.now() + 60_000).toISOString(),
          archivedSessionIds: [],
        };
      }
      const requeued = requeuePendingFollowUp(
        job,
        incident,
        update.state,
      );
      if (isTerminalJob(job.state) && !requeued) {
        job.pendingVerificationResume = undefined;
        job.leaseExpiresAt = undefined;
        job.executionAccountingAt = undefined;
        // Only recoverable station failure preserves an approved
        // byte-identical operation for the retry path; every other
        // terminal outcome retires all active approvals.
        invalidateJobApprovals(
          data, job.organizationId, job.id,
          claim?.workerId ?? job.claimedBy ?? "system", now,
          `Investigation became ${job.state}, invalidating this pending approval.`,
          job.state === "failed" ? "stale" : "all",
        );
      } else if (job.claimedBy) job.leaseExpiresAt = new Date(Date.now() + JOB_LEASE_MILLISECONDS).toISOString();
      // Approval invalidation is a transition-layer invariant: leaving the
      // bound awaiting state, or drifting the evidence a subject was
      // computed from, cancels pending and approved-but-unconsumed
      // approvals alike. Consumed approvals are history and stay.
      if (
        priorState !== job.state
        && isAwaitingApprovalState(priorState)
        && !isTerminalJob(update.state)
      ) {
        invalidateJobApprovals(
          data, job.organizationId, job.id,
          claim?.workerId ?? job.claimedBy ?? "system", now,
          `Investigation left ${priorState}, invalidating its approvals.`,
          "all",
        );
      }
      invalidateJobApprovals(
        data, job.organizationId, job.id,
        claim?.workerId ?? job.claimedBy ?? "system", now,
        "The publication inputs changed, invalidating this approval.",
        "drift",
      );
      if (update.state === "cancelled" && !requeued) {
        job.cancellationAcceptedAt ??= now;
        job.cancellationCompletedAt = now;
        // Cancellation dominates queued conversation work: nothing may
        // resurrect this run afterwards.
        job.pendingEngineFollowUp = undefined;
        job.pendingVerificationResume = undefined;
        job.pendingOperatorSubmission = undefined;
      }
      // Hold states park the run unclaimed: the station has finished its
      // turn, and lease recovery must not bounce a parked decision back
      // into the queue. Queued conversation work that raced the boundary
      // — an operator submission or a follow-up — goes straight back to
      // the queue pinned to its station instead of parking where no
      // claim can reach it.
      if (
        job.state === "awaiting-operator-submission"
        || job.state === "awaiting-recurrence-decision"
      ) {
        if (
          job.state === "awaiting-operator-submission"
          && (job.pendingOperatorSubmission || job.pendingEngineFollowUp)
        ) {
          job.state = "queued";
          job.message = job.pendingOperatorSubmission
            ? "Submission of the current work is ready for the owning station."
            : "Codex follow-up is ready for the owning station.";
          if (incident) {
            incident.state = "open";
            incident.status = "queued";
          }
        }
        job.claimedBy = undefined;
        job.leasedAt = undefined;
        job.leaseExpiresAt = undefined;
        job.executionAccountingAt = undefined;
      }

      if (incident) {
        if (incident.state !== "closed") {
          incident.state = stateForJob(job.state);
          incident.status = statusForJob(job.state, incident.status);
        }
        incident.githubIssueUrl = update.githubIssueUrl ?? incident.githubIssueUrl;
        incident.pullRequestUrl = update.pullRequestUrl ?? incident.pullRequestUrl;
        recordJobTimelineEvent(incident.timeline, {
          at: now,
          kind: update.pullRequestUrl ? "pull-request" : update.githubIssueUrl ? "issue" : "status",
          label: humanizeJobState(job.state),
          detail: job.message,
        });
        reconcilePublicationOutcome(incident, job, now);
      }
        startAutomaticPrBabysitting(data, job, now);
        syncCombinedIncidents(data, job, now, {
          label: humanizeJobState(job.state),
          detail: job.message,
        });
        queueApprovedWorkspaceCleanup(data, job, this.context.tenantLimits);
        return job;
      },
      undefined,
      update.state === "complete" || Boolean(update.providerReferences?.some(reference => reference.kind === "pull-request")),
    );
    // Notify the dispatcher for terminal runs and queued follow-ups.
    if (job && (isTerminalJob(job.state) || job.state === "queued")) {
      this.context.notifyDeveloperWorkAvailable(job.organizationId);
    }
    if (job?.engineWorkspace?.status === "cleanup-pending") this.context.notifyCommandAvailable({
      organizationId: job.organizationId, target: { kind: "agent", agentId: job.engineWorkspace.stationId },
    });
    return job;
  }
}

function releaseUnavailableStationPins(
  data: BrokerData,
  claimantId: string,
  organizationId: string | undefined,
  now: string,
): void {
  const nowMs = Date.parse(now);
  for (const job of data.jobs) {
    if (job.state !== "queued"
      || (organizationId && job.organizationId !== organizationId)) continue;
    const pending = job.pendingEngineFollowUp
      ?? job.pendingVerificationResume
      ?? job.pendingOperatorSubmission;
    if (!pending || pending.stationId === claimantId) continue;
    const pinnedAgent = data.agents.find((agent) =>
      agent.id === pending.stationId
      && agent.organizationId === job.organizationId
      && agent.status === "active");
    const lastAvailableAt = pinnedAgent?.lastHeartbeatAt
      ?? pinnedAgent?.activatedAt
      ?? pending.requestedAt;
    const unavailableFor = nowMs - Math.max(
      Date.parse(pending.requestedAt),
      Date.parse(lastAvailableAt),
    );
    if (!Number.isFinite(unavailableFor)
      || unavailableFor < retainedStationGraceMilliseconds) continue;

    job.pendingEngineFollowUp = undefined;
    job.pendingVerificationResume = undefined;
    job.pendingOperatorSubmission = undefined;
    job.engineSessionResumable = false;
    if (job.engineWorkspace?.status === "retained") {
      job.engineWorkspace = {
        ...job.engineWorkspace,
        status: "missing",
        detail: `The retained workspace was lost when station ${pending.stationId} remained unavailable.`,
      };
    }
    job.message = `Station ${pending.stationId} remained unavailable for 10 minutes; its retained workspace was marked missing and the run was returned to the tenant queue.`;
    job.updatedAt = now;
    appendAudit(data, {
      organizationId: job.organizationId,
      actor: "system:station-pin-recovery",
      action: "investigation.station-pin.release",
      targetType: "job",
      targetId: job.id,
      reason: `${pending.stationId} unavailable for at least 10 minutes; retained workspace marked missing`,
      outcome: "succeeded",
    });
  }
}
