import {
  StationPolicySchema,
  redactCredentials,
  type EngineAdapter,
  type JobUpdate,
  type ProviderAdapter,
  type StationPolicy,
} from "@faultline/contracts";
import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import type { RepositoryPolicy } from "./config.js";
import { continueAfterVerification } from "./post-verification.js";
import { completePublishedFollowUp } from "./published-follow-up.js";
import {
  manifestSinceHead,
  recoverableAtHead,
  resumeRecordedPublication,
} from "./publication-recovery.js";
import {
  assertPreparedWorktree,
  cleanupWorktree,
  prepareWorktree,
} from "./worktree.js";
import {
  captureWorktreeManifest,
  captureWorktreePatch,
  VerificationFailure,
  verifyChange,
} from "./verification.js";
import {
  changeEscalationReason,
  handoffEngineExecution,
  handoffMessage,
  handoffState,
  mergeRouteEvents,
  resumeEngineExecution,
  retainedRouteEvent,
  startEngineExecution,
  verificationEscalationAllowed,
  verificationArtifact,
} from "./engine-execution.js";
import { InvestigationExecutionBudget } from "./execution-budget.js";
import type { StationEngineRouter } from "./engine-router.js";
import { cpuTimes } from "./station-capacity.js";
import { workerCapacityAvailable } from "./worker-capacity.js";
import { publicationPolicyContextHash, repositoryPolicyHash } from "./worker-helpers.js";
import { replaceVerificationAttempt, runVerificationResume } from "./verification-resume.js";
import { cleanupWorkerWorkspace } from "./worker-io.js";
import {
  engineSettingsForJob,
  cancelActiveRun,
  InvestigationApprovalParked,
  renewInvestigationLeases,
  resumesPendingVerificationWork,
  retainedEngineWorkspace,
  sha256Hex,
  T3StopRequested,
  type ActiveJob,
  type BrokerRequest,
  type ClaimedJob,
} from "./worker-support.js";
import {
  abortAllRuns,
  controlT3Automation,
  createConversationSurface,
  queueRunFollowUp,
  setEngineTurn,
  steerRun,
  submitRunCurrentWork,
} from "./worker-conversation-surface.js";
import { InvestigationLifecycle } from "./investigation-lifecycle.js";
import { duplicateGateUpdate } from "./duplicate-resolution.js";
import { awaitWorkerApproval } from "./worker-approval.js";
import { ProviderOperations } from "./provider-operations.js";
import { loadRetainedFollowUpContext } from "./follow-up-context.js";
import { workerHealth } from "./worker-health.js";
import { pauseT3AtBoundary, t3LineageUpdate } from "./t3-worker-support.js";
import { createWorkerEngineCallbacks } from "./worker-engine-progress.js";
import {
  uploadArtifactForJob,
  retryT3ArchivePending,
  uploadWorkerEvidence,
} from "./worker-t3-archive.js";
import { submitWorkerJobUpdate } from "./worker-update.js";
import { acceptWorkerJob } from "./worker-accept.js";
import { loadEmailLaunchPrompt } from "./email-launch-evidence.js";
import { cleanupInvestigationEvidence, loadInvestigationEvidence } from "./investigation-evidence.js";
import { executeWorkerJob } from "./worker-execution.js";
import { handleRecurrenceReopen } from "./recurrence-publication.js";
export class DeveloperWorker {
  private readonly activeJobs = new Map<string, ActiveJob>();
  private maximumConcurrency = 1;
  private worktreeRoot?: string;
  private lastRunAt?: string;
  private lastFailure?: string;
  private previousCpuSample = cpuTimes();
  private stationPolicy: StationPolicy = StationPolicySchema.parse({ stationId: "dev_unconfigured", displayName: "Unconfigured station" });
  private readonly providers: Map<string, ProviderAdapter>;
  private readonly providerOperations: ProviderOperations;
  private readonly investigationLifecycle: InvestigationLifecycle;
  private capacityChangeHandler?: () => void | Promise<void>;

  constructor(
    private readonly brokerRequest: BrokerRequest,
    private readonly workerId: string,
    private policies: Map<string, RepositoryPolicy>,
    private readonly engine: EngineAdapter,
    providers: Iterable<ProviderAdapter>,
    private readonly engineRouter?: StationEngineRouter,
    legacyEngine?: EngineAdapter,
    private readonly pacing: { jobUpdateIntervalMs?: number } = {},
  ) {
    this.providers = new Map([...providers].map((provider) => [provider.id, provider]));
    this.providerOperations = new ProviderOperations(
      this.providers,
      () => this.policies,
    );
    this.investigationLifecycle = new InvestigationLifecycle({
      brokerRequest,
      engine,
      legacyEngine,
      getPolicy: (slug) => this.policies.get(slug),
      getProvider: (adapterId) => this.providerOperations.provider(adapterId),
      isJobActive: (jobId) => this.activeJobs.has(jobId),
      cleanupWorkspace: (jobId) => this.cleanupWorkspace(jobId),
    });
    this.replacePolicies(policies);
  }

  replacePolicies(policies: Map<string, RepositoryPolicy>): void {
    this.policies = policies;
  }

  setMaximumConcurrency(maximum: number): void {
    this.maximumConcurrency = Math.max(1, Math.min(32, Math.floor(maximum)));
  }

  setWorktreeRoot(path?: string): void {
    this.worktreeRoot = path;
  }

  setStationPolicy(policy?: StationPolicy): void {
    this.stationPolicy = policy ?? StationPolicySchema.parse({ stationId: "dev_unconfigured", displayName: "Unconfigured station" });
    this.setMaximumConcurrency(this.stationPolicy.maxConcurrentInvestigations);
  }

  setCapacityChangeHandler(handler: () => void | Promise<void>): void {
    this.capacityChangeHandler = handler;
  }

  health() {
    return workerHealth({
      workerId: this.workerId,
      activeJobs: this.activeJobs,
      maximumConcurrency: this.maximumConcurrency,
      lastRunAt: this.lastRunAt,
      lastFailure: this.lastFailure,
      policies: this.policies,
      engineId: this.engine.id,
    });
  }

  async cancel(runId: string): Promise<boolean> {
    return cancelActiveRun(this.brokerRequest, this.activeJobs, runId);
  }

  async steer(runId: string, message: string): Promise<boolean> {
    return steerRun(this.conversationSurface(), runId, message);
  }

  async controlT3(runId: string, command: Parameters<typeof controlT3Automation>[2]): Promise<boolean> { return controlT3Automation(this.conversationSurface(), runId, command); }

  private conversationSurface() {
    return createConversationSurface(
      this.activeJobs,
      this.engine,
      (jobId) => this.accept(jobId),
      (runId) => this.activeJobs.get(runId)?.engine,
    );
  }

  async followUp(runId: string): Promise<boolean> {
    return queueRunFollowUp(this.conversationSurface(), runId);
  }

  async revalidate(runId: string, _mode: "run" | "accept" = "run"): Promise<boolean> { return this.accept(runId); }

  async submitCurrentWork(runId: string): Promise<boolean> {
    return submitRunCurrentWork(this.conversationSurface(), runId);
  }

  async cleanupWorkspace(runId: string): Promise<boolean> { return cleanupWorkerWorkspace({ brokerRequest: this.brokerRequest, policies: this.policies, worktreeRoot: this.worktreeRoot, runId }); }

  async reconcileSessionCleanup(): Promise<void> {
    await this.investigationLifecycle.reconcileSessionCleanup();
  }

  abortAll(): number {
    return abortAllRuns(this.activeJobs);
  }

  async accept(jobId: string): Promise<boolean> {
    return acceptWorkerJob({
      jobId,
      maximumConcurrency: this.maximumConcurrency,
      activeJobs: this.activeJobs,
      resourceCapacityAvailable: () => this.resourceCapacityAvailable(),
      brokerRequest: this.brokerRequest,
      execute: (job, controller) => this.execute(job, controller),
      setFailure: (message) => { this.lastFailure = message; },
    });
  }

  async renewActiveLeases(now?: number): Promise<void> {
    await renewInvestigationLeases({
      brokerRequest: this.brokerRequest,
      activeJobs: this.activeJobs,
      now,
    });
  }

  private async resourceCapacityAvailable(): Promise<boolean> {
    const result = await workerCapacityAvailable({
      limits: this.stationPolicy.resourceLimits,
      previousCpuSample: this.previousCpuSample,
      worktreeRoot: this.worktreeRoot,
      policies: this.policies,
      redact: redactCredentials,
    });
    this.previousCpuSample = result.cpuSample;
    if (!result.ok) this.lastFailure = result.failure;
    return result.ok;
  }

  private async execute(job: ClaimedJob, controller: AbortController): Promise<void> {
    await executeWorkerJob({
      job,
      controller,
      executionLimitMinutes: this.stationPolicy.resourceLimits.maxExecutionMinutes,
      activeJobs: this.activeJobs,
      brokerRequest: this.brokerRequest,
      run: (currentJob, signal, budget) => this.run(currentJob, signal, budget),
      update: (jobId, update) => this.update(jobId, update),
      publishInvestigationComment: (jobId, portalRunUrl) => this.investigationLifecycle.publishInvestigationComment(jobId, portalRunUrl),
      setLastFailure: (value) => { this.lastFailure = value; },
      setLastRunAt: (value) => { this.lastRunAt = value; },
      progressFor: (jobId) => this.activeJobs.get(jobId)?.lastSessionProgress,
      capacityChanged: () => this.capacityChangeHandler?.(),
    });
  }

  private async run(
    job: ClaimedJob,
    signal: AbortSignal,
    budget: InvestigationExecutionBudget,
  ): Promise<void> {
    signal.throwIfAborted();
    const repository = job.incident.error.repository;
    if (!repository) {
      await this.update(job.id, { state: "blocked", message: "No repository mapping was supplied by the monitor." });
      return;
    }
    const policy = this.policies.get(repository.slug);
    if (!policy) {
      await this.update(job.id, {
        state: "blocked",
        message: `No trusted developer-station policy exists for ${repository.slug}.`,
      });
      return;
    }
    if (job.t3ArchivePending?.length) {
      await retryT3ArchivePending({
        brokerRequest: this.brokerRequest,
        job,
        pending: job.t3ArchivePending,
        update: (update) => this.update(job.id, update),
      });
    }
    if (resumesPendingVerificationWork(job)) {
      await runVerificationResume({
        job,
        policy,
        signal,
        budget,
        workerId: this.workerId,
        engineId: this.engine.id,
        worktreeRoot: this.worktreeRoot,
        getProvider: (adapterId) => this.providerOperations.provider(adapterId),
        assertPolicyCurrent: (expected) =>
          this.providerOperations.assertPolicyCurrent(expected),
        auditProviders: (request) => this.providerOperations.audit({ ...request, jobId: job.id }),
        update: async (jobId, update) => { await this.update(jobId, update); },
        uploadArtifact: (claimedJob, category, content, contentType) =>
          uploadArtifactForJob(
            this.brokerRequest,
            claimedJob,
            category,
            content,
            contentType,
          ),
        awaitApproval: (claimedJob, type, summary, approvalSignal) =>
          awaitWorkerApproval(
            this.brokerRequest,
            claimedJob,
            type,
            summary,
            approvalSignal,
          ),
      });
      return;
    }

    const followUp = job.pendingEngineFollowUp;
    const followUpContext = followUp
      ? await loadRetainedFollowUpContext(job, policy, this.worktreeRoot)
      : undefined;
    if (!followUp) {
      await this.update(job.id, { state: "checking-duplicates", message: "Searching the configured tracker for open and closed duplicates." });
    }
    const tracker = this.providerOperations.provider(policy.tracker.adapterId);
    const scm = this.providerOperations.provider(policy.scm.adapterId);
    const issueOperationKey = `${job.id}:issue`;
    const references = followUpContext
      ?? await this.providerOperations.findInvestigationReferences({
        jobId: job.id,
        incident: job.incident,
        policy,
        recordedReferences: job.providerReferences,
      });
    let issue = references.issue;
    const existingChangeRequest = references.existingChangeRequest;
    const duplicate = followUp
      ? { outcome: "none" as const }
      : await tracker.searchDuplicates(
        job.incident,
        policy.tracker,
      );
    signal.throwIfAborted();
    const gate = duplicateGateUpdate(
      duplicate,
      job.duplicateResolution,
      issue,
      Boolean(tracker.reopenIssue),
      job.semanticClustering === true,
    );
    if (gate) {
      await this.update(job.id, gate);
      return;
    }
    const recurrence = await handleRecurrenceReopen({
      job,
      tracker,
      binding: policy.tracker,
      followUp: Boolean(followUp),
      issue,
      update: (update) => this.update(job.id, update),
    });
    if (recurrence.parked) return;
    issue = recurrence.issue ?? issue;

    let worktree = followUpContext?.worktree;
    if (!worktree) {
      await this.update(job.id, {
        state: "preparing-worktree",
        message: "Creating isolated git worktree.",
      });
      worktree = await prepareWorktree(
        job.incident,
        policy,
        job.id,
        signal,
        this.worktreeRoot,
      );
    }
    let retainWorktree = Boolean(followUp);
    const retainedAt = job.engineWorkspace?.retainedAt
      ?? new Date().toISOString();
    try {
    const initialManifest = followUpContext?.initialManifest
      ?? await captureWorktreeManifest(
          worktree.path,
          worktree.baselineRevision,
        );
    signal.throwIfAborted();
    this.providerOperations.assertPolicyCurrent(policy);
    const liveWrites = policy.publication.mode === "live";
    if (!followUp
      && liveWrites
      && await recoverableAtHead(job, policy, worktree)) {
      await assertPreparedWorktree(worktree, policy.defaultBranch);
      await resumeRecordedPublication({
        job,
        policy,
        worktree,
        issue,
        existingChangeRequest,
        scm,
        signal,
        update: async (update) => { await this.update(job.id, update); },
        awaitApproval: (summary, approvalSignal) => budget.withoutCharging(
          () => awaitWorkerApproval(
            this.brokerRequest,
            job,
            "change-request-publication",
            summary,
            approvalSignal,
          ),
        ),
        auditProviders: (request) => this.providerOperations.audit({ ...request, jobId: job.id }),
        assertPolicyCurrent: () =>
          this.providerOperations.assertPolicyCurrent(policy),
      });
      return;
    }
    const issueTags = policy.publication.issueTags.length > 0
      ? policy.publication.issueTags
      : [
          "faultline",
          job.incident.error.repository?.slug.split("/").at(-1)
            ?? job.incident.error.service,
        ];
    if (!followUp && liveWrites && !issue) {
      this.providerOperations.assertPolicyCurrent(policy);
      issue = await tracker.createIssue(
        job.incident,
        policy.tracker,
        issueOperationKey,
        issueTags,
      );
    } else if (
      // An adopted tracker item (an intake-originated work item or a
      // reopened duplicate) never went through createIssue, so it still
      // needs the policy's issue tags.
      !followUp
      && liveWrites
      && issue
      && issue.adapterId === tracker.id
      && tracker.applyIssueTags
    ) {
      this.providerOperations.assertPolicyCurrent(policy);
      try {
        issue = await tracker.applyIssueTags({
          incident: job.incident,
          binding: policy.tracker,
          reference: issue,
          tags: issueTags,
        });
      } catch (error) {
        await this.update(job.id, {
          state: "running-engine",
          message: `Tracker tags were skipped: ${redactCredentials(
            error instanceof Error ? error.message : String(error),
          ).slice(0, 1_000)}`,
          providerReferences: [issue],
        });
      }
    }
    if (!followUp && issue) {
      await this.update(job.id, {
        state: "running-engine",
        message: `Tracker item recorded; preparing ${this.engine.id} investigation.`,
        githubIssueUrl: issue.adapterId === "github" ? issue.url : undefined,
        providerReferences: [issue],
      });
    }

    const engineAuditStartedAt = new Date(Date.now() - 1_000).toISOString();
    await this.update(job.id, {
      state: "running-engine",
      message: followUp
        ? `Resuming ${this.engine.id} on the retained engine task.`
        : liveWrites
          ? `Issue created; ${this.engine.id} investigation started.`
          : `Dry-run mode; ${this.engine.id} investigation started locally.`,
      githubIssueUrl: issue?.adapterId === "github" ? issue.url : undefined,
      engineWorkspace: retainedEngineWorkspace(
        this.workerId,
        retainedAt,
        worktree.baselineRevision,
      ),
    });
    retainWorktree = true;
    const engineCallbacks = createWorkerEngineCallbacks({
      activeJobs: this.activeJobs,
      jobId: job.id,
      workerId: this.workerId,
      retainedAt,
      baselineRevision: () => worktree.baselineRevision, existingRoutes: job.engineRoutes,
      archiveSpoolRoot: resolve(
        process.env.FAULTLINE_T3_ARCHIVE_SPOOL_DIR ?? "./data/t3-archive-spool",
      ),
      existingActivity: job.engineActivity ?? [],
      update: (update, updateSignal) => this.update(job.id, update, updateSignal),
      uploadArtifact: (category, content, contentType, operationKeySuffix) =>
        uploadArtifactForJob(
          this.brokerRequest,
          job,
          category,
          content,
          contentType,
          operationKeySuffix,
        ),
      assertPolicyCurrent: () => this.providerOperations.assertPolicyCurrent(policy),
      assertPreparedWorktree: () => assertPreparedWorktree(worktree, policy.defaultBranch),
    });
    const engineRequest = {
      runId: job.id,
      incident: job.incident,
      ...(job.combinedIncidents?.length
        ? { combinedIncidents: job.combinedIncidents }
        : {}),
      policy,
      workingDirectory: worktree.path,
      repositoryRoot: worktree.repositoryRoot,
      instructionFiles: worktree.instructionFiles,
      issueReference: issue,
      ...(followUp ? {} : await loadInvestigationEvidence(job, this.brokerRequest, worktree.path, signal)),
      settings: engineSettingsForJob(this.stationPolicy.engineSettings, job),
      ...engineCallbacks,
      signal,
      preSteeringInstructions: await loadEmailLaunchPrompt(
        job,
        this.brokerRequest,
        worktree.path,
      ),
    };
    const routeEvent = followUp ? retainedRouteEvent(job) : undefined;
    setEngineTurn(this.activeJobs, job.id, true);
    let engineExecution = followUp && job.engineSessionId
      ? await resumeEngineExecution({
          engine: this.engine,
          router: this.engineRouter,
          request: engineRequest,
          sessionId: job.engineSessionId,
          message: followUp.message,
          cursor: job.t3EventCursor,
          t3Session: [...(job.t3Sessions ?? [])].reverse().find((session) =>
            session.threadId === job.engineSessionId
            || session.sessionId === job.engineSessionId),
          routeEvent,
        })
      : await startEngineExecution({
          engine: this.engine,
          router: this.engineRouter,
          request: engineRequest,
        });
    setEngineTurn(this.activeJobs, job.id, false);
    let t3PauseRequested = Boolean(
      this.activeJobs.get(job.id)?.pauseAfterTurn
      || this.activeJobs.get(job.id)?.stopNow,
    );
    retainWorktree = Boolean(engineExecution.result.sessionId);
    signal.throwIfAborted();
    this.providerOperations.assertPolicyCurrent(policy);
    await assertPreparedWorktree(worktree, policy.defaultBranch);

    let manifest = await captureWorktreeManifest(
      worktree.path,
      worktree.baselineRevision,
      initialManifest.files,
    );
    let patch = await captureWorktreePatch(
      worktree.path,
      worktree.baselineRevision,
      manifest,
    );
    if (followUp && existingChangeRequest?.status.toUpperCase() === "OPEN") {
      await completePublishedFollowUp({
        job, policy, worktree, execution: engineExecution, manifest, patch,
        workerId: this.workerId, retainedAt, pauseAfterTurn: t3PauseRequested, signal, brokerRequest: this.brokerRequest,
        assertPolicyCurrent: () => this.providerOperations.assertPolicyCurrent(policy),
        auditProviders: expectedRemoteHead => this.providerOperations.audit({ jobId: job.id,
          incident: job.incident, policy, branch: worktree.branch, workingDirectory: worktree.path,
          expectedRemoteHead, recordedReferences: job.providerReferences, operatorContinuation: true }),
        update: update => this.update(job.id, update),
      });
      return;
    }
    const initialEscalation = changeEscalationReason({
      router: this.engineRouter,
      route: engineExecution.route,
      policy,
      manifest,
      patch,
      modelOverridden: Boolean(job.engineRouteOverride),
    });
    if (initialEscalation && this.engineRouter && !t3PauseRequested) {
      await this.update(job.id, {
        state: "running-engine",
        message: handoffMessage(initialEscalation),
        engineId: engineExecution.adapterId,
        engineSessionId: engineExecution.result.sessionId,
        pendingEngineFollowUp: followUp ? null : undefined,
        engineRoutes: mergeRouteEvents(job.engineRoutes, engineExecution),
        manifest,
        ...t3LineageUpdate(engineExecution.result),
      });
      setEngineTurn(this.activeJobs, job.id, true);
      try {
        engineExecution = await handoffEngineExecution({
          execution: engineExecution,
          router: this.engineRouter,
          request: engineRequest,
          reason: initialEscalation,
          state: handoffState({
            baselineRevision: worktree.baselineRevision,
            manifest,
            patch,
          }),
        });
      } catch (error) {
        // A stop during the handoff turn is still a stop, not a skipped handoff.
        if (error instanceof T3StopRequested) throw error;
        await this.update(job.id, {
          state: "running-engine",
          message: `Optional engine handoff was skipped: ${redactCredentials(
            error instanceof Error ? error.message : String(error),
          ).slice(0, 1_000)}`,
        });
      } finally {
        setEngineTurn(this.activeJobs, job.id, false);
      }
      signal.throwIfAborted();
      await assertPreparedWorktree(worktree, policy.defaultBranch);
      manifest = await captureWorktreeManifest(
        worktree.path,
        worktree.baselineRevision,
        initialManifest.files,
      );
      patch = await captureWorktreePatch(
        worktree.path,
        worktree.baselineRevision,
        manifest,
      );
    }
    let engineRoutes = mergeRouteEvents(job.engineRoutes, engineExecution);
    let engineId = engineExecution.adapterId;
    let engineResult = engineExecution.result;
    const verificationAttempts = [];
    let verificationHistory = job.verificationAttempts ?? [];
    let verification;
    retainWorktree = true;
    for (;;) {
      const afterEngineUpdate = await this.update(job.id, {
        state: "verifying",
        message: `${engineId} finished; running administrator-configured verification commands.`,
        engineId,
        engineSessionId: engineResult.sessionId,
        engineSessionResumable: engineExecution.sessionResumable,
        pendingEngineFollowUp: followUp ? null : undefined,
        engineSummary: redactCredentials(engineResult.finalResponse)
          .slice(0, 20_000),
        engineWorkspace: retainedEngineWorkspace(
          this.workerId,
          retainedAt,
          worktree.baselineRevision,
        ),
        engineRoutes,
        githubIssueUrl: issue?.adapterId === "github"
          ? issue.url
          : undefined,
        manifest,
      });
      t3PauseRequested = t3PauseRequested
        || afterEngineUpdate?.t3Automation?.mode === "pause-after-turn"
        || afterEngineUpdate?.t3Automation?.mode === "paused";
      await this.investigationLifecycle.publishInvestigationComment(
        job.id,
        job.portalRunUrl,
      ).catch(() => undefined);
      const attemptId = `verify_${randomUUID()}`;
      const attemptRequestedAt = new Date().toISOString();
      const attemptSource = verificationAttempts.length
        ? "engine-handoff"
        : "initial";
      try {
        verification = await verifyChange(
          policy,
          manifest,
          worktree.path,
          signal,
        );
        verificationAttempts.push(verification);
        verificationHistory = replaceVerificationAttempt(
          verificationHistory,
          {
            id: attemptId,
            source: attemptSource,
            status: "passed",
            stationId: this.workerId,
            policyHash: repositoryPolicyHash(policy),
            requestedAt: attemptRequestedAt,
            startedAt: verification.startedAt,
            completedAt: verification.completedAt,
            result: verification,
          },
        );
        break;
      } catch (error) {
        if (!(error instanceof VerificationFailure)) {
          signal.throwIfAborted();
          const message = redactCredentials(
            error instanceof Error ? error.message : String(error),
          ).slice(0, 2_000);
          verificationHistory = replaceVerificationAttempt(
            verificationHistory,
            {
              id: attemptId,
              source: attemptSource,
              status: "failed",
              stationId: this.workerId,
              policyHash: repositoryPolicyHash(policy),
              requestedAt: attemptRequestedAt,
              startedAt: attemptRequestedAt,
              completedAt: new Date().toISOString(),
            },
          );
          await uploadWorkerEvidence({
            brokerRequest: this.brokerRequest,
            job,
            manifest: JSON.stringify(manifest, null, 2),
            patch,
            verificationOutput: JSON.stringify({ passed: false, summary: message }, null, 2),
            result: engineResult,
            engineId,
            update: (update) => this.update(job.id, update),
          }).catch(() => undefined);
          await this.update(job.id, {
            state: "failed",
            message,
            engineId,
            engineSessionId: engineResult.sessionId,
            engineSessionResumable: engineExecution.sessionResumable,
            engineWorkspace: retainedEngineWorkspace(
              this.workerId,
              retainedAt,
              worktree.baselineRevision,
            ),
            failureCheckpoint: {
              stage: "verification",
              recoverableFrom: "verification",
              policyContextHash: publicationPolicyContextHash(policy),
              failedAt: new Date().toISOString(),
              detail: message,
            },
            engineRoutes,
            manifest,
            verificationAttempts: verificationHistory,
            ...t3LineageUpdate(engineResult),
          });
          return;
        }
        verificationAttempts.push(error.result);
        verificationHistory = replaceVerificationAttempt(
          verificationHistory,
          {
            id: attemptId,
            source: attemptSource,
            status: "failed",
            stationId: this.workerId,
            policyHash: repositoryPolicyHash(policy),
            requestedAt: attemptRequestedAt,
            startedAt: error.result.startedAt,
            completedAt: error.result.completedAt,
            result: error.result,
          },
        );
        if (verificationEscalationAllowed({
          router: this.engineRouter,
          route: engineExecution.route,
          failedAttempts: verificationAttempts.filter(
            (attempt) => !attempt.passed,
          ).length,
          modelOverridden: Boolean(job.engineRouteOverride),
        }) && this.engineRouter && !t3PauseRequested) {
          await this.update(job.id, {
            state: "running-engine",
            message: "Independent verification failed; handing the existing worktree to a higher-capability route.",
            engineId,
            engineSessionId: engineResult.sessionId,
            engineRoutes,
            manifest,
            verification: error.result,
            verificationAttempts: verificationHistory,
            ...t3LineageUpdate(engineResult),
          });
          setEngineTurn(this.activeJobs, job.id, true);
          try {
            engineExecution = await handoffEngineExecution({
              execution: engineExecution,
              router: this.engineRouter,
              request: engineRequest,
              reason: "verification-failed",
              state: handoffState({
                baselineRevision: worktree.baselineRevision,
                manifest,
                patch,
                verification: error.result,
              }),
            });
            signal.throwIfAborted();
            await assertPreparedWorktree(worktree, policy.defaultBranch);
            manifest = await captureWorktreeManifest(
              worktree.path,
              worktree.baselineRevision,
              initialManifest.files,
            );
            patch = await captureWorktreePatch(
              worktree.path,
              worktree.baselineRevision,
              manifest,
            );
            engineRoutes = mergeRouteEvents(job.engineRoutes, engineExecution);
            engineId = engineExecution.adapterId;
            engineResult = engineExecution.result;
            continue;
          } catch (handoffError) {
            if (handoffError instanceof T3StopRequested) throw handoffError;
            await this.update(job.id, {
              state: "verifying",
              message: `Verification handoff was unavailable: ${redactCredentials(
                handoffError instanceof Error
                  ? handoffError.message
                  : String(handoffError),
              ).slice(0, 1_000)}`,
            });
          } finally {
            setEngineTurn(this.activeJobs, job.id, false);
          }
        }
        await uploadWorkerEvidence({
          brokerRequest: this.brokerRequest,
          job,
          manifest: JSON.stringify(manifest, null, 2),
          patch,
          verificationOutput: verificationArtifact(verificationAttempts),
          result: engineResult,
          engineId,
          update: (update) => this.update(job.id, update),
        }).catch(() => undefined);
        await this.update(job.id, {
          state: "failed",
          message: error.message,
          engineId,
          engineSessionId: engineResult.sessionId,
          engineSummary: redactCredentials(engineResult.finalResponse)
            .slice(0, 20_000),
          engineRoutes,
          engineWorkspace: retainedEngineWorkspace(
            this.workerId,
            retainedAt,
            worktree.baselineRevision,
          ),
          failureCheckpoint: {
            stage: "verification",
            recoverableFrom: "verification",
            policyContextHash: publicationPolicyContextHash(policy),
            failedAt: new Date().toISOString(),
            detail: error.message,
          },
          manifest,
          verification: error.result,
          verificationAttempts: verificationHistory,
          ...t3LineageUpdate(engineResult),
        });
        return;
      }
    }
    const postVerification = await this.update(job.id, {
      state: "verifying",
      message: "Independent verification passed; continuing through the publication gates.",
      failureCheckpoint: null,
      manifest,
      // The exact patch bytes and current publication policy bind any
      // approval requested from here to precisely this operation.
      patchDigest: sha256Hex(patch),
      publicationPolicyHash: publicationPolicyContextHash(policy),
      verification,
      verificationAttempts: verificationHistory,
    });
    await uploadWorkerEvidence({
      brokerRequest: this.brokerRequest,
      job,
      manifest: JSON.stringify(manifest, null, 2),
      patch,
      verificationOutput: verificationArtifact(verificationAttempts),
      result: engineResult,
      engineId: job.engineId,
      update: (update) => this.update(job.id, update),
    }).catch(async (error) => {
      await this.update(job.id, {
        state: "verifying",
        message: `Verification passed; optional evidence upload was deferred: ${redactCredentials(
          error instanceof Error ? error.message : String(error),
        ).slice(0, 1_000)}`,
      });
    });
    await this.update(job.id, {
      state: "verifying",
      ...t3LineageUpdate(engineResult),
      t3ArchivePending: [],
    });
    const pauseAtBoundary = t3PauseRequested
      || postVerification?.t3Automation?.mode === "pause-after-turn"
      || postVerification?.t3Automation?.mode === "paused";
    if (pauseAtBoundary && engineId === "t3") {
      await pauseT3AtBoundary({
        update: async (update) => this.update(job.id, update),
        engineId,
        engineSessionId: engineResult.sessionId,
        engineSessionResumable: engineExecution.sessionResumable,
        engineWorkspace: retainedEngineWorkspace(
          this.workerId,
          retainedAt,
          worktree.baselineRevision,
        ),
        manifest,
        verification,
        verificationAttempts: verificationHistory,
        previousAutomation: postVerification?.t3Automation,
        result: engineResult,
      });
      return;
    }
    if (postVerification?.control === "operator") {
      // The operator took the wheel during this run. Hold at the
      // durable boundary instead of advancing to submission; the
      // explicit submit-current-work request continues from here.
      await this.update(job.id, {
        state: "awaiting-operator-submission",
        message:
          "Verification passed; automatic submission is paused while the operator steers this run.",
        engineId,
        engineSessionId: engineResult.sessionId,
        engineSessionResumable: engineExecution.sessionResumable,
        engineWorkspace: retainedEngineWorkspace(
          this.workerId,
          retainedAt,
          worktree.baselineRevision,
        ),
        manifest,
        verification,
        verificationAttempts: verificationHistory,
      });
      return;
    }
    await continueAfterVerification({
      job,
      policy,
      worktree,
      issue,
      existingChangeRequest,
      liveWrites,
      engineAuditStartedAt,
      engineId,
      engineSessionId: engineResult.sessionId,
      engineSummary: engineResult.finalResponse,
      manifest,
      manifestSinceHead: await manifestSinceHead(job, worktree),
      verification,
      operatorContinuation: Boolean(followUp),
      budget,
      signal,
      getProvider: (adapterId) => this.providerOperations.provider(adapterId),
      assertPolicyCurrent: (expected) =>
        this.providerOperations.assertPolicyCurrent(expected),
      auditProviders: (request) => this.providerOperations.audit({ ...request, jobId: job.id }),
      update: async (jobId, update) => { await this.update(jobId, update); },
      awaitApproval: (claimedJob, type, summary, approvalSignal) =>
        awaitWorkerApproval(
          this.brokerRequest,
          claimedJob,
          type,
          summary,
          approvalSignal,
        ),
    });
    } catch (error) {
      if (error instanceof InvestigationApprovalParked) retainWorktree = true;
      throw error;
    } finally {
      await cleanupInvestigationEvidence(job, worktree.path);
      if (!retainWorktree) await cleanupWorktree(worktree);
    }
  }

  private async update(jobId: string, update: JobUpdate, signal?: AbortSignal) {
    return submitWorkerJobUpdate({
      brokerRequest: this.brokerRequest,
      activeJobs: this.activeJobs,
      jobId,
      update,
      signal,
      intervalMs: this.pacing.jobUpdateIntervalMs,
    });
  }

}
