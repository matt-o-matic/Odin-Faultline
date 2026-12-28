import { generateKeyPairSync } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DEFAULT_ORGANIZATION_ID,
  CONTRACT_VERSION,
  type AgentInventory,
  type ObservedError,
} from "@faultline/contracts";
import { afterEach, describe, expect, it } from "vitest";
import { BrokerStore } from "./store.js";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(
    temporaryDirectories.splice(0).map((directory) =>
      rm(directory, { recursive: true, force: true })),
  );
});

describe("run operations", () => {
  it("keeps pre-session investigation orchestration out of the Runs list unless the queue asks for it", async () => {
    const store = await temporaryStore();
    const recorded = await store.recordError(observedError());
    const job = await store.createJob(
      recorded.incident.id,
      DEFAULT_ORGANIZATION_ID,
    );

    expect((await store.listJobs({
      organizationId: DEFAULT_ORGANIZATION_ID,
      page: 1,
      pageSize: 20,
      sort: "newest",
    })).total).toBe(0);
    expect((await store.listJobs({
      organizationId: DEFAULT_ORGANIZATION_ID,
      modes: ["working"],
      includeUnstarted: true,
      page: 1,
      pageSize: 100,
      sort: "priority",
    })).items).toMatchObject([{
      id: job!.id,
      state: "queued",
      mode: "working",
      incident: { id: recorded.incident.id },
    }]);
    expect(await store.getRunDetail(
      job!.id,
      DEFAULT_ORGANIZATION_ID,
    )).toMatchObject({ job: { id: job!.id, state: "queued" } });

    await store.updateJob(job!.id, {
      state: job!.state,
      engineId: "codex",
      engineSessionId: "thread_visible_run",
    });
    expect((await store.listJobs({
      organizationId: DEFAULT_ORGANIZATION_ID,
      page: 1,
      pageSize: 20,
      sort: "newest",
    })).items.map((run) => run.id)).toEqual([job!.id]);
  });

  it("filters multiple states and archives finished runs reversibly", async () => {
    const store = await temporaryStore();
    const firstIncident = await store.recordError(observedError({
      service: "cancelled-service",
      message: "Cancelled failure",
    }));
    const secondIncident = await store.recordError(observedError({
      service: "queued-service",
      message: "Queued failure",
    }));
    const cancelled = await store.createJob(
      firstIncident.incident.id,
      DEFAULT_ORGANIZATION_ID,
    );
    const queued = await store.createJob(
      secondIncident.incident.id,
      DEFAULT_ORGANIZATION_ID,
    );
    await store.updateJob(cancelled!.id, {
      state: cancelled!.state,
      engineId: "codex",
      engineSessionId: "thread_cancelled",
    });
    await store.updateJob(queued!.id, {
      state: queued!.state,
      engineId: "codex",
      engineSessionId: "thread_queued",
    });
    await store.cancelJob(
      DEFAULT_ORGANIZATION_ID,
      cancelled!.id,
      "oidc:test:admin",
    );

    expect((await store.listJobs({
      organizationId: DEFAULT_ORGANIZATION_ID,
      page: 1,
      pageSize: 20,
      states: ["queued", "cancelled"],
      sort: "newest",
    })).items).toHaveLength(2);
    await expect(store.setJobArchived(
      DEFAULT_ORGANIZATION_ID,
      queued!.id,
      "oidc:test:admin",
      true,
    )).rejects.toThrow("queued investigation cannot be archived");

    const archived = await store.setJobArchived(
      DEFAULT_ORGANIZATION_ID,
      cancelled!.id,
      "oidc:test:admin",
      true,
    );
    expect(archived).toMatchObject({
      id: cancelled!.id,
      archivedBy: "oidc:test:admin",
    });
    expect((await store.listJobs({
      organizationId: DEFAULT_ORGANIZATION_ID,
      page: 1,
      pageSize: 20,
      sort: "newest",
    })).items.map((run) => run.id)).toEqual([queued!.id]);
    expect((await store.listJobs({
      organizationId: DEFAULT_ORGANIZATION_ID,
      page: 1,
      pageSize: 20,
      archived: "only",
      sort: "newest",
    })).items.map((run) => run.id)).toEqual([cancelled!.id]);

    await store.setJobArchived(
      DEFAULT_ORGANIZATION_ID,
      cancelled!.id,
      "oidc:test:admin",
      false,
    );
    expect(await store.getJob(cancelled!.id)).not.toHaveProperty("archivedAt");

    await store.createArtifact({
      organizationId: DEFAULT_ORGANIZATION_ID,
      actor: "oidc:test:admin",
      category: "diff",
      objectKey: "runs/cancelled/diff.txt",
      contentType: "text/plain",
      byteLength: 12,
      sha256: "a".repeat(64),
      incidentId: firstIncident.incident.id,
      jobId: cancelled!.id,
      expiresAt: "2099-01-01T00:00:00.000Z",
    });
    await store.setJobArchived(
      DEFAULT_ORGANIZATION_ID,
      cancelled!.id,
      "oidc:test:admin",
      true,
    );
    await expect(store.deleteArchivedJob(
      DEFAULT_ORGANIZATION_ID,
      cancelled!.id,
      "oidc:test:admin",
    )).resolves.toEqual({ deleted: true, artifactsQueued: 1 });
    expect(await store.getJob(cancelled!.id)).toBeUndefined();
    expect(await store.listArtifactDeletionJobs(DEFAULT_ORGANIZATION_ID))
      .toHaveLength(1);
  });

  it("projects authoritative queue position and broker action availability", async () => {
    const store = await temporaryStore();
    const lowIncident = await store.recordError(observedError({
      service: "low-priority",
      message: "Low-priority queue failure",
    }));
    const highIncident = await store.recordError(observedError({
      service: "high-priority",
      message: "High-priority queue failure",
    }));
    const low = await store.createJob(
      lowIncident.incident.id,
      DEFAULT_ORGANIZATION_ID,
    );
    const high = await store.createJob(
      highIncident.incident.id,
      DEFAULT_ORGANIZATION_ID,
    );
    await store.updateJob(low!.id, {
      state: low!.state,
      engineId: "codex",
      engineSessionId: "thread_low",
    });
    await store.updateJob(high!.id, {
      state: high!.state,
      engineId: "codex",
      engineSessionId: "thread_high",
    });
    await store.setJobPriority(
      DEFAULT_ORGANIZATION_ID,
      low!.id,
      10,
      "oidc:test:admin",
    );
    await store.setJobPriority(
      DEFAULT_ORGANIZATION_ID,
      high!.id,
      90,
      "oidc:test:admin",
    );

    expect(await store.getRunDetail(
      high!.id,
      DEFAULT_ORGANIZATION_ID,
    )).toMatchObject({
      job: { id: high!.id, state: "queued" },
      incident: { id: highIncident.incident.id },
      queue: { position: 1, total: 2 },
      stationReadiness: [],
      actions: {
        cancel: { allowed: true },
        retry: { allowed: false },
        cleanup: { allowed: true },
      },
    });
    expect(await store.getRunDetail(
      low!.id,
      DEFAULT_ORGANIZATION_ID,
    )).toMatchObject({
      queue: { position: 2, total: 2 },
    });
    expect((await store.listJobs({
      organizationId: DEFAULT_ORGANIZATION_ID,
      page: 1,
      pageSize: 20,
      sort: "priority",
    })).items.map((job) => job.id)).toEqual([high!.id, low!.id]);
  });

  it("keeps cancellation idempotent and makes a cancelled run retryable", async () => {
    const store = await temporaryStore();
    const recorded = await store.recordError(observedError());
    const queued = await store.createJob(
      recorded.incident.id,
      DEFAULT_ORGANIZATION_ID,
    );
    const cancelled = await store.cancelJob(
      DEFAULT_ORGANIZATION_ID,
      queued!.id,
      "oidc:test:admin",
    );
    const repeated = await store.cancelJob(
      DEFAULT_ORGANIZATION_ID,
      queued!.id,
      "oidc:test:admin",
    );
    expect(repeated).toEqual(cancelled);
    expect(await store.getRunDetail(
      queued!.id,
      DEFAULT_ORGANIZATION_ID,
    )).toMatchObject({
      job: {
        state: "cancelled",
        cancellationRequestedAt: cancelled!.cancellationRequestedAt,
        cancellationCompletedAt: cancelled!.cancellationCompletedAt,
      },
      actions: {
        cancel: { allowed: false },
        retry: { allowed: true },
        cleanup: { allowed: false },
      },
    });

    await expect(store.retryJob(
      DEFAULT_ORGANIZATION_ID,
      queued!.id,
      "oidc:test:admin",
    )).resolves.toMatchObject({
      state: "queued",
      claimedBy: undefined,
    });
  });

  it("pins and resumes a completed Codex follow-up on its retained-workspace station", async () => {
    const store = await temporaryStore();
    const agent = await activeTestAgent(store);
    const recorded = await store.recordError(observedError());
    const queued = await store.createJob(
      recorded.incident.id,
      DEFAULT_ORGANIZATION_ID,
    );
    const retainedAt = "2026-07-27T12:00:00.000Z";
    await store.updateJob(queued!.id, {
      state: "complete",
      engineId: "codex",
      engineSessionId: "thread_fixture",
      engineSessionResumable: true,
      engineWorkspace: {
        status: "retained",
        stationId: agent.id,
        retainedAt,
      },
      verification: {
        tier: "full-suite",
        commands: [["npm", "run", "ci"]],
        commandResults: [],
        startedAt: retainedAt,
        completedAt: retainedAt,
        passed: false,
        summary: "The dependency audit failed.",
      },
      providerAudits: [{
        passed: true,
        unexplainedCommits: [],
        unexplainedReferences: [],
        checkedAt: retainedAt,
      }],
    });

    const followUp = await store.queueEngineFollowUp(
      DEFAULT_ORGANIZATION_ID,
      queued!.id,
      "oidc:test:admin",
      "Correct the timeout handling.",
    );

    expect(followUp).toMatchObject({
      stationId: agent.id,
      active: false,
      job: {
        state: "queued",
        pendingEngineFollowUp: {
          message: "Correct the timeout handling.",
          stationId: agent.id,
        },
        verification: {
          passed: false,
          summary: "The dependency audit failed.",
        },
        providerAudits: [{ passed: true }],
      },
    });
    await expect(store.claimNextJob(
      "agt_other",
      new Set(["acme/payments"]),
      DEFAULT_ORGANIZATION_ID,
    )).resolves.toBeUndefined();
    const claimed = await store.claimNextJob(
      agent.id,
      new Set(["acme/payments"]),
      DEFAULT_ORGANIZATION_ID,
    );
    expect(claimed).toMatchObject({
      id: queued!.id,
      pendingEngineFollowUp: {
        message: "Correct the timeout handling.",
      },
    });
    await expect(store.updateJob(claimed!.id, {
      state: "running-engine",
      message: "Resuming codex on the retained Codex task.",
    }, {
      organizationId: agent.organizationId,
      workerId: agent.id,
      claimAttempt: claimed!.attempts,
    })).resolves.toMatchObject({
      state: "running-engine",
      pendingEngineFollowUp: {
        message: "Correct the timeout handling.",
        stationId: agent.id,
      },
    });
  });

  it("queues an operator follow-up while T3 automation is paused", async () => {
    const store = await temporaryStore();
    const agent = await activeTestAgent(store);
    const recorded = await store.recordError(observedError());
    const queued = await store.createJob(
      recorded.incident.id,
      DEFAULT_ORGANIZATION_ID,
    );
    await store.updateJob(queued!.id, {
      state: "blocked",
      engineId: "t3",
      engineSessionId: "thread_t3_fixture",
      engineSessionResumable: true,
      t3ThreadId: "thread_t3_fixture",
      t3Automation: {
        mode: "paused",
        requestedBy: "oidc:test:admin",
        requestedAt: "2026-07-27T12:00:00.000Z",
        reason: "operator",
        cursor: 4,
        gapDetected: false,
        lastSyncedAt: "2026-07-27T12:00:00.000Z",
      },
      engineWorkspace: {
        status: "retained",
        stationId: agent.id,
        retainedAt: "2026-07-27T12:00:00.000Z",
      },
    });

    // An explicit operator follow-up is allowed while automation is
    // paused: it runs one turn and the run holds again afterwards.
    const followUp = await store.queueEngineFollowUp(
      DEFAULT_ORGANIZATION_ID,
      queued!.id,
      "oidc:test:admin",
      "Do one more turn.",
    );
    expect(followUp?.job).toMatchObject({
      state: "queued",
      t3Automation: { mode: "paused" },
      pendingEngineFollowUp: { requestedBy: "oidc:test:admin", stationId: agent.id },
    });
  });

  it("queues verification-only recovery on the retained-workspace station without clearing Codex evidence", async () => {
    const store = await temporaryStore();
    const agent = await activeTestAgent(store);
    const recorded = await store.recordError(observedError());
    const queued = await store.createJob(
      recorded.incident.id,
      DEFAULT_ORGANIZATION_ID,
    );
    const baselineRevision = "a".repeat(40);
    await store.updateJob(queued!.id, {
      state: "failed",
      engineId: "codex",
      engineSessionId: "thread_fixture",
      engineSessionResumable: true,
      engineSummary: "Retained final response",
      engineActivity: [{
        id: "eng_evt_revalidation01",
        occurredAt: "2026-07-27T12:00:00.000Z",
        kind: "assistant",
        summary: "Retained final response",
      }],
      engineWorkspace: {
        status: "retained",
        stationId: agent.id,
        retainedAt: "2026-07-27T12:00:00.000Z",
        baselineRevision,
      },
      failureCheckpoint: {
        stage: "verification",
        recoverableFrom: "verification",
        failedAt: "2026-07-27T12:10:00.000Z",
        detail: "npm ci failed",
      },
      verification: {
        tier: "full-suite",
        commands: [["npm", "ci"]],
        commandResults: [],
        startedAt: "2026-07-27T12:09:00.000Z",
        completedAt: "2026-07-27T12:10:00.000Z",
        passed: false,
        summary: "npm ci failed",
      },
    });

    expect((await store.getRunDetail(
      queued!.id,
      DEFAULT_ORGANIZATION_ID,
    ))?.actions.revalidate).toMatchObject({ allowed: true });

    const resumed = await store.queueVerificationResume(
      DEFAULT_ORGANIZATION_ID,
      queued!.id,
      "oidc:test:admin",
    );

    expect(resumed).toMatchObject({
      stationId: agent.id,
      job: {
        state: "queued",
        engineSessionId: "thread_fixture",
        engineSummary: "Retained final response",
        engineActivity: [{ summary: "Retained final response" }],
        verification: { passed: false },
        pendingVerificationResume: {
          stationId: agent.id,
          requestedBy: "oidc:test:admin",
        },
        verificationAttempts: [{
          source: "manual-revalidation",
          status: "queued",
        }],
      },
    });
    await expect(store.claimNextJob(
      "agt_other",
      new Set(["acme/payments"]),
      DEFAULT_ORGANIZATION_ID,
    )).resolves.toBeUndefined();
    await expect(store.claimNextJob(
      agent.id,
      new Set(["acme/payments"]),
      DEFAULT_ORGANIZATION_ID,
    )).resolves.toMatchObject({
      id: queued!.id,
      pendingVerificationResume: {
        stationId: agent.id,
      },
    });
    const claimed = (await store.getJob(queued!.id))!;
    const failed = await store.updateJob(claimed.id, {
      state: "failed",
      message: "Artifact upload failed (400).",
    }, {
      organizationId: DEFAULT_ORGANIZATION_ID,
      workerId: agent.id,
      claimAttempt: claimed.attempts,
    });
    expect(failed?.state).toBe("failed");
    expect(failed?.pendingVerificationResume).toBeUndefined();
    expect(failed?.engineActivity).toEqual(claimed.engineActivity);
    expect(failed?.verificationAttempts).toEqual(claimed.verificationAttempts);
    expect(await store.requestWorkspaceCleanup(DEFAULT_ORGANIZATION_ID, claimed.id, "oidc:test:admin"))
      .toMatchObject({ job: { engineWorkspace: { status: "cleanup-pending" } } });
  });

  it("queues model-free recovery for a legacy post-verification failure", async () => {
    const store = await temporaryStore();
    const agent = await activeTestAgent(store);
    const recorded = await store.recordError(observedError());
    const queued = await store.createJob(
      recorded.incident.id,
      DEFAULT_ORGANIZATION_ID,
    );
    const checkedAt = "2026-08-14T02:20:00.000Z";
    await store.updateJob(queued!.id, {
      state: "failed",
      engineId: "t3",
      engineSummary: "The requested fix and focused tests are complete.",
      engineWorkspace: {
        status: "retained",
        stationId: agent.id,
        retainedAt: checkedAt,
        baselineRevision: "a".repeat(40),
      },
      manifest: {
        capturedAt: checkedAt,
        files: [{ path: "src/fix.ts", state: "modified" }],
        preexistingFiles: [],
        diffSummary: "1 file changed",
      },
      patchDigest: "b".repeat(64),
      verification: {
        tier: "focused",
        commands: [["npm", "test"]],
        commandResults: [],
        startedAt: checkedAt,
        completedAt: checkedAt,
        passed: true,
        summary: "Focused verification passed.",
      },
    });

    await expect(store.queueVerificationResume(
      DEFAULT_ORGANIZATION_ID,
      queued!.id,
      "oidc:test:admin",
      "accept",
    )).rejects.toThrow(/must re-run the trusted verification/i);

    await expect(store.queueVerificationResume(
      DEFAULT_ORGANIZATION_ID,
      queued!.id,
      "oidc:test:admin",
    )).resolves.toMatchObject({
      stationId: agent.id,
      job: {
        state: "queued",
        message: "Pipeline recovery queued on the retained workspace.",
        pendingVerificationResume: { mode: "run" },
      },
    });
  });

  it("refuses the verification override on a failed PR run without a verification checkpoint", async () => {
    const store = await temporaryStore();
    const agent = await activeTestAgent(store);
    const recorded = await store.recordError(observedError());
    const queued = await store.createJob(
      recorded.incident.id,
      DEFAULT_ORGANIZATION_ID,
    );
    await store.updateJob(queued!.id, {
      state: "failed",
      engineId: "t3",
      engineWorkspace: {
        status: "retained",
        stationId: agent.id,
        retainedAt: "2026-08-14T02:20:00.000Z",
        baselineRevision: "a".repeat(40),
      },
      providerReferences: [{
        organizationId: DEFAULT_ORGANIZATION_ID,
        adapterId: "github",
        kind: "pull-request",
        externalId: "7",
        url: "https://github.com/acme/payments/pull/7",
        status: "OPEN",
      }],
    });

    // The console never offers the override here; the store must agree.
    const detail = await store.getRunDetail(queued!.id, DEFAULT_ORGANIZATION_ID);
    expect(detail?.actions.acceptVerification?.allowed).toBe(false);
    await expect(store.queueVerificationResume(
      DEFAULT_ORGANIZATION_ID,
      queued!.id,
      "oidc:test:admin",
      "accept",
    )).rejects.toThrow(/recoverable verification failure/i);
    expect((await store.getJob(queued!.id))?.pendingVerificationResume)
      .toBeUndefined();

    await expect(store.queueVerificationResume(
      DEFAULT_ORGANIZATION_ID,
      queued!.id,
      "oidc:test:admin",
    )).resolves.toMatchObject({
      job: { state: "queued", pendingVerificationResume: { mode: "run" } },
    });
  });

  it("queues verification when retained T3 work completes after a transport failure", async () => {
    const store = await temporaryStore();
    const agent = await activeTestAgent(store);
    const recorded = await store.recordError(observedError());
    const queued = await store.createJob(
      recorded.incident.id,
      DEFAULT_ORGANIZATION_ID,
    );
    await store.claimNextJob(
      agent.id,
      new Set(["acme/payments"]),
      DEFAULT_ORGANIZATION_ID,
    );
    const completedAt = "2026-08-14T20:30:00.000Z";
    await store.updateJob(queued!.id, {
      state: "failed",
      engineId: "t3",
      engineFailure: {
        code: "transport-failure",
        status: "transport",
        actionable: true,
        detail: "T3 disconnected before Faultline observed completion.",
      },
      engineWorkspace: {
        status: "retained",
        stationId: agent.id,
        retainedAt: completedAt,
        baselineRevision: "a".repeat(40),
      },
      t3Sessions: [{
        sessionId: "thread_transport_recovery",
        environmentId: "env_fixture",
        projectId: "project_fixture",
        threadId: "thread_transport_recovery",
        adapterId: "t3",
        accountId: "codex",
        modelId: "gpt-5.6-luna",
        reasoningEffort: "max",
        worktreePath: "/tmp/faultline-transport-recovery",
        routeSelectionId: "route_transport_recovery",
        runtimeMode: "full-access",
        interactionMode: "default",
        commandLedger: [],
        status: "completed",
        active: true,
        cursor: 42,
        cursorState: "continuous",
        gapDetected: false,
        archiveComplete: true,
        startedAt: completedAt,
        endedAt: completedAt,
      }],
    });

    await expect(store.queueVerificationResume(
      DEFAULT_ORGANIZATION_ID,
      queued!.id,
      "oidc:test:admin",
    )).resolves.toMatchObject({
      stationId: agent.id,
      job: { state: "queued", pendingVerificationResume: { mode: "run" } },
    });
  });

  it("requeues an in-flight pipeline at its terminal follow-up boundary", async () => {
    const store = await temporaryStore();
    const agent = await activeTestAgent(store);
    const recorded = await store.recordError(observedError());
    const queued = await store.createJob(
      recorded.incident.id,
      DEFAULT_ORGANIZATION_ID,
    );
    const claimed = await store.claimNextJob(
      agent.id,
      new Set(["acme/payments"]),
      DEFAULT_ORGANIZATION_ID,
    );
    for (const state of [
      "checking-duplicates",
      "preparing-worktree",
      "running-engine",
      "verifying",
    ] as const) {
      await store.updateJob(queued!.id, {
        state,
        engineSessionId: "thread_fixture",
        engineSessionResumable: true,
        engineWorkspace: {
          status: "retained",
          stationId: agent.id,
          retainedAt: "2026-07-27T12:00:00.000Z",
        },
      }, {
        organizationId: agent.organizationId,
        workerId: agent.id,
        claimAttempt: claimed!.attempts,
      });
    }
    await store.queueEngineFollowUp(
      DEFAULT_ORGANIZATION_ID,
      queued!.id,
      "oidc:test:admin",
      "Fix the remaining regression.",
    );

    const boundary = await store.updateJob(queued!.id, {
      state: "failed",
      message: "Pipeline interrupted for follow-up.",
    }, {
      organizationId: agent.organizationId,
      workerId: agent.id,
      claimAttempt: claimed!.attempts,
    });

    expect(boundary).toMatchObject({
      state: "queued",
      claimedBy: undefined,
      pendingEngineFollowUp: {
        message: "Fix the remaining regression.",
      },
    });
  });

  it("allows a claimed run to go from worktree preparation straight to verification", async () => {
    const store = await temporaryStore();
    const agent = await activeTestAgent(store);
    const recorded = await store.recordError(observedError());
    await store.createJob(
      recorded.incident.id,
      agent.organizationId,
    );
    const claimed = await store.claimNextJob(
      agent.id,
      new Set(["acme/payments"]),
      agent.organizationId,
      60,
      1,
    );
    const claim = {
      organizationId: agent.organizationId,
      workerId: agent.id,
      claimAttempt: claimed!.attempts,
    };

    expect((await store.updateJob(claimed!.id, {
      state: "preparing-worktree",
    }, claim))?.state).toBe("preparing-worktree");
    expect((await store.updateJob(claimed!.id, {
      state: "verifying",
    }, claim))?.state).toBe("verifying");
  });

  it("does not mutate a completed run when its retained station was removed", async () => {
    const store = await temporaryStore();
    const recorded = await store.recordError(observedError());
    const queued = await store.createJob(
      recorded.incident.id,
      DEFAULT_ORGANIZATION_ID,
    );
    await store.updateJob(queued!.id, {
      state: "complete",
      engineId: "codex",
      engineSessionId: "thread_fixture",
      engineSessionResumable: true,
      engineWorkspace: {
        status: "retained",
        stationId: "dev_removed",
        retainedAt: "2026-07-27T12:00:00.000Z",
      },
    });

    await expect(store.queueEngineFollowUp(
      DEFAULT_ORGANIZATION_ID,
      queued!.id,
      "oidc:test:admin",
      "Fix the remaining regression.",
    )).rejects.toThrow(/owns this engine workspace is no longer available/i);

    const unchanged = await store.getJob(queued!.id);
    expect(unchanged).toMatchObject({
      state: "complete",
      engineWorkspace: { status: "retained" },
    });
    expect(unchanged?.pendingEngineFollowUp).toBeUndefined();
  });

  it("includes the actionable publication approval in run detail", async () => {
    const store = await temporaryStore();
    const recorded = await store.recordError(observedError());
    const queued = await store.createJob(
      recorded.incident.id,
      DEFAULT_ORGANIZATION_ID,
    );
    const agent = {
      id: "agt_developer",
      organizationId: DEFAULT_ORGANIZATION_ID,
    } as AgentInventory;
    await store.claimNextJob(
      agent.id,
      new Set(["acme/payments"]),
      DEFAULT_ORGANIZATION_ID,
    );
    await store.updateJob(queued!.id, {
      state: "awaiting-publication-approval",
      manifest: {
        capturedAt: "2026-08-01T12:00:00.000Z",
        files: [{ path: "src/settlement.ts", state: "modified" }],
        preexistingFiles: [],
        diffSummary: "1 file changed",
      },
      verification: {
        tier: "full-suite",
        commands: [["npm", "run", "ci"]],
        commandResults: [],
        startedAt: "2026-08-01T12:01:00.000Z",
        completedAt: "2026-08-01T12:05:00.000Z",
        passed: true,
        summary: "All suites passed.",
      },
    });
    const approval = await store.createApproval(
      agent,
      queued!.id,
      "change-request-publication",
      "Open the verified pull request.",
    );

    expect(await store.getRunDetail(
      queued!.id,
      DEFAULT_ORGANIZATION_ID,
    )).toMatchObject({
      approval: {
        id: approval!.id,
        status: "pending",
        type: "change-request-publication",
      },
    });
  });
});

async function temporaryStore(): Promise<BrokerStore> {
  const directory = await mkdtemp(join(tmpdir(), "faultline-runs-"));
  temporaryDirectories.push(directory);
  const store = new BrokerStore(join(directory, "store.json"));
  await store.initialize();
  return store;
}

async function activeTestAgent(store: BrokerStore): Promise<AgentInventory> {
  const enrollment = await store.createEnrollmentToken({
    organizationId: DEFAULT_ORGANIZATION_ID,
    agentType: "developer",
    actor: "oidc:test:admin",
  });
  const { publicKey } = generateKeyPairSync("ed25519");
  const enrolled = await store.enrollAgent({
    enrollmentToken: enrollment.token,
    displayName: "Developer station",
    publicKeyJwk: publicKey.export({
      format: "jwk",
    }) as Record<string, unknown>,
    platform: { os: "linux", architecture: "x64", version: "test" },
    capabilities: [
      { id: "developer.status", version: 1 },
      { id: "developer.investigation.revalidate", version: 1 },
      { id: "engine.codex", version: 1 },
    ],
    supportedContractVersions: [CONTRACT_VERSION],
  });
  return (await store.setAgentStatus(
    DEFAULT_ORGANIZATION_ID,
    enrolled.id,
    "active",
    "oidc:test:admin",
  ))!;
}

function observedError(
  overrides: Partial<ObservedError> = {},
): ObservedError {
  return {
    organizationId: DEFAULT_ORGANIZATION_ID,
    source: "flat-file",
    service: "payments",
    environment: "production",
    severity: "error",
    message: "Settlement timed out",
    occurredAt: "2026-07-24T18:00:00.000Z",
    repository: { slug: "acme/payments" },
    attributes: {},
    ...overrides,
  };
}
