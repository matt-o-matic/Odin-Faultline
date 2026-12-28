import type { ArtifactCategory } from "@faultline/contracts";

export type ArtifactDeletionState = "queued" | "leased" | "retry_wait" | "completed";

export interface ArtifactDeletionJob {
  id: string;
  organizationId: string;
  artifactId: string;
  category: ArtifactCategory;
  objectKey?: string;
  state: ArtifactDeletionState;
  attempts: number;
  createdAt: string;
  updatedAt: string;
  nextAttemptAt?: string;
  claimToken?: string;
  leaseExpiresAt?: string;
  completedAt?: string;
  failureCode?: "object-delete-failed";
}

export interface ClaimedArtifactDeletion {
  id: string;
  organizationId: string;
  artifactId: string;
  category: ArtifactCategory;
  objectKey: string;
  claimToken: string;
  attempts: number;
}

export function normalizeArtifactDeletionJobs(value: unknown): ArtifactDeletionJob[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((candidate) => {
    if (!isRecord(candidate)
      || !string(candidate.id)?.startsWith("del_")
      || !string(candidate.organizationId)
      || !string(candidate.artifactId)?.startsWith("art_")
      || !artifactCategory(candidate.category)
      || !deletionState(candidate.state)
      || !integer(candidate.attempts)
      || !timestamp(candidate.createdAt)
      || !timestamp(candidate.updatedAt)
      || (candidate.objectKey !== undefined && !string(candidate.objectKey))
      || (candidate.nextAttemptAt !== undefined && !timestamp(candidate.nextAttemptAt))
      || (candidate.claimToken !== undefined && !string(candidate.claimToken))
      || (candidate.leaseExpiresAt !== undefined && !timestamp(candidate.leaseExpiresAt))
      || (candidate.completedAt !== undefined && !timestamp(candidate.completedAt))
      || (candidate.failureCode !== undefined && candidate.failureCode !== "object-delete-failed")) {
      return [];
    }
    return [{
      id: candidate.id,
      organizationId: candidate.organizationId,
      artifactId: candidate.artifactId,
      category: candidate.category,
      ...(candidate.objectKey !== undefined ? { objectKey: candidate.objectKey } : {}),
      state: candidate.state,
      attempts: candidate.attempts,
      createdAt: candidate.createdAt,
      updatedAt: candidate.updatedAt,
      ...(candidate.nextAttemptAt !== undefined ? { nextAttemptAt: candidate.nextAttemptAt } : {}),
      ...(candidate.claimToken !== undefined ? { claimToken: candidate.claimToken } : {}),
      ...(candidate.leaseExpiresAt !== undefined ? { leaseExpiresAt: candidate.leaseExpiresAt } : {}),
      ...(candidate.completedAt !== undefined ? { completedAt: candidate.completedAt } : {}),
      ...(candidate.failureCode !== undefined ? { failureCode: candidate.failureCode } : {}),
    }];
  });
}

const artifactCategories = new Set<ArtifactCategory>([
  "raw-log",
  "normalized-event",
  "classifier-detail",
  "command-attempt",
  "engine-event-stream",
  "engine-limit-snapshot",
  "engine-consumption",
  "t3-transcript",
  "t3-orchestration-events",
  "t3-session-rollup",
  "diff",
  "patch",
  "worktree-manifest",
  "verification-output",
  "email-attachment",
  "email-decoded-evidence",
  "operator-attachment",
]);

const deletionStates = new Set<ArtifactDeletionState>([
  "queued",
  "leased",
  "retry_wait",
  "completed",
]);

function artifactCategory(value: unknown): value is ArtifactCategory {
  return typeof value === "string" && artifactCategories.has(value as ArtifactCategory);
}

function deletionState(value: unknown): value is ArtifactDeletionState {
  return typeof value === "string" && deletionStates.has(value as ArtifactDeletionState);
}

function timestamp(value: unknown): value is string {
  return typeof value === "string" && Number.isFinite(Date.parse(value));
}

function integer(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

function string(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function isRecord(value: unknown): value is Record<string, any> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
