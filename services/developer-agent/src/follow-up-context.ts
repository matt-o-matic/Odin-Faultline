import type { RepositoryPolicy } from "./config.js";
import { loadRetainedWorktree } from "./worktree.js";
import type { ClaimedJob } from "./worker-support.js";

export async function loadRetainedFollowUpContext(
  job: ClaimedJob,
  policy: RepositoryPolicy,
  worktreeRoot?: string,
) {
  const worktree = await loadRetainedWorktree(
    job.incident,
    policy,
    job.id,
    job.engineWorkspace?.baselineRevision ?? "HEAD",
    worktreeRoot,
  );
  return {
    worktree,
    initialManifest: {
      capturedAt: new Date().toISOString(),
      files: job.manifest?.files ?? [],
      preexistingFiles: job.manifest?.preexistingFiles ?? [],
      diffSummary: job.manifest?.diffSummary ?? "Retained workspace",
    },
    issue: job.providerReferences.find((reference) =>
      reference.kind === "issue" || reference.kind === "work-item"),
    existingChangeRequest: job.providerReferences.find((reference) =>
      reference.kind === "pull-request"
      || reference.kind === "merge-request"),
  };
}
