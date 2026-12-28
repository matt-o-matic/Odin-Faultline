import type {
  DuplicateSearchResult,
  JobUpdate,
  ProviderObjectReference,
} from "@faultline/contracts";
import type { ClaimedJob } from "./worker-support.js";

export function resolutionAllowsInvestigation(
  resolution: ClaimedJob["duplicateResolution"],
  reference: ProviderObjectReference,
): boolean {
  if (resolution?.decision === "novel") return true;
  if (!resolution
    || !["reopen", "new-issue"].includes(resolution.decision)
    || !resolution.selectedReference) return false;
  const selected = resolution.selectedReference;
  return selected.organizationId === reference.organizationId
    && selected.adapterId === reference.adapterId
    && selected.kind === reference.kind
    && selected.externalId === reference.externalId
    && selected.url === reference.url;
}

export function isResolvedGitHubIssue(
  reference: ProviderObjectReference,
): boolean {
  return reference.adapterId === "github"
    && reference.kind === "issue"
    && reference.status.toUpperCase() === "CLOSED";
}

/**
 * The pre-engine duplicate gate: given the tracker search outcome,
 * returns the job update that parks or retires the run, or undefined
 * when the investigation should proceed. A confident match that is our
 * own earlier issue or was already reviewed by the operator proceeds; a
 * resolved match parks as a durable recurrence decision (reopen offered
 * only where the provider supports it); an open match retires the run
 * as a duplicate; unreviewed possible matches park for legacy review.
 */
export function duplicateGateUpdate(
  duplicate: DuplicateSearchResult,
  resolution: ClaimedJob["duplicateResolution"],
  issue: ProviderObjectReference | undefined,
  trackerCanReopen: boolean,
  semanticClustering = false,
): JobUpdate | undefined {
  if (duplicate.outcome === "confident") {
    if (issue?.url === duplicate.reference.url) {
      // The issue created by an earlier attempt of this same durable
      // operation is not an unrelated duplicate.
      return undefined;
    }
    if (resolutionAllowsInvestigation(resolution, duplicate.reference)) {
      // The operator already reviewed this resolved tracker item and
      // chose how the recurrence should be investigated.
      return undefined;
    }
    if (isResolvedReference(duplicate.reference)) {
      const canReopen = isResolvedGitHubIssue(duplicate.reference)
        && trackerCanReopen;
      return {
        state: "awaiting-recurrence-decision",
        message: canReopen
          ? "This failure matches a resolved tracker item. Reopen it or start a new one."
          : "This failure matches a resolved tracker item. The provider cannot reopen it; continue with a new one.",
        recurrenceContext: {
          reference: duplicate.reference,
          canReopen,
          rationale: duplicate.rationale,
          detectedAt: new Date().toISOString(),
        },
        duplicateCandidates: [duplicate.reference],
      };
    }
    return {
      state: "duplicate",
      message: `Matched an existing ${duplicate.reference.status.toLowerCase()} tracker item with ${Math.round(duplicate.confidence * 100)}% confidence.`,
      githubIssueUrl: duplicate.reference.adapterId === "github"
        ? duplicate.reference.url
        : undefined,
    };
  }
  if (duplicate.outcome === "possible") {
    // With semantic clustering on, incident-level classification owns
    // duplicate suspicion; nothing new enters the legacy
    // possible-duplicate review, and only the exact-marker confident
    // gate above still stops a run.
    if (semanticClustering) return undefined;
    const reviewed = resolution?.decision === "novel"
      || duplicate.candidates.some((candidate) =>
        resolutionAllowsInvestigation(resolution, candidate));
    if (!reviewed) {
      return {
        state: "possible-duplicate",
        message: `Possible duplicate requires user review before engine work: ${duplicate.candidates.map((candidate) => candidate.url).join(", ")}`,
        duplicateCandidates: duplicate.candidates,
      };
    }
  }
  return undefined;
}

const RESOLVED_REFERENCE_STATUSES = new Set([
  "CLOSED",
  "DONE",
  "RESOLVED",
  "MERGED",
  "COMPLETE",
  "COMPLETED",
]);

/**
 * Whether a matched tracker item is in a resolved state on any
 * provider. Jira statuses are workflow names, so this matches the
 * common terminal names rather than a provider enum.
 */
export function isResolvedReference(
  reference: ProviderObjectReference,
): boolean {
  return RESOLVED_REFERENCE_STATUSES.has(
    reference.status.trim().toUpperCase(),
  );
}
