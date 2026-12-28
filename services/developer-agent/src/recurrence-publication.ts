import {
  redactCredentials,
  type JobUpdate,
  type ProviderAdapter,
  type ProviderBinding,
  type ProviderObjectReference,
} from "@faultline/contracts";
import { sha256Hex } from "./worker-support.js";
import type { ClaimedJob } from "./worker-support.js";

export interface RecurrencePublicationResult {
  issue: ProviderObjectReference;
  publication: NonNullable<ClaimedJob["recurrenceComment"]>;
}

export async function handleRecurrenceReopen(input: {
  job: ClaimedJob;
  tracker: ProviderAdapter;
  binding: ProviderBinding;
  followUp: boolean;
  issue?: ProviderObjectReference;
  update: (update: JobUpdate) => Promise<unknown>;
}): Promise<{ parked: boolean; issue?: ProviderObjectReference }> {
  const { job, tracker, binding, followUp, update } = input;
  const reference = job.duplicateResolution?.selectedReference;
  if (
    followUp
    || job.duplicateResolution?.decision !== "reopen"
    || !reference
    || input.issue
  ) return { parked: false };
  if (!tracker.reopenIssue) {
    await update({
      state: "awaiting-recurrence-decision",
      message: `${tracker.id} on this station cannot reopen the matched tracker item; continue with a new one.`,
      recurrenceContext: {
        reference,
        canReopen: false,
        detectedAt: new Date().toISOString(),
      },
      duplicateCandidates: [reference],
    });
    return { parked: true };
  }
  const recurrence = await reopenAndPublishRecurrence({
    job,
    tracker,
    binding,
    reference,
  });
  await update({
    state: "preparing-worktree",
    message: recurrence.publication.status === "failed"
      ? "Resolved tracker item reopened; recurrence comment failed without blocking the investigation."
      : "Resolved tracker item reopened; preparing a fresh investigation.",
    recurrenceComment: recurrence.publication,
    githubIssueUrl: recurrence.issue.url,
    providerReferences: [recurrence.issue],
  });
  return { parked: false, issue: recurrence.issue };
}

export async function reopenAndPublishRecurrence(input: {
  job: ClaimedJob;
  tracker: ProviderAdapter;
  binding: ProviderBinding;
  reference: ProviderObjectReference;
}): Promise<RecurrencePublicationResult> {
  const { job, tracker, binding, reference } = input;
  if (!tracker.reopenIssue) {
    throw new Error(`${tracker.id} does not support reopening tracker items.`);
  }
  const body = recurrenceCommentBody(job);
  const issue = await tracker.reopenIssue({
    incident: job.incident,
    binding,
    reference,
    operationKey: `${job.id}:recurrence`,
  });
  const attempts = (job.recurrenceComment?.attempts ?? 0) + 1;
  const lastAttemptAt = new Date().toISOString();
  const contentSha256 = sha256Hex(body);
  if (!tracker.upsertIssueComment) {
    return {
      issue,
      publication: {
        status: "skipped",
        attempts,
        contentSha256,
        lastAttemptAt,
        failure: `${tracker.id} does not support recurrence comments.`,
      },
    };
  }
  try {
    const comment = await tracker.upsertIssueComment({
      incident: job.incident,
      binding,
      reference: issue,
      operationKey: `${job.id}:recurrence`,
      body,
    });
    return {
      issue,
      publication: {
        status: "synchronized",
        attempts,
        contentSha256,
        comment,
        lastAttemptAt,
        synchronizedAt: new Date().toISOString(),
      },
    };
  } catch (error) {
    return {
      issue,
      publication: {
        status: "failed",
        attempts,
        contentSha256,
        lastAttemptAt,
        failure: redactCredentials(
          error instanceof Error ? error.message : String(error),
        ).slice(0, 2_000),
      },
    };
  }
}

function recurrenceCommentBody(job: ClaimedJob): string {
  return [
    "## Faultline recurrence",
    "",
    "This issue was reopened because the monitored failure occurred again.",
    "",
    `- Faultline Run: ${job.portalRunUrl
      ? `[${job.id}](${job.portalRunUrl})`
      : job.id}`,
    `- Incident: ${job.incident.title}`,
    `- Observed: ${job.incident.lastSeenAt}`,
    "",
    "A fresh investigation has been started. Its consolidated root cause and actions will be maintained in a separate comment on this issue.",
  ].join("\n");
}
