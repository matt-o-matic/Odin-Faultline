import type { ApprovalRecord, Incident, InvestigationJob } from "@faultline/contracts";
import { describe, expect, it } from "vitest";
import {
  recoverStrandedEngineFollowUpsInData,
  requeuePendingFollowUp,
  strandedEngineFollowUp,
} from "./store-conversation-recovery.js";
import { emptyData, type BrokerData } from "./store-data.js";

describe("requeuePendingFollowUp", () => {
  it("requeues a terminal run while the pending marker remains within its cap", () => {
    const job = pendingSubmissionJob(99);

    expect(requeuePendingFollowUp(job, undefined, "failed")).toBe(true);
    expect(job).toMatchObject({
      state: "queued",
      pendingOperatorSubmission: { id: "submitwork_fixture-1" },
      pendingMarkerRequeue: {
        markerId: "operator-submission:submitwork_fixture-1",
        attempts: 1,
      },
    });
  });

  it("clears pending markers and parks a deterministic failure after the cap", () => {
    const job = pendingSubmissionJob(1);
    job.pendingMarkerRequeue = {
      markerId: "operator-submission:submitwork_fixture-1",
      attempts: 5,
      lastAttemptAt: "2026-08-18T12:00:00.000Z",
    };
    job.pendingEngineFollowUp = {
      id: "followup_fixture-1",
      message: "Also apply the requested follow-up.",
      requestedBy: "operator@example.test",
      requestedAt: "2026-08-18T12:00:00.000Z",
      stationId: "agt_developer",
    };

    expect(requeuePendingFollowUp(job, undefined, "failed")).toBe(false);
    expect(job).toMatchObject({
      state: "blocked",
      claimedBy: undefined,
      leasedAt: undefined,
      leaseExpiresAt: undefined,
      message: "Run parked after 5 failed operator submission requeues.",
    });
    expect(job.pendingOperatorSubmission).toBeUndefined();
    expect(job.pendingEngineFollowUp).toBeUndefined();
  });

  it("drops a queued engine follow-up instead of requeuing a run the operator paused", () => {
    const job = {
      state: "blocked",
      t3Automation: { mode: "paused", cursor: 0, gapDetected: false },
      pendingEngineFollowUp: {
        id: "followup_recovery_paused",
        message: "Continue.",
        requestedBy: "system:lease-recovery",
        requestedAt: "2026-09-21T16:50:00.000Z",
        stationId: "dev_station",
      },
    } as unknown as InvestigationJob;
    const incident = { state: "blocked", status: "failed" } as unknown as Incident;

    expect(requeuePendingFollowUp(job, incident, "blocked")).toBe(false);
    expect(job.state).toBe("blocked");
    expect(job.pendingEngineFollowUp).toBeUndefined();
    expect(incident.state).toBe("blocked");
  });

  it("resets the cap when the pending marker changes", () => {
    const job = pendingSubmissionJob(20);
    job.pendingMarkerRequeue = {
      markerId: "operator-submission:submitwork_previous-1",
      attempts: 5,
      lastAttemptAt: "2026-08-18T12:00:00.000Z",
    };

    expect(requeuePendingFollowUp(job, undefined, "failed")).toBe(true);
    expect(job.pendingMarkerRequeue).toMatchObject({
      markerId: "operator-submission:submitwork_fixture-1",
      attempts: 1,
    });
  });
});

describe("recoverStrandedEngineFollowUpsInData", () => {
  it("requeues an approval-parked run whose follow-up no station can claim", () => {
    const data = strandedFollowUpData();
    const [job] = data.jobs;

    const recovered = recoverStrandedEngineFollowUpsInData(
      data,
      "org_fixture",
      "2026-08-19T17:30:00.000Z",
    );

    expect(recovered).toHaveLength(1);
    expect(job).toMatchObject({
      state: "queued",
      claimedBy: undefined,
      leaseExpiresAt: undefined,
      message: "Engine follow-up is ready for the owning station.",
      updatedAt: "2026-08-19T17:30:00.000Z",
      pendingEngineFollowUp: { id: "followup_fixture-1" },
    });
    // The park's verification resume would otherwise run first and
    // return without ever delivering the operator's message.
    expect(job?.pendingVerificationResume).toBeUndefined();
    expect(data.incidents[0]).toMatchObject({
      state: "open",
      status: "queued",
    });
    expect(data.approvals[0]?.status).toBe("cancelled");
    expect(data.audits.at(-1)).toMatchObject({
      action: "investigation.engine.follow-up.recover",
      targetId: "job_fixture",
    });
  });

  it("leaves a run alone while a station still holds its claim", () => {
    const data = strandedFollowUpData();
    const job = data.jobs[0]!;
    job.claimedBy = "agt_developer";

    expect(strandedEngineFollowUp(job)).toBe(false);
    expect(recoverStrandedEngineFollowUpsInData(
      data,
      "org_fixture",
      "2026-08-19T17:30:00.000Z",
    )).toHaveLength(0);
    expect(job.state).toBe("awaiting-publication-approval");
  });

  it("never resurrects a run that is cancelling", () => {
    const data = strandedFollowUpData();
    const job = data.jobs[0]!;
    job.cancellationRequestedAt = "2026-08-19T17:20:00.000Z";

    expect(recoverStrandedEngineFollowUpsInData(
      data,
      "org_fixture",
      "2026-08-19T17:30:00.000Z",
    )).toHaveLength(0);
    expect(job.state).toBe("awaiting-publication-approval");
  });

  it("parks the run once the follow-up burns its requeue budget", () => {
    const data = strandedFollowUpData();
    const job = data.jobs[0]!;
    job.pendingMarkerRequeue = {
      markerId: "engine-follow-up:followup_fixture-1",
      attempts: 5,
      lastAttemptAt: "2026-08-19T17:20:00.000Z",
    };

    recoverStrandedEngineFollowUpsInData(
      data,
      "org_fixture",
      "2026-08-19T17:30:00.000Z",
    );

    expect(job).toMatchObject({ state: "blocked" });
    expect(job.pendingEngineFollowUp).toBeUndefined();
  });
});

function strandedFollowUpData(): BrokerData {
  const data = emptyData();
  data.jobs.push(strandedFollowUpJob());
  data.incidents.push(strandedIncident());
  data.approvals.push(strandedApproval());
  return data;
}

function strandedFollowUpJob(): InvestigationJob {
  return {
    id: "job_fixture",
    organizationId: "org_fixture",
    correlationId: "corr_fixture",
    traceId: "trace_fixture",
    incidentId: "inc_fixture",
    state: "awaiting-publication-approval",
    createdAt: "2026-08-19T16:00:00.000Z",
    updatedAt: "2026-08-19T17:15:30.000Z",
    attempts: 4,
    providerReferences: [],
    duplicateCandidates: [],
    engineSessionId: "faultline_fixture",
    engineSessionResumable: true,
    engineWorkspace: {
      status: "retained",
      stationId: "agt_developer",
      retainedAt: "2026-08-19T16:00:00.000Z",
      baselineRevision: "b999f13",
    },
    pendingEngineFollowUp: {
      id: "followup_fixture-1",
      message: "Is this safe to ignore?",
      requestedBy: "operator@example.test",
      requestedAt: "2026-08-19T17:14:47.000Z",
      stationId: "agt_developer",
    },
    pendingVerificationResume: {
      id: "revalidate_fixture-1",
      mode: "run",
      requestedBy: "agt_developer",
      requestedAt: "2026-08-19T17:15:30.000Z",
      stationId: "agt_developer",
      sourceAttemptId: "verify_fixture-1",
    },
  };
}

function strandedIncident(): Incident {
  return {
    id: "inc_fixture",
    organizationId: "org_fixture",
    correlationId: "corr_fixture",
    traceId: "trace_fixture",
    fingerprint: "fingerprint_fixture",
    state: "active",
    status: "investigating",
    severity: "error",
    title: "Fixture incident",
    occurrences: 1,
    firstSeenAt: "2026-08-19T16:00:00.000Z",
    lastSeenAt: "2026-08-19T16:00:00.000Z",
    timeline: [],
    error: {
      organizationId: "org_fixture",
      source: "manual",
      service: "payments",
      environment: "production",
      severity: "error",
      message: "fixture",
      occurredAt: "2026-08-19T16:00:00.000Z",
      attributes: {},
    },
  };
}

function strandedApproval(): ApprovalRecord {
  return {
    id: "apr_fixture",
    organizationId: "org_fixture",
    jobId: "job_fixture",
    incidentId: "inc_fixture",
    repositorySlug: "acme/service",
    type: "change-request-publication",
    status: "pending",
    requestedBy: "agt_developer",
    requestedAt: "2026-08-19T17:15:30.000Z",
    summary: "Publish the verified fix.",
  };
}

function pendingSubmissionJob(attempts: number): InvestigationJob {
  return {
    id: "job_fixture",
    organizationId: "org_fixture",
    correlationId: "corr_fixture",
    traceId: "trace_fixture",
    incidentId: "inc_fixture",
    state: "failed",
    createdAt: "2026-08-18T12:00:00.000Z",
    updatedAt: "2026-08-18T12:00:00.000Z",
    attempts,
    claimedBy: "agt_developer",
    leasedAt: "2026-08-18T12:00:00.000Z",
    leaseExpiresAt: "2026-08-18T12:01:00.000Z",
    providerReferences: [],
    duplicateCandidates: [],
    pendingOperatorSubmission: {
      id: "submitwork_fixture-1",
      requestedBy: "operator@example.test",
      requestedAt: "2026-08-18T12:00:00.000Z",
      stationId: "agt_developer",
      idempotencyKey: "submit-fixture-1",
    },
  };
}
