import type {
  ApprovalType,
  JobUpdate,
  ProviderAdapter,
  ProviderObjectReference,
  ProviderWriteAudit,
  VerificationResult,
  WorktreeManifest,
} from "@faultline/contracts";
import { canonicalJson, redactCredentials } from "@faultline/contracts";
import type { RepositoryPolicy } from "./config.js";
import type { InvestigationExecutionBudget } from "./execution-budget.js";
import {
  buildPullRequestBody,
  commitVerifiedChange,
  publicationTitle,
} from "./publication.js";
import type { PreparedWorktree } from "./worktree.js";
import {
  mergeReferences,
  previousRecordedRemoteHead,
  providerAuditFailureMessage,
  providerAuditsPassed,
  publicationPolicyContextHash,
  repositoryPolicyHash,
} from "./worker-helpers.js";
import { sha256Hex, type ClaimedJob } from "./worker-support.js";

export interface PostVerificationInput {
  job: ClaimedJob;
  policy: RepositoryPolicy;
  worktree: PreparedWorktree;
  issue?: ProviderObjectReference;
  existingChangeRequest?: ProviderObjectReference;
  liveWrites: boolean;
  engineAuditStartedAt: string;
  engineId: string;
  engineSessionId?: string;
  engineSummary: string;
  manifest: WorktreeManifest;
  /** Changes relative to the worktree head; supplied when a publication commit is recorded. */
  manifestSinceHead?: WorktreeManifest;
  verification: VerificationResult;
  /**
   * True when the run is continuing after operator input — a follow-up
   * turn, an operator submission, or a verification resume — on the
   * retained workspace it already published from.
   */
  operatorContinuation?: boolean;
  budget: InvestigationExecutionBudget;
  signal: AbortSignal;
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
  awaitApproval(
    job: ClaimedJob,
    type: ApprovalType,
    summary: string,
    signal: AbortSignal,
  ): Promise<boolean>;
}

export async function continueAfterVerification(
  input: PostVerificationInput,
): Promise<void> {
  const {
    job,
    policy,
    worktree,
    issue,
    liveWrites,
    engineAuditStartedAt,
    engineId,
    engineSessionId,
    engineSummary,
    manifest,
    verification,
    budget,
    signal,
  } = input;
  const scm = input.getProvider(policy.scm.adapterId);
  const publicationOperationKey = `${job.id}:change-request`;
  input.assertPolicyCurrent(policy);
  let published: { reference: ProviderObjectReference; headRevision: string } | undefined;
  let existingChangeRequest = input.existingChangeRequest;

  let recordedReferences = mergeReferences(
    job.providerReferences,
    issue ? [issue] : [],
    existingChangeRequest ? [existingChangeRequest] : [],
  );
  const providerAuditCheckpoint = {
    stage: "provider-audit" as const,
    recoverableFrom: "provider-audit" as const,
    policyContextHash: publicationPolicyContextHash(policy),
  };
  await input.update(job.id, {
    state: "verifying",
    message: "Verification passed; auditing provider state before publication.",
    failureCheckpoint: {
      ...providerAuditCheckpoint,
      failedAt: new Date().toISOString(),
      detail: "Provider audit is pending.",
    },
    manifest,
    verification,
    providerReferences: recordedReferences,
  });
  let providerAudits: ProviderWriteAudit[];
  try {
    published = liveWrites ? await scm.findPublishedChange?.({
      incident: job.incident, binding: policy.scm, branch: worktree.branch,
      baseBranch: policy.defaultBranch, workingDirectory: worktree.path, signal,
    }) : undefined;
    if (published) {
      existingChangeRequest = published.reference;
      recordedReferences = mergeReferences(recordedReferences, [published.reference]);
    }
    providerAudits = await input.auditProviders({
      incident: job.incident,
      policy,
      branch: worktree.branch,
      workingDirectory: worktree.path,
      expectedRemoteHead: published?.headRevision ?? previousRecordedRemoteHead(job),
      recordedReferences,
      startedAt: engineAuditStartedAt,
      operatorContinuation: input.operatorContinuation,
    });
  } catch (error) {
    signal.throwIfAborted();
    const message = redactCredentials(
      error instanceof Error ? error.message : String(error),
    ).slice(0, 2_000);
    await input.update(job.id, {
      state: "failed",
      message,
      failureCheckpoint: {
        ...providerAuditCheckpoint,
        failedAt: new Date().toISOString(),
        detail: message,
      },
      manifest,
      verification,
      providerReferences: recordedReferences,
    });
    return;
  }
  if (!providerAuditsPassed(providerAudits)) {
    const message = providerAuditFailureMessage(providerAudits);
    await input.update(job.id, {
      state: "failed",
      message,
      failureCheckpoint: {
        ...providerAuditCheckpoint,
        failedAt: new Date().toISOString(),
        detail: message,
      },
      manifest,
      verification,
      providerAudits,
      providerReferences: recordedReferences,
    });
    return;
  }
  input.assertPolicyCurrent(policy);
  signal.throwIfAborted();

  // A durably published commit is resumed only when it is still the branch
  // head and nothing changed on top of it. The baseline manifest cannot
  // answer that once the run has commits, so the head-relative one wins.
  const unchangedSincePublication =
    job.publicationCommit === (worktree.headRevision ?? worktree.baselineRevision)
    && (input.manifestSinceHead ?? manifest).files.length === 0;
  const resumingPublication = liveWrites
    && !existingChangeRequest
    && unchangedSincePublication
    && job.publicationPolicyHash === repositoryPolicyHash(policy)
    && Boolean(job.manifest?.files.length)
    && job.verification?.passed === true;
  const publicationManifest = resumingPublication
    ? job.manifest!
    : manifest;
  const publicationVerification = resumingPublication
    ? job.verification!
    : verification;

  if (published || (manifest.files.length === 0 && !resumingPublication)) {
    await input.update(job.id, {
      state: "complete",
      message: existingChangeRequest
        ? "The existing review request was reconciled and the configured verification policy completed."
        : "Investigation completed with no repository change; no change request was opened.",
      engineId,
      engineSessionId,
      githubIssueUrl: issue?.adapterId === "github" ? issue.url : undefined,
      pullRequestUrl: existingChangeRequest?.adapterId === "github"
        ? existingChangeRequest.url
        : undefined,
      failureCheckpoint: null,
      manifest,
      verification,
      providerAudits,
      providerReferences: recordedReferences,
      ...(published ? { publicationCommit: published.headRevision, publicationPolicyHash: repositoryPolicyHash(policy) } : {}),
    });
    return;
  }

  if (!liveWrites) {
    await input.update(job.id, {
      state: "complete",
      message: "Dry-run complete: the configured verification policy completed and provider writes were intentionally skipped.",
      engineId,
      engineSessionId,
      failureCheckpoint: null,
      manifest,
      verification,
      providerAudits,
      providerReferences: recordedReferences,
    });
    return;
  }

  input.assertPolicyCurrent(policy);
  if (policy.publication.changeRequestApprovalRequired) {
    // The approval subject must cover the exact provider operation the
    // station will perform, so the complete canonical request — the
    // provider binding, branches, title, body, and operation key — is
    // recorded before the approval is requested rather than assembled
    // afterwards.
    const providerRequestDigest = sha256Hex(canonicalJson({
      adapterId: policy.scm.adapterId,
      binding: policy.scm,
      branch: worktree.branch,
      baseBranch: policy.defaultBranch,
      title: publicationTitle(job.incident),
      bodyDigest: sha256Hex(buildPullRequestBody({
        incident: job.incident,
        engineSummary,
        manifest: publicationManifest,
        verification: publicationVerification,
        providerReferences: recordedReferences,
      })),
      operationKey: publicationOperationKey,
    }));
    await input.update(job.id, {
      state: "awaiting-publication-approval",
      message: resumingPublication
        ? "Verified publication commit recovered; waiting for approval to resume pull or merge request creation."
        : "Fix verified; waiting for approval to create the pull or merge request.",
      engineId,
      engineSessionId,
      failureCheckpoint: null,
      manifest: publicationManifest,
      verification: publicationVerification,
      providerOperationKey: publicationOperationKey,
      providerRequestDigest,
      providerAudits,
    });
    const approved = await budget.withoutCharging(() => input.awaitApproval(
      job,
      "change-request-publication",
      `Publish the verified ${publicationManifest.files.length}-file change for ${job.incident.title}. ${publicationVerification.summary}`,
      signal,
    ));
    if (!approved) {
      await input.update(job.id, {
        state: "blocked",
        message: "Pull or merge request publication was rejected.",
        manifest: publicationManifest,
        verification: publicationVerification,
        providerAudits,
      });
      return;
    }
  }

  input.assertPolicyCurrent(policy);
  await input.update(job.id, {
    state: "opening-pr",
    message: resumingPublication
      ? "Resuming pull-request creation for the previously recorded publication commit."
      : "Committing the verified change and opening a pull request.",
    manifest: publicationManifest,
    verification: publicationVerification,
  });
  const publicationAuditStartedAt =
    new Date(Date.now() - 1_000).toISOString();
  signal.throwIfAborted();
  const expectedRemoteHead = resumingPublication
    ? job.publicationCommit!
    : await commitVerifiedChange(
        worktree,
        job.incident,
        job.id,
        signal,
      );
  if (!resumingPublication) {
    await input.update(job.id, {
      state: "opening-pr",
      message: "Verified publication commit recorded; opening a pull request.",
      manifest: publicationManifest,
      verification: publicationVerification,
      publicationCommit: expectedRemoteHead,
      publicationPolicyHash: repositoryPolicyHash(policy),
    });
  }
  let pullRequest: ProviderObjectReference | undefined;
  let publicationFailure: unknown;
  try {
    input.assertPolicyCurrent(policy);
    pullRequest = await scm.publishChange({
      incident: job.incident,
      binding: policy.scm,
      branch: worktree.branch,
      baseBranch: policy.defaultBranch,
      title: publicationTitle(job.incident),
      body: buildPullRequestBody({
        incident: job.incident,
        engineSummary,
        manifest: publicationManifest,
        verification: publicationVerification,
        providerReferences: recordedReferences,
      }),
      workingDirectory: worktree.path,
      operationKey: publicationOperationKey,
      signal,
    });
  } catch (error) {
    publicationFailure = error;
    pullRequest = await scm.findOperationReference(
      job.incident,
      policy.scm,
      publicationOperationKey,
      "change-request",
    ).catch(() => undefined);
  }
  const finalReferences = mergeReferences(
    recordedReferences,
    pullRequest ? [pullRequest] : [],
  );
  await input.update(job.id, {
    state: "opening-pr",
    message: "Auditing provider state after publication.",
    failureCheckpoint: {
      ...providerAuditCheckpoint,
      failedAt: new Date().toISOString(),
      detail: "Post-publication provider audit is pending.",
    },
    manifest: publicationManifest,
    verification: publicationVerification,
    publicationCommit: expectedRemoteHead,
    publicationPolicyHash: repositoryPolicyHash(policy),
    providerAudits,
    providerReferences: finalReferences,
  });
  let finalAudits: ProviderWriteAudit[];
  try {
    finalAudits = await input.auditProviders({
      incident: job.incident,
      policy,
      branch: worktree.branch,
      workingDirectory: worktree.path,
      expectedRemoteHead,
      recordedReferences: finalReferences,
      startedAt: publicationAuditStartedAt,
      operatorContinuation: input.operatorContinuation,
    });
  } catch (error) {
    signal.throwIfAborted();
    const failure = publicationFailure ?? error;
    const message = redactCredentials(
      failure instanceof Error ? failure.message : String(failure),
    ).slice(0, 2_000);
    await input.update(job.id, {
      state: "failed",
      message,
      engineId,
      engineSessionId,
      failureCheckpoint: {
        ...providerAuditCheckpoint,
        failedAt: new Date().toISOString(),
        detail: message,
      },
      manifest: publicationManifest,
      verification: publicationVerification,
      publicationCommit: expectedRemoteHead,
      publicationPolicyHash: repositoryPolicyHash(policy),
      providerAudits,
      providerReferences: finalReferences,
    });
    return;
  }
  if (!publicationFailure && !providerAuditsPassed(finalAudits)) {
    const message = providerAuditFailureMessage(finalAudits);
    await input.update(job.id, {
      state: "failed",
      message,
      engineId,
      engineSessionId,
      githubIssueUrl: issue?.adapterId === "github" ? issue.url : undefined,
      pullRequestUrl: pullRequest?.adapterId === "github"
        ? pullRequest.url
        : undefined,
      failureCheckpoint: {
        ...providerAuditCheckpoint,
        failedAt: new Date().toISOString(),
        detail: message,
      },
      manifest: publicationManifest,
      verification: publicationVerification,
      publicationCommit: expectedRemoteHead,
      publicationPolicyHash: repositoryPolicyHash(policy),
      providerAudits: [...providerAudits, ...finalAudits],
      providerReferences: finalReferences,
    });
    return;
  }
  if (publicationFailure || signal.aborted) {
    const message = signal.aborted
      ? pullRequest
        ? "Cancellation arrived after the provider created the review request; the audited request is recorded but no further work ran."
        : "Publication was cancelled and provider state was audited."
      : `Publication failed after provider reconciliation: ${
          publicationFailure instanceof Error
            ? publicationFailure.message
            : "unknown provider error"
        }`;
    await input.update(job.id, {
      state: signal.aborted ? "cancelled" : "failed",
      message,
      engineId,
      engineSessionId,
      githubIssueUrl: issue?.adapterId === "github" ? issue.url : undefined,
      pullRequestUrl: pullRequest?.adapterId === "github"
        ? pullRequest.url
        : undefined,
      failureCheckpoint: signal.aborted
        ? null
        : {
            stage: "publication",
            failedAt: new Date().toISOString(),
            detail: message,
          },
      manifest: publicationManifest,
      verification: publicationVerification,
      publicationCommit: expectedRemoteHead,
      publicationPolicyHash: repositoryPolicyHash(policy),
      providerAudits: [...providerAudits, ...finalAudits],
      providerReferences: finalReferences,
    });
    return;
  }
  await input.update(job.id, {
    state: "complete",
    message: "Verified fix published for review.",
    engineId,
    engineSessionId,
    githubIssueUrl: issue?.adapterId === "github" ? issue.url : undefined,
    pullRequestUrl: pullRequest?.adapterId === "github"
      ? pullRequest.url
      : undefined,
    failureCheckpoint: null,
    manifest: publicationManifest,
    verification: publicationVerification,
    publicationCommit: expectedRemoteHead,
    publicationPolicyHash: repositoryPolicyHash(policy),
    providerAudits: [...providerAudits, ...finalAudits],
    providerReferences: finalReferences,
  });
}
