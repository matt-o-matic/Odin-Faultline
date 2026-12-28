import {
  mergeRunCost,
  mergeRunFollowUps,
  mergeT3Usage,
  type InvestigationJob,
  type JobUpdate,
  type T3SessionReference,
} from "@faultline/contracts";
import type { BrokerData } from "./store-data.js";

export function applyConversationJobUpdate(
  job: InvestigationJob,
  update: JobUpdate,
  data?: BrokerData,
): void {
  job.codexThreadId = update.codexThreadId ?? job.codexThreadId;
  job.engineId = update.engineId ?? job.engineId;
  job.engineSessionId =
    update.engineSessionId ?? update.codexThreadId ?? job.engineSessionId;
  job.engineSessionResumable =
    update.engineSessionResumable ?? job.engineSessionResumable;
  job.engineSummary = update.engineSummary ?? job.engineSummary;
  job.engineActivity = update.engineActivity ?? job.engineActivity;
  job.engineRoutes = update.engineRoutes ?? job.engineRoutes;
  job.engineFailure = update.engineFailure ?? job.engineFailure;
  job.t3Environment = update.t3Environment ?? job.t3Environment;
  job.t3Project = update.t3Project ?? job.t3Project;
  job.t3ThreadId = update.t3ThreadId ?? job.t3ThreadId;
  job.t3EventCursor = update.t3EventCursor ?? job.t3EventCursor;
  if (update.t3Automation) job.t3Automation = update.t3Automation;
  if (update.t3EventCursor !== undefined && !update.t3Automation) {
    job.t3Automation = {
      mode: job.t3Automation?.mode ?? "enabled",
      ...(job.t3Automation?.requestedBy
        ? { requestedBy: job.t3Automation.requestedBy }
        : {}),
      ...(job.t3Automation?.requestedAt
        ? { requestedAt: job.t3Automation.requestedAt }
        : {}),
      ...(job.t3Automation?.reason
        ? { reason: job.t3Automation.reason }
        : {}),
      cursor: Math.max(job.t3Automation?.cursor ?? 0, update.t3EventCursor),
      gapDetected: job.t3Automation?.gapDetected
        ?? update.t3Sessions?.some((session) => session.gapDetected)
        ?? false,
      ...(update.t3Sessions?.find((session) => session.snapshotResetReason)
        ? { snapshotResetReason: "upstream-snapshot-with-replay-cursor" as const }
        : job.t3Automation?.snapshotResetReason
          ? { snapshotResetReason: job.t3Automation.snapshotResetReason }
          : {}),
      lastSyncedAt: job.updatedAt,
    };
  }
  if (update.t3Sessions) {
    const activeSessionId = [...update.t3Sessions]
      .reverse()
      .find((session) => session.active)?.sessionId;
    const sessions = update.t3Sessions.map((session) => withKnownUsage(
      activeSessionId ? { ...session, active: session.sessionId === activeSessionId } : session,
      job, data,
    ));
    const cost = mergeRunCost(job.cost, sessions);
    if (cost) job.cost = cost;
    const knownSessions = data?.t3SessionRecords.filter((record) =>
      record.organizationId === job.organizationId && record.jobId === job.id).map((record) => record.session) ?? [];
    job.followUps = mergeRunFollowUps({ ...job, t3Sessions: [...knownSessions, ...(job.t3Sessions ?? []), ...sessions] },
      sessions.map((session) => ({ sessionId: session.sessionId, adapterId: session.adapterId,
        ...(session.promptCount ?? { status: "unavailable" as const, observedAt: new Date().toISOString() }) })));
    job.t3Sessions = sessions.length
      ? [sessions.at(-1)!]
      : job.t3Sessions;
    if (data) {
      if (activeSessionId) {
        for (const record of data.t3SessionRecords) {
          if (record.organizationId === job.organizationId && record.jobId === job.id) {
            record.session = { ...record.session, active: false };
            record.updatedAt = job.updatedAt;
          }
        }
      }
      for (const session of sessions) {
        const existing = data.t3SessionRecords.find((record) =>
          record.organizationId === job.organizationId
          && record.jobId === job.id
          && record.session.sessionId === session.sessionId);
        if (existing) {
          existing.session = session;
          existing.updatedAt = job.updatedAt;
        } else {
          data.t3SessionRecords.push({
            organizationId: job.organizationId,
            jobId: job.id,
            session,
            createdAt: session.startedAt,
            updatedAt: job.updatedAt,
          });
        }
      }
    }
    if (update.t3Sessions.some((session) => session.gapDetected)) {
      job.t3Automation = {
        mode: job.t3Automation?.mode ?? "enabled",
        ...(job.t3Automation?.requestedBy ? { requestedBy: job.t3Automation.requestedBy } : {}),
        ...(job.t3Automation?.requestedAt ? { requestedAt: job.t3Automation.requestedAt } : {}),
        ...(job.t3Automation?.reason ? { reason: job.t3Automation.reason } : {}),
        cursor: job.t3EventCursor ?? job.t3Automation?.cursor ?? 0,
        gapDetected: true,
        ...(update.t3Sessions.find((session) => session.snapshotResetReason)
          ? { snapshotResetReason: "upstream-snapshot-with-replay-cursor" as const }
          : {}),
        lastSyncedAt: job.updatedAt,
      };
    }
  }
  if (update.t3ArchivePending !== undefined) {
    job.t3ArchivePending = update.t3ArchivePending;
  }
  if (update.engineWorkspace) {
    const previous = job.engineWorkspace;
    const sameWorkspace = previous?.status === "retained"
      && update.engineWorkspace.status === "retained"
      && previous.stationId === update.engineWorkspace.stationId
      && previous.retainedAt === update.engineWorkspace.retainedAt
      && previous.baselineRevision === update.engineWorkspace.baselineRevision;
    job.engineWorkspace = {
      ...(sameWorkspace && previous.diskUsageBytes !== undefined && previous.diskUsageObservedAt
        ? { diskUsageBytes: previous.diskUsageBytes, diskUsageObservedAt: previous.diskUsageObservedAt } : {}),
      ...update.engineWorkspace,
    };
  }
  job.control = update.control ?? job.control;
  if (update.pendingEngineFollowUp !== undefined) {
    job.pendingEngineFollowUp = update.pendingEngineFollowUp ?? undefined;
  }
  if (update.pendingVerificationResume !== undefined) {
    job.pendingVerificationResume = update.pendingVerificationResume ?? undefined;
  }
  if (update.pendingOperatorSubmission !== undefined) {
    job.pendingOperatorSubmission = update.pendingOperatorSubmission ?? undefined;
  }
  if (update.failureCheckpoint !== undefined) {
    job.failureCheckpoint = update.failureCheckpoint ?? undefined;
  }
  job.verificationAttempts =
    update.verificationAttempts ?? job.verificationAttempts;
}

// A station that predates usage reporting sends sessions without usage; keep
// what the Hub already recorded instead of dropping it.
function withKnownUsage(
  session: T3SessionReference,
  job: InvestigationJob,
  data: BrokerData | undefined,
): T3SessionReference {
  const known = [
    ...(job.t3Sessions ?? []),
    ...(data?.t3SessionRecords ?? [])
      .filter((record) => record.organizationId === job.organizationId && record.jobId === job.id)
      .map((record) => record.session),
  ].filter((candidate) => candidate.sessionId === session.sessionId && candidate.usage);
  const usage = known.reduce((merged, candidate) => mergeT3Usage(merged, candidate.usage), session.usage);
  return usage ? { ...session, usage } : session;
}
