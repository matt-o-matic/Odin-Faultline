import type { InvestigationJob } from "@faultline/contracts";
import type { BrokerData } from "./store-data.js";

export type HubRun = InvestigationJob & {
  lastActivityAt?: string;
  lastActivityLabel?: string;
};

function activity(job: HubRun, data: BrokerData): Array<[string, string, string?]> {
  const latest = job.engineActivity?.filter((event) => event.kind !== "status")
    .sort((left, right) => Date.parse(right.occurredAt) - Date.parse(left.occurredAt) || right.id.localeCompare(left.id))[0];
  return [
    [`Run ${job.state.replaceAll("-", " ")}`, JSON.stringify(job.state)],
    ["Engine activity", JSON.stringify(latest ?? null), latest?.occurredAt],
    ["Engine session started", JSON.stringify(job.engineSessionId ?? job.codexThreadId ?? job.t3ThreadId ?? null)],
    ["Verification updated", JSON.stringify([job.verification, job.verificationAttempts])],
    ["Publication updated", JSON.stringify([job.providerReferences, job.publicationCommit, job.providerAudits])],
    ["Decision recorded", JSON.stringify([
      job.duplicateResolution,
      data.approvals.filter((approval) => approval.jobId === job.id && approval.organizationId === job.organizationId)
        .map((approval) => [approval.id, approval.status, approval.decidedAt]),
    ])],
    ["Run instructions changed", JSON.stringify([
      job.pendingEngineFollowUp, job.pendingVerificationResume, job.pendingOperatorSubmission,
      job.control ?? "automatic", job.cancellationRequestedAt, job.t3Automation?.mode ?? "enabled",
    ])],
  ];
}

// Keep operational timestamps intact. Only the Hub owns the activity clock.
export function withRunActivity<T>(data: BrokerData, operation: (data: BrokerData) => T): T {
  const before = new Map(data.jobs.map((job) => [`${job.organizationId}:${job.id}`, {
    serialized: JSON.stringify(job),
    activity: activity(job, data),
    at: job.lastActivityAt ?? job.updatedAt,
    label: job.lastActivityLabel,
  }]));
  const result = operation(data);
  for (const job of data.jobs) {
    const prior = before.get(`${job.organizationId}:${job.id}`);
    if (!prior) {
      job.lastActivityAt ??= job.createdAt;
      job.lastActivityLabel ??= "Run created";
      continue;
    }
    if (JSON.stringify(job) === prior.serialized) continue;
    const next = activity(job, data);
    const changed = next.find((entry, index) => entry[1] !== prior.activity[index]?.[1]);
    const at = changed ? new Date(changed[2] ?? Date.now()).toISOString() : prior.at;
    job.lastActivityAt = at > prior.at ? at : prior.at;
    job.lastActivityLabel = changed && at >= prior.at ? changed[0] : prior.label;
  }
  return result;
}
