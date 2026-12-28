import { createHash } from "node:crypto";
import {
  InvestigationLeaseRenewalResponseSchema,
  type Incident,
  type InvestigationJob,
  type JobUpdate,
  type EngineSessionProgress,
  type StationPolicy,
} from "@faultline/contracts";
import type { EngineAdapter } from "@faultline/contracts";
import type { JobUpdateBatcher } from "./job-update-batcher.js";

export function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

export function retainedEngineWorkspace(
  stationId: string,
  retainedAt: string,
  baselineRevision: string,
): {
  status: "retained";
  stationId: string;
  retainedAt: string;
  baselineRevision: string;
} {
  return { status: "retained", stationId, retainedAt, baselineRevision };
}

/**
 * The engine settings a run executes with: the station's defaults, or the
 * operator's explicit route override when the job carries one.
 */
export function engineSettingsForJob(
  defaults: StationPolicy["engineSettings"],
  job: Pick<InvestigationJob, "engineRouteOverride">,
): StationPolicy["engineSettings"] {
  if (!job.engineRouteOverride) return defaults;
  return {
    ...defaults,
    adapterId: job.engineRouteOverride.adapterId,
    model: job.engineRouteOverride.modelId,
    reasoningEffort: job.engineRouteOverride.reasoningEffort,
  };
}

export type ClaimedJob = InvestigationJob & {
  incident: Incident;
  /** Sibling incidents from the same email folded into this run. */
  combinedIncidents?: Incident[];
  portalRunUrl?: string;
  /** Tenant clustering switch carried on the claim: when on, the gate
   * no longer parks unreviewed possible tracker matches. */
  semanticClustering?: boolean;
};
export type BrokerRequest = (path: string, init?: RequestInit) => Promise<Response>;

export async function cancelActiveRun(
  brokerRequest: BrokerRequest,
  activeJobs: Map<string, ActiveJob>,
  runId: string,
): Promise<boolean> {
  const active = activeJobs.get(runId);
  if (!active) return false;
  const response = await brokerRequest(
    `/api/agent/jobs/${encodeURIComponent(runId)}/cancellation-acceptance`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jobId: runId, claimAttempt: active.claimAttempt }),
    },
  );
  if (!response.ok) {
    if (response.status === 409) return false;
    throw new Error(`Unable to accept investigation cancellation (${response.status}).`);
  }
  if (active.engineTurn && active.engine?.interrupt) {
    await interruptWithRecovery(active, runId);
  }
  active.controller.abort(new Error("Investigation cancelled by tenant command."));
  return true;
}

async function interruptWithRecovery(
  active: ActiveJob,
  runId: string,
): Promise<void> {
  let retryDelayMs = 1_000;
  while (active.engineTurn && !active.controller.signal.aborted) {
    try {
      await active.engine!.interrupt!(runId);
      return;
    } catch {
      if (!active.engineTurn || active.controller.signal.aborted) return;
      await new Promise((resolve) => setTimeout(
        resolve,
        retryDelayMs,
      ));
      retryDelayMs = Math.min(retryDelayMs * 2, 5_000);
    }
  }
}

export interface ActiveJob {
  controller: AbortController;
  claimAttempt: number;
  leaseExpiresAt: number;
  /** True only while an engine turn is actually executing. */
  engineTurn?: boolean;
  engine?: EngineAdapter;
  pauseAfterTurn?: boolean;
  stopNow?: boolean;
  lastSessionProgress?: EngineSessionProgress;
  /** Paces and merges this run's job updates. */
  updates?: JobUpdateBatcher;
}

/**
 * Whether a claim should run the verification/submission branch before
 * the engine branch. A queued engine follow-up supersedes a
 * verification resume that a later approval park recorded for the same
 * workspace: running verification first returns without ever
 * delivering the operator's message, and the follow-up turn is verified
 * again on its own boundary. An operator submission still wins — it
 * asks for exactly the work already on disk.
 */
export function resumesPendingVerificationWork(job: ClaimedJob): boolean {
  if (job.pendingOperatorSubmission) return true;
  return Boolean(job.pendingVerificationResume) && !job.pendingEngineFollowUp;
}

export class InvestigationCancelled extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InvestigationCancelled";
  }
}

export class InvestigationLeaseLost extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InvestigationLeaseLost";
  }
}

export class InvestigationApprovalParked extends Error {
  constructor() {
    super("The investigation is parked until its publication approval is decided.");
    this.name = "InvestigationApprovalParked";
  }
}

export class FollowUpQueued extends Error {
  constructor() {
    super("A Codex follow-up superseded the active pipeline.");
    this.name = "FollowUpQueued";
  }
}

export class OperatorSubmissionRequested extends Error {
  constructor() {
    super(
      "The operator asked to submit the current work; the active engine turn is being interrupted.",
    );
    this.name = "OperatorSubmissionRequested";
  }
}

export class T3StopRequested extends Error {
  constructor(message = "The operator stopped the active T3 turn; the retained session is paused and resumable.") {
    super(message);
    this.name = "T3StopRequested";
  }
}

/**
 * T3 reported the turn as interrupted without Faultline asking for it:
 * the operator stopped it from the T3 client itself. That is a stop,
 * not a failure; the thread stays resumable and the run parks for the
 * operator exactly as a Faultline stop does.
 */
export class T3TurnInterrupted extends T3StopRequested {
  constructor() {
    super("The T3 turn was interrupted outside Faultline; the retained session is paused and resumable.");
    this.name = "T3TurnInterrupted";
  }
}

/**
 * Classifies a deliberate pipeline interruption into the terminal update
 * the broker expects. Both interruptions rely on the broker's durable
 * pending marker to requeue the run to this station: a follow-up resumes
 * the engine, an operator submission verifies the workspace as it stands
 * without another engine turn.
 */
export function interruptedPipelineUpdate(
  reason: unknown,
  job?: ClaimedJob,
): JobUpdate | undefined {
  if (reason instanceof FollowUpQueued) {
    return {
      state: "failed",
      message: "The current pipeline stopped for a queued Codex follow-up.",
    };
  }
  if (reason instanceof OperatorSubmissionRequested) {
    return {
      state: "failed",
      message:
        "The engine turn was interrupted to submit the operator's current work.",
    };
  }
  if (reason instanceof T3StopRequested) {
    return {
      state: "blocked",
      control: "operator",
      message: reason.message,
      // Stop means stop: nothing queued may restart the engine afterwards.
      pendingEngineFollowUp: null,
      ...(job?.engineId ? { engineId: job.engineId } : {}),
      ...(job?.engineSessionId ? { engineSessionId: job.engineSessionId } : {}),
      engineSessionResumable: true,
      ...(job?.engineWorkspace ? { engineWorkspace: job.engineWorkspace } : {}),
      ...(job?.t3Environment ? { t3Environment: job.t3Environment } : {}),
      ...(job?.t3Project ? { t3Project: job.t3Project } : {}),
      ...(job?.t3ThreadId ? { t3ThreadId: job.t3ThreadId } : {}),
      ...(job?.t3EventCursor !== undefined ? { t3EventCursor: job.t3EventCursor } : {}),
      ...(job?.t3Automation
        ? { t3Automation: { ...job.t3Automation, mode: "paused" as const } }
        : {}),
      ...(job?.t3Sessions ? { t3Sessions: job.t3Sessions } : {}),
    };
  }
  return undefined;
}

/**
 * How often a station renews its investigation leases. The broker grants
 * ten-minute leases, so a run survives several missed renewals.
 */
export const INVESTIGATION_LEASE_RENEWAL_INTERVAL_MS = 60_000;

export async function renewInvestigationLeases(input: {
  brokerRequest: BrokerRequest;
  activeJobs: Map<string, ActiveJob>;
  now?: number;
}): Promise<void> {
  const { brokerRequest, activeJobs, now } = input;
  const claims = [...activeJobs].map(([jobId, active]) => ({
    jobId,
    claimAttempt: active.claimAttempt,
  }));
  if (!claims.length) return;
  try {
    const response = await brokerRequest("/api/agent/jobs/leases", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ claims }),
    });
    if (!response.ok) throw new Error(`Investigation lease renewal failed (${response.status}).`);
    const result = InvestigationLeaseRenewalResponseSchema.parse(await response.json());
    for (const renewed of result.renewed) {
      const active = activeJobs.get(renewed.jobId);
      if (active?.claimAttempt === renewed.claimAttempt) {
        active.leaseExpiresAt = Date.parse(renewed.leaseExpiresAt);
      }
    }
    for (const rejected of result.rejected) {
      const active = activeJobs.get(rejected.jobId);
      if (active?.claimAttempt === rejected.claimAttempt) {
        active.controller.abort(new InvestigationLeaseLost("The broker no longer recognizes this investigation lease."));
      }
    }
  } catch (error) {
    const expirationBoundary = now ?? Date.now();
    for (const active of activeJobs.values()) {
      if (active.leaseExpiresAt <= expirationBoundary) {
        active.controller.abort(new InvestigationLeaseLost("The investigation lease expired while the broker was unavailable."));
      }
    }
    throw error;
  }
}
