import { redactCredentials, type InvestigationJob, type JobUpdate, type ProviderWriteAudit, type RepositoryPolicy, type WorktreeManifest } from "@faultline/contracts";
import { mergeRouteEvents, type EngineExecution } from "./engine-execution.js";
import { commitVerifiedChange } from "./publication.js";
import { runCommand } from "./process.js";
import { t3LineageUpdate } from "./t3-worker-support.js";
import { retainedEngineWorkspace, type BrokerRequest, type ClaimedJob } from "./worker-support.js";
import { uploadWorkerEvidence } from "./worker-t3-archive.js";
import type { PreparedWorktree } from "./worktree.js";

export async function completePublishedFollowUp(input: {
  job: ClaimedJob;
  policy: RepositoryPolicy;
  worktree: PreparedWorktree;
  execution: EngineExecution;
  manifest: WorktreeManifest;
  patch: string;
  workerId: string;
  retainedAt: string;
  pauseAfterTurn: boolean;
  signal: AbortSignal;
  brokerRequest: BrokerRequest;
  assertPolicyCurrent(): void;
  auditProviders(expectedRemoteHead?: string): Promise<ProviderWriteAudit[]>;
  update(update: JobUpdate): Promise<InvestigationJob | undefined>;
}): Promise<void> {
  const { job, policy, worktree, execution, manifest, signal } = input;
  const reference = job.providerReferences.find(reference =>
    reference.organizationId === job.organizationId
    && reference.adapterId === policy.scm.adapterId
    && (reference.kind === "pull-request" || reference.kind === "merge-request")
    && reference.status.toUpperCase() === "OPEN");
  if (!reference) throw new Error("An open review request is required for a publication follow-up.");
  const liveWrites = policy.publication.mode === "live";
  const update: JobUpdate = {
    state: "running-engine",
    message: "Follow-up finished; updating the existing review branch. Full verification is available manually.",
    engineId: execution.adapterId,
    engineSessionId: execution.result.sessionId,
    engineSessionResumable: execution.sessionResumable,
    engineSummary: redactCredentials(execution.result.finalResponse).slice(0, 20_000),
    engineRoutes: mergeRouteEvents(job.engineRoutes, execution),
    engineWorkspace: retainedEngineWorkspace(input.workerId, input.retainedAt, worktree.baselineRevision),
    pendingEngineFollowUp: null,
    manifest,
    ...t3LineageUpdate(execution.result),
  };
  const current = await input.update(update);
  if (input.pauseAfterTurn || current?.control === "operator"
    || current?.t3Automation?.mode === "paused" || current?.t3Automation?.mode === "pause-after-turn") {
    await input.update({ ...update, state: "awaiting-operator-submission",
      message: "Follow-up finished under operator control. Full verification and submission are manual.",
      ...(current?.t3Automation ? { t3Automation: { ...current.t3Automation, mode: "paused" } } : {}),
    });
    return;
  }
  input.assertPolicyCurrent();
  signal.throwIfAborted();
  let publicationCommit: string | undefined;
  const beforeAudits = await input.auditProviders();
  if (beforeAudits.some(audit => !audit.passed)) throw new Error("Provider audit failed before updating the review branch.");
  if (liveWrites) {
    publicationCommit = await commitVerifiedChange(worktree, job.incident, job.id, signal);
    input.assertPolicyCurrent();
    await runCommand("git", ["push", "--set-upstream", "origin", `HEAD:refs/heads/${worktree.branch}`], {
      cwd: worktree.path, signal, timeoutMs: 300_000,
    });
  }
  const providerAudits = await input.auditProviders(publicationCommit);
  if (providerAudits.some(audit => !audit.passed)) throw new Error("Provider audit failed after updating the review branch.");
  await uploadWorkerEvidence({
    brokerRequest: input.brokerRequest, job, manifest: JSON.stringify(manifest, null, 2), patch: input.patch,
    verificationOutput: JSON.stringify({ status: "not-run", reason: "Post-publication follow-up; full verification is manual." }),
    result: execution.result, engineId: execution.adapterId, update: input.update,
  }).catch(() => undefined);
  await input.update({
    ...update,
    state: "complete",
    message: liveWrites
      ? "Follow-up pushed to the existing PR. Full verification was not run; use Run verification when needed."
      : "Dry-run follow-up complete. Full verification was not run and provider writes were skipped.",
    failureCheckpoint: null,
    publicationCommit,
    providerAudits,
    providerReferences: job.providerReferences,
    pullRequestUrl: reference.adapterId === "github" ? reference.url : undefined,
  });
}
