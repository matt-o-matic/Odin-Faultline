import type { ArtifactStorage } from "./artifact-storage.js";
import type { BrokerStore } from "./store.js";

export interface ArtifactRetentionFailure {
  organizationId: string;
  deletionJobId: string;
  failureCode: "object-delete-failed";
}

export interface ArtifactRetentionResult {
  claimed: number;
  completed: number;
  failed: number;
  failures: ArtifactRetentionFailure[];
}

export async function processArtifactRetention(
  store: Pick<
    BrokerStore,
    "claimArtifactDeletionJobs" | "completeArtifactDeletion" | "failArtifactDeletion"
  >,
  storage: Pick<ArtifactStorage, "delete">,
  workerId: string,
  options: { batchSize?: number; maximumBatches?: number } = {},
): Promise<ArtifactRetentionResult> {
  const batchSize = Math.max(1, Math.min(100, Math.trunc(options.batchSize ?? 25)));
  const maximumBatches = Math.max(1, Math.min(100, Math.trunc(options.maximumBatches ?? 10)));
  const result: ArtifactRetentionResult = {
    claimed: 0,
    completed: 0,
    failed: 0,
    failures: [],
  };
  for (let batch = 0; batch < maximumBatches; batch += 1) {
    const claims = await store.claimArtifactDeletionJobs(workerId, batchSize);
    if (!claims.length) break;
    result.claimed += claims.length;
    for (const claim of claims) {
      try {
        await storage.delete(claim.objectKey);
        if (await store.completeArtifactDeletion(
          claim.organizationId,
          claim.id,
          claim.claimToken,
        )) result.completed += 1;
      } catch {
        if (await store.failArtifactDeletion(
          claim.organizationId,
          claim.id,
          claim.claimToken,
        )) result.failed += 1;
        result.failures.push({
          organizationId: claim.organizationId,
          deletionJobId: claim.id,
          failureCode: "object-delete-failed",
        });
      }
    }
    if (claims.length < batchSize) break;
  }
  return result;
}
