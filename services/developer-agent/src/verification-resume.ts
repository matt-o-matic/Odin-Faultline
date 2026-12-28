import type {
  ApprovalType,
  ArtifactCategory,
  InvestigationJob,
  JobUpdate,
  ProviderAdapter,
  ProviderObjectReference,
  ProviderWriteAudit,
  VerificationAttempt,
  VerificationResult,
  WorktreeManifest,
} from "@faultline/contracts";
import { randomUUID } from "node:crypto";
import type { RepositoryPolicy } from "./config.js";
import { verificationArtifact } from "./engine-execution.js";
import {
  ExecutionLimitExceeded,
  type InvestigationExecutionBudget,
} from "./execution-budget.js";
import {
  continueAfterVerification,
} from "./post-verification.js";
import {
  captureWorktreeManifest,
  captureWorktreePatch,
  VerificationFailure,
  verifyChange,
} from "./verification.js";
import {
  assertPreparedWorktree,
  reopenRetainedWorktree,
  type PreparedWorktree,
} from "./worktree.js";
import {
  publicationPolicyContextHash,
  repositoryPolicyHash,
} from "./worker-helpers.js";
import {
  InvestigationLeaseLost,
  sha256Hex,
  type ClaimedJob,
} from "./worker-support.js";
import { redactCredentials } from "@faultline/contracts";

export interface VerificationResumeInput {
  job: ClaimedJob;
  policy: RepositoryPolicy;
  signal: AbortSignal;
  budget: InvestigationExecutionBudget;
  workerId: string;
  engineId: string;
  worktreeRoot?: string;
  getProvider(adapterId: string): ProviderAdapter;
  assertPolicyCurrent(policy: RepositoryPolicy): void;
  auditProviders(input: {
    incident: ClaimedJob["incident"];
    policy: RepositoryPolicy;
    branch: string;
    workingDirectory: string;
    expectedRemoteHead?: string;
    startedAt?: string;
    recordedReferences: ProviderObjectReference[];
    operatorContinuation?: boolean;
  }): Promise<ProviderWriteAudit[]>;
  update(jobId: string, update: JobUpdate): Promise<void>;
  uploadArtifact(
    job: ClaimedJob,
    category: ArtifactCategory,
    content: string,
    contentType: string,
  ): Promise<void>;
  awaitApproval(
    job: ClaimedJob,
    type: ApprovalType,
    summary: string,
    signal: AbortSignal,
  ): Promise<boolean>;
}

export async function runVerificationResume(
  input: VerificationResumeInput,
): Promise<void> {
  const {
    job,
    policy,
    signal,
    budget,
    workerId,
    worktreeRoot,
  } = input;
  const workspace = job.engineWorkspace;
  if (workspace?.status === "retained"
    && workspace.baselineRevision
    && workspace.stationId !== workerId) {
    await input.update(job.id, {
      state: "blocked",
      control: "operator",
      message: `The retained workspace belongs to unavailable station ${workspace.stationId}; it was marked missing instead of retrying on ${workerId}.`,
      engineWorkspace: {
        ...workspace,
        status: "missing",
        detail: `Retained workspace is unavailable on ${workerId}.`,
      },
      pendingVerificationResume: null,
      pendingOperatorSubmission: null,
    });
    return;
  }
  if (workspace?.status !== "retained" || !workspace.baselineRevision) {
    throw new Error(
      "The retained workspace is not available on this station.",
    );
  }
  // A verification-only run is requested either as a revalidation of a
  // failed gate or as an operator submission of in-flight work. Both
  // verify the workspace exactly as it stands and continue on success;
  // an operator submission never bypasses the gate, so it always runs
  // in "run" mode.
  const pendingResume = job.pendingVerificationResume;
  const submission = job.pendingOperatorSubmission;
  const pending = pendingResume
    ?? (submission
      ? { ...submission, mode: "run" as const }
      : undefined);
  if (!pending) {
    throw new Error(
      "No pending verification-only request is recorded on this run.",
    );
  }
  const attemptSource = pendingResume
    ? pendingResume.mode === "accept"
      ? "operator-override"
      : "manual-revalidation"
    : "operator-submission";
  // Exactly-once across lease loss: if this same request's gate already
  // passed and the crash happened before continuation, resume from the
  // recorded result instead of running a second attempt — provided the
  // workspace still matches the recorded patch digest.
  const completedAttempt = job.verificationAttempts?.find((candidate) =>
    candidate.id === pending.sourceAttemptId
    && candidate.status === "passed")
    ?? [...(job.verificationAttempts ?? [])]
      .reverse()
      .find((candidate) =>
        candidate.source === attemptSource
        && candidate.status === "passed"
        && candidate.requestedAt === pending.requestedAt);
  const resumeFromPassed = Boolean(
    completedAttempt
    && job.verification?.passed
    && job.patchDigest
    // The recorded pass only stands while the trusted verification
    // policy is unchanged; a policy revision forces a fresh gate.
    && completedAttempt.policyHash === repositoryPolicyHash(policy),
  );
  const queuedAttempt = [...(job.verificationAttempts ?? [])]
    .reverse()
    .find((attempt) =>
      attempt.source === attemptSource
      && (attempt.status === "queued" || attempt.status === "running"));
  const attempt: VerificationAttempt = queuedAttempt ?? {
    id: `verify_${randomUUID()}`,
    source: attemptSource,
    status: "queued",
    stationId: workerId,
    requestedBy: pending.requestedBy,
    requestedAt: pending.requestedAt,
  };
  const startedAt = new Date().toISOString();
  let attemptHistory = resumeFromPassed
    ? [...(job.verificationAttempts ?? [])]
    : replaceVerificationAttempt(
        job.verificationAttempts,
        {
          ...attempt,
          status: "running",
          policyHash: repositoryPolicyHash(policy),
          startedAt,
        },
      );
  let resumedFromRecordedPass = false;
  await input.update(job.id, {
    state: "preparing-worktree",
    message: "Reopening the retained workspace for verification.",
    verificationAttempts: attemptHistory,
  });

  let worktree: PreparedWorktree;
  let manifest: WorktreeManifest | undefined;
  let patch: string | undefined;
  let verification: VerificationResult | undefined;
  try {
    worktree = await reopenRetainedWorktree(
      job.incident,
      policy,
      job.id,
      workspace.baselineRevision,
      signal,
      worktreeRoot,
    );
    await assertPreparedWorktree(worktree, policy.defaultBranch);
    manifest = await captureWorktreeManifest(
      worktree.path,
      worktree.baselineRevision,
      job.manifest?.preexistingFiles ?? [],
    );
    patch = await captureWorktreePatch(
      worktree.path,
      worktree.baselineRevision,
      manifest,
    );
    await input.update(job.id, {
      state: "verifying",
      message: pending.mode === "accept"
        ? "Applying the operator verification override to the retained workspace."
        : "Running configured verification against the retained workspace.",
      engineWorkspace: {
        ...workspace,
        status: "retained",
        baselineRevision: worktree.baselineRevision,
        detail: undefined,
      },
      manifest,
      verificationAttempts: attemptHistory,
    });
    if (
      resumeFromPassed
      && patch !== undefined
      && job.patchDigest === sha256Hex(patch)
      && job.verification
    ) {
      // The workspace is byte-identical to the recorded pass; continue
      // from that result without a duplicate verification attempt.
      verification = job.verification;
      resumedFromRecordedPass = true;
    } else if (pending.mode === "accept") {
      const acceptedAt = new Date().toISOString();
      verification = {
        tier: "operator-override",
        commands: [],
        commandResults: [],
        startedAt: acceptedAt,
        completedAt: acceptedAt,
        passed: true,
        summary: `Verification accepted by ${pending.requestedBy}; configured station commands were bypassed.`,
      };
    } else {
      verification = await verifyChange(
        policy,
        manifest,
        worktree.path,
        signal,
      );
    }
  } catch (error) {
    if (signal.reason instanceof InvestigationLeaseLost) {
      throw signal.reason;
    }
    const failure = signal.aborted && signal.reason instanceof Error
      ? signal.reason
      : error;
    const timedOut = failure instanceof ExecutionLimitExceeded;
    const cancelled = signal.aborted && !timedOut;
    const message = redactCredentials(
      failure instanceof Error ? failure.message : String(failure),
    ).slice(0, 2_000);
    const result = error instanceof VerificationFailure
      ? error.result
      : undefined;
    attemptHistory = replaceVerificationAttempt(
      attemptHistory,
      {
        ...attempt,
        status: cancelled ? "cancelled" : "failed",
        policyHash: repositoryPolicyHash(policy),
        startedAt,
        completedAt: new Date().toISOString(),
        ...(result ? { result } : {}),
      },
    );
    const workspaceMissing =
      /no longer available|not available on this station/i.test(message);
    await Promise.all([
      ...(manifest
        ? [input.uploadArtifact(
            job,
            "worktree-manifest",
            JSON.stringify(manifest, null, 2),
            "application/json",
          )]
        : []),
      ...(patch !== undefined
        ? [input.uploadArtifact(job, "patch", patch, "text/x-diff")]
        : []),
      input.uploadArtifact(
        job,
        "verification-output",
        result
          ? verificationArtifact([result])
          : JSON.stringify({ passed: false, summary: message }, null, 2),
        "application/json",
      ),
    ]);
    await input.update(job.id, {
      state: cancelled ? "cancelled" : "failed",
      message,
      pendingVerificationResume: null,
      pendingOperatorSubmission: null,
      engineWorkspace: {
        ...workspace,
        status: workspaceMissing ? "missing" : "retained",
        baselineRevision: workspace.baselineRevision,
        ...(workspaceMissing
          ? {
              removedAt: new Date().toISOString(),
              detail: message,
            }
          : { detail: undefined }),
      },
      failureCheckpoint: {
        stage: "verification",
        ...(workspaceMissing
          ? {}
          : { recoverableFrom: "verification" as const }),
        policyContextHash: publicationPolicyContextHash(policy),
        failedAt: new Date().toISOString(),
        detail: message,
      },
      ...(manifest ? { manifest } : {}),
      ...(result ? { verification: result } : {}),
      verificationAttempts: attemptHistory,
    });
    return;
  }

  if (!resumedFromRecordedPass) {
    attemptHistory = replaceVerificationAttempt(
      attemptHistory,
      {
        ...attempt,
        status: "passed",
        policyHash: repositoryPolicyHash(policy),
        startedAt,
        completedAt: new Date().toISOString(),
        result: verification,
      },
    );
  }
  await Promise.all([
    input.uploadArtifact(
      job,
      "worktree-manifest",
      JSON.stringify(manifest, null, 2),
      "application/json",
    ),
    input.uploadArtifact(job, "patch", patch, "text/x-diff"),
    input.uploadArtifact(
      job,
      "verification-output",
      verificationArtifact([verification]),
      "application/json",
    ),
  ]);
  await input.update(job.id, {
    state: "verifying",
    message: pending.mode === "accept"
      ? "Operator accepted verification; continuing through the publication gates."
      : "Retained-workspace verification passed; continuing through the publication gates.",
    failureCheckpoint: null,
    manifest,
    ...(patch !== undefined
      ? { patchDigest: sha256Hex(patch) }
      : {}),
    publicationPolicyHash: publicationPolicyContextHash(policy),
    verification,
    verificationAttempts: attemptHistory,
  });
  const currentPolicyContextHash = publicationPolicyContextHash(policy);
  if (
    job.failureCheckpoint?.policyContextHash
    && job.failureCheckpoint.policyContextHash !== currentPolicyContextHash
  ) {
    const message =
      "Verification passed, but repository or publication policy changed after the original failure. Publication is blocked; restart the investigation under the current policy.";
    await input.update(job.id, {
      state: "failed",
      message,
      pendingVerificationResume: null,
      pendingOperatorSubmission: null,
      failureCheckpoint: {
        stage: "publication",
        policyContextHash: currentPolicyContextHash,
        failedAt: new Date().toISOString(),
        detail: message,
      },
      manifest,
      verification,
      verificationAttempts: attemptHistory,
    });
    return;
  }
  const issue = job.providerReferences.find((reference) =>
    reference.kind === "issue" || reference.kind === "work-item");
  const existingChangeRequest = job.providerReferences.find((reference) =>
    reference.kind === "pull-request"
    || reference.kind === "merge-request");
  try {
    await continueAfterVerification({
      job,
      policy,
      worktree,
      issue,
      existingChangeRequest,
      liveWrites: policy.publication.mode === "live",
      engineAuditStartedAt: new Date(Date.now() - 1_000).toISOString(),
      engineId: job.engineId ?? input.engineId,
      engineSessionId: job.engineSessionId,
      engineSummary: job.engineSummary ?? "",
      manifest,
      verification,
      budget,
      signal,
      getProvider: input.getProvider,
      assertPolicyCurrent: input.assertPolicyCurrent,
      auditProviders: input.auditProviders,
      // The operator asked for this pass over a retained workspace that
      // may already carry their own commits.
      operatorContinuation: true,
      update: (jobId, update) => input.update(jobId, {
        ...update,
        ...(terminalState(update.state)
          ? {
              pendingVerificationResume: null,
              pendingOperatorSubmission: null,
            }
          : {}),
      }),
      awaitApproval: input.awaitApproval,
    });
  } catch (error) {
    if (
      error instanceof InvestigationLeaseLost
      || signal.reason instanceof InvestigationLeaseLost
    ) {
      throw error;
    }
    const failure = signal.aborted && signal.reason instanceof Error
      ? signal.reason
      : error;
    const timedOut = failure instanceof ExecutionLimitExceeded;
    const cancelled = signal.aborted && !timedOut;
    const message = redactCredentials(
      failure instanceof Error ? failure.message : String(failure),
    ).slice(0, 2_000);
    await input.update(job.id, {
      state: cancelled ? "cancelled" : "failed",
      message,
      pendingVerificationResume: null,
      pendingOperatorSubmission: null,
      failureCheckpoint: cancelled
        ? null
        : {
            stage: job.failureCheckpoint?.recoverableFrom === "provider-audit"
              ? "provider-audit"
              : "publication",
            ...(job.failureCheckpoint?.recoverableFrom === "provider-audit"
              ? { recoverableFrom: "provider-audit" as const }
              : {}),
            policyContextHash: currentPolicyContextHash,
            failedAt: new Date().toISOString(),
            detail: message,
          },
      manifest,
      verification,
      verificationAttempts: attemptHistory,
    });
  }
}

export function replaceVerificationAttempt(
  attempts: InvestigationJob["verificationAttempts"],
  next: VerificationAttempt,
): VerificationAttempt[] {
  const current = attempts ?? [];
  const index = current.findIndex((attempt) => attempt.id === next.id);
  return (
    index < 0
      ? [...current, next]
      : current.map((attempt) => attempt.id === next.id ? next : attempt)
  ).slice(-20);
}

function terminalState(state: InvestigationJob["state"]): boolean {
  return [
    "duplicate",
    "possible-duplicate",
    "blocked",
    "cancelled",
    "failed",
    "complete",
  ].includes(state);
}
