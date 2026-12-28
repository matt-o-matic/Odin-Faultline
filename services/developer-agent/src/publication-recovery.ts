import type {
  Incident,
  InvestigationJob,
  JobUpdate,
  ProviderAdapter,
  ProviderObjectReference,
  ProviderWriteAudit,
  WorktreeManifest,
} from "@faultline/contracts";
import type { RepositoryPolicy } from "./config.js";
import {
  buildPullRequestBody,
  publicationTitle,
} from "./publication.js";
import type { PreparedWorktree } from "./worktree.js";
import { captureWorktreeManifest } from "./verification.js";
import { providerAuditFailureMessage, repositoryPolicyHash } from "./worker-helpers.js";

type RecoverableJob = InvestigationJob & { incident: Incident };

interface AuditRequest {
  incident: Incident;
  policy: RepositoryPolicy;
  branch: string;
  workingDirectory: string;
  expectedRemoteHead?: string;
  startedAt?: string;
  recordedReferences: ProviderObjectReference[];
}

/**
 * Changes relative to the worktree head, which is what a recorded
 * publication commit must be compared against. Absent when the job has
 * no publication commit, so callers can leave the baseline manifest in
 * charge.
 */
export async function manifestSinceHead(
  job: Pick<InvestigationJob, "publicationCommit">,
  worktree: PreparedWorktree,
): Promise<WorktreeManifest | undefined> {
  if (!job.publicationCommit) return undefined;
  return captureWorktreeManifest(
    worktree.path,
    worktree.headRevision ?? worktree.baselineRevision,
  );
}

/** A recorded publication can be resumed and nothing was committed or left dirty on top of it. */
export async function recoverableAtHead(
  job: InvestigationJob,
  policy: RepositoryPolicy,
  worktree: PreparedWorktree,
): Promise<boolean> {
  if (!recoverablePublication(job, policy, worktree)) return false;
  const changes = await manifestSinceHead(job, worktree);
  return changes !== undefined && changes.files.length === 0;
}

export function recoverablePublication(
  job: InvestigationJob,
  policy: RepositoryPolicy,
  worktree: PreparedWorktree,
): boolean {
  // The published commit must be the branch head. The baseline is the fork
  // point and sits below it once the run has committed anything.
  return job.publicationCommit === (worktree.headRevision ?? worktree.baselineRevision)
    && job.publicationPolicyHash === repositoryPolicyHash(policy)
    && Boolean(job.manifest?.files.length)
    && job.verification?.passed === true
    && Boolean(job.engineSummary?.trim());
}

export async function resumeRecordedPublication(input: {
  job: RecoverableJob;
  policy: RepositoryPolicy;
  worktree: PreparedWorktree;
  issue?: ProviderObjectReference;
  existingChangeRequest?: ProviderObjectReference;
  scm: ProviderAdapter;
  signal: AbortSignal;
  update(update: JobUpdate): Promise<void>;
  awaitApproval(summary: string, signal: AbortSignal): Promise<boolean>;
  auditProviders(request: AuditRequest): Promise<ProviderWriteAudit[]>;
  assertPolicyCurrent(): void;
}): Promise<void> {
  const {
    job,
    policy,
    worktree,
    issue,
    scm,
    signal,
  } = input;
  const publicationCommit = job.publicationCommit!;
  const publicationPolicyHash = job.publicationPolicyHash!;
  const manifest = job.manifest!;
  const verification = job.verification!;
  const operationKey = `${job.id}:change-request`;
  const published = await scm.findPublishedChange?.({
    incident: job.incident, binding: policy.scm, branch: worktree.branch,
    baseBranch: policy.defaultBranch, workingDirectory: worktree.path, signal,
  });
  const existingChangeRequest = published?.reference ?? input.existingChangeRequest;
  const recordedReferences = mergeReferences(
    job.providerReferences,
    issue ? [issue] : [],
    existingChangeRequest ? [existingChangeRequest] : [],
  );

  await input.update({
    state: "running-engine",
    message: "Recovering a durably recorded verified publication without rerunning the execution engine.",
    engineId: job.engineId,
    engineSessionId: job.engineSessionId,
    engineSummary: job.engineSummary,
    manifest,
    verification,
    publicationCommit,
    publicationPolicyHash,
    providerReferences: recordedReferences,
  });
  await input.update({
    state: "verifying",
    message: "Revalidating the recorded publication commit and provider state.",
    engineId: job.engineId,
    engineSessionId: job.engineSessionId,
    engineSummary: job.engineSummary,
    manifest,
    verification,
    publicationCommit,
    publicationPolicyHash,
  });
  let providerAudits = normalizeRecoveryAudits(
    await input.auditProviders({
      incident: job.incident,
      policy,
      branch: worktree.branch,
      workingDirectory: worktree.path,
      expectedRemoteHead: publicationCommit,
      recordedReferences,
      startedAt: new Date(Date.now() - 1_000).toISOString(),
    }),
  );
  if (!providerAuditsPassed(providerAudits)) {
    await input.update({
      state: "failed",
      message: providerAuditFailureMessage(providerAudits),
      manifest,
      verification,
      publicationCommit,
      publicationPolicyHash,
      providerAudits,
      providerReferences: recordedReferences,
    });
    return;
  }
  input.assertPolicyCurrent();
  signal.throwIfAborted();

  if (existingChangeRequest) {
    await input.update({
      state: "complete",
      message: "The existing review request was reconciled from the durably recorded verified publication.",
      engineId: job.engineId,
      engineSessionId: job.engineSessionId,
      engineSummary: job.engineSummary,
      githubIssueUrl: issue?.adapterId === "github" ? issue.url : undefined,
      pullRequestUrl: existingChangeRequest.adapterId === "github"
        ? existingChangeRequest.url
        : undefined,
      manifest,
      verification,
      publicationCommit,
      publicationPolicyHash,
      providerAudits,
      providerReferences: recordedReferences,
    });
    return;
  }

  if (policy.publication.changeRequestApprovalRequired) {
    await input.update({
      state: "awaiting-publication-approval",
      message: "Verified publication commit recovered; waiting for approval to resume pull or merge request creation.",
      engineId: job.engineId,
      engineSessionId: job.engineSessionId,
      engineSummary: job.engineSummary,
      manifest,
      verification,
      publicationCommit,
      publicationPolicyHash,
      providerAudits,
    });
    const approved = await input.awaitApproval(
      `Publish the verified ${manifest.files.length}-file change for ${job.incident.title}. ${verification.summary}`,
      signal,
    );
    if (!approved) {
      await input.update({
        state: "blocked",
        message: "Pull or merge request publication was rejected.",
        manifest,
        verification,
        publicationCommit,
        publicationPolicyHash,
        providerAudits,
      });
      return;
    }
  }

  input.assertPolicyCurrent();
  await input.update({
    state: "opening-pr",
    message: "Resuming pull-request creation for the previously recorded publication commit.",
    engineId: job.engineId,
    engineSessionId: job.engineSessionId,
    engineSummary: job.engineSummary,
    manifest,
    verification,
    publicationCommit,
    publicationPolicyHash,
  });
  const auditStartedAt = new Date(Date.now() - 1_000).toISOString();
  signal.throwIfAborted();
  let pullRequest: ProviderObjectReference | undefined;
  let publicationFailure: unknown;
  try {
    input.assertPolicyCurrent();
    pullRequest = await scm.publishChange({
      incident: job.incident,
      binding: policy.scm,
      branch: worktree.branch,
      baseBranch: policy.defaultBranch,
      title: publicationTitle(job.incident),
      body: buildPullRequestBody({
        incident: job.incident,
        engineSummary: job.engineSummary!,
        manifest,
        verification,
        providerReferences: recordedReferences,
      }),
      workingDirectory: worktree.path,
      operationKey,
      signal,
    });
  } catch (error) {
    publicationFailure = error;
    pullRequest = await scm.findOperationReference(
      job.incident,
      policy.scm,
      operationKey,
      "change-request",
    ).catch(() => undefined);
  }
  const finalReferences = mergeReferences(
    recordedReferences,
    pullRequest ? [pullRequest] : [],
  );
  const finalAudits = await input.auditProviders({
    incident: job.incident,
    policy,
    branch: worktree.branch,
    workingDirectory: worktree.path,
    expectedRemoteHead: publicationCommit,
    recordedReferences: finalReferences,
    startedAt: auditStartedAt,
  }).catch((error) => { throw publicationFailure ?? error; });
  providerAudits = [...providerAudits, ...finalAudits];
  if (!publicationFailure && !providerAuditsPassed(finalAudits)) {
    await input.update({
      state: "failed",
      message: providerAuditFailureMessage(finalAudits),
      manifest,
      verification,
      publicationCommit,
      publicationPolicyHash,
      providerAudits,
      providerReferences: finalReferences,
    });
    return;
  }
  if (publicationFailure || signal.aborted) {
    await input.update({
      state: signal.aborted ? "cancelled" : "failed",
      message: signal.aborted
        ? pullRequest
          ? "Cancellation arrived after the provider created the review request; the audited request is recorded."
          : "Publication was cancelled and provider state was audited."
        : `Publication failed after provider reconciliation: ${publicationFailure instanceof Error ? publicationFailure.message : "unknown provider error"}`,
      engineId: job.engineId,
      engineSessionId: job.engineSessionId,
      engineSummary: job.engineSummary,
      githubIssueUrl: issue?.adapterId === "github" ? issue.url : undefined,
      pullRequestUrl: pullRequest?.adapterId === "github"
        ? pullRequest.url
        : undefined,
      manifest,
      verification,
      publicationCommit,
      publicationPolicyHash,
      providerAudits,
      providerReferences: finalReferences,
    });
    return;
  }
  await input.update({
    state: "complete",
    message: "Verified fix published for review from the durably recorded publication.",
    engineId: job.engineId,
    engineSessionId: job.engineSessionId,
    engineSummary: job.engineSummary,
    githubIssueUrl: issue?.adapterId === "github" ? issue.url : undefined,
    pullRequestUrl: pullRequest?.adapterId === "github"
      ? pullRequest.url
      : undefined,
    manifest,
    verification,
    publicationCommit,
    publicationPolicyHash,
    providerAudits,
    providerReferences: finalReferences,
  });
}

function normalizeRecoveryAudits(
  audits: ProviderWriteAudit[],
): ProviderWriteAudit[] {
  return audits.map((audit) =>
    !audit.passed
    && audit.remoteHead === undefined
    && audit.unexplainedReferences.length === 0
    && audit.unexplainedCommits.length === 1
    && audit.unexplainedCommits[0] === "missing-remote-head"
      ? { ...audit, passed: true, unexplainedCommits: [] }
      : audit);
}

function providerAuditsPassed(audits: ProviderWriteAudit[]): boolean {
  return audits.every((audit) => audit.passed);
}

function mergeReferences(
  ...groups: ProviderObjectReference[][]
): ProviderObjectReference[] {
  const merged = new Map<string, ProviderObjectReference>();
  for (const reference of groups.flat()) {
    merged.set(
      `${reference.adapterId}:${reference.kind}:${reference.externalId}`,
      reference,
    );
  }
  return [...merged.values()];
}
