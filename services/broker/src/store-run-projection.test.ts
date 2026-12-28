import type {
  AgentInventory,
  ApprovalRecord,
  InvestigationJob,
  JobState,
} from "@faultline/contracts";
import { CONTRACT_VERSION, JobStateSchema } from "@faultline/contracts";
import { describe, expect, it } from "vitest";
import {
  approvalAvailability,
  runActions,
  runMode,
  runPresentation,
} from "./store-run-projection.js";

function jobIn(
  state: JobState,
  overrides: Partial<InvestigationJob> = {},
): InvestigationJob {
  return {
    id: "job_fixture",
    organizationId: "org_default",
    state,
    ...overrides,
  } as InvestigationJob;
}

function station(
  capabilities: string[] = [],
  overrides: Partial<AgentInventory> = {},
): AgentInventory {
  return {
    id: "dev_fixture",
    organizationId: "org_default",
    type: "developer",
    displayName: "Developer fixture",
    platform: { os: "macos", architecture: "arm64", version: "test" },
    status: "active",
    capabilities: capabilities.map((id) => ({ id })),
    supportedContractVersions: [CONTRACT_VERSION],
    enrolledAt: "2026-07-28T11:00:00.000Z",
    ...overrides,
  } as AgentInventory;
}

const retainedWorkspace = {
  status: "retained",
  stationId: "dev_fixture",
  retainedAt: "2026-07-28T12:00:00.000Z",
  baselineRevision: "a".repeat(40),
} as const;

const recoverableCheckpoint = {
  stage: "verification",
  recoverableFrom: "verification",
  failedAt: "2026-07-28T12:30:00.000Z",
  detail: "npm run ci failed",
} as const;

describe("run mode", () => {
  it("treats a recoverable cancellation as failure recovery, not done", () => {
    const job = jobIn("cancelled", {
      failureCheckpoint: { ...recoverableCheckpoint },
      engineWorkspace: { ...retainedWorkspace },
    });
    expect(runMode(job)).toBe("failed");
  });

  it("keeps a non-recoverable cancellation in done", () => {
    expect(runMode(jobIn("cancelled", {
      engineWorkspace: { ...retainedWorkspace },
    }))).toBe("done");
  });
});

describe("run action projection", () => {
  it("explains retained verification failures from pre-recovery Devices", () => {
    const job = jobIn("failed", {
      engineWorkspace: {
        status: "retained",
        stationId: "dev_fixture",
        retainedAt: "2026-07-28T12:00:00.000Z",
      },
      verification: { passed: false } as InvestigationJob["verification"],
    });
    expect(runActions(job, [station()]).revalidate).toEqual({
      allowed: false,
      reason: expect.stringMatching(/predates verification recovery/),
    });
  });

  it("allows steering only during a claimed active engine turn", () => {
    const active = { claimedBy: "dev_fixture", engineSessionId: "sess_1" };
    expect(runActions(jobIn("running-engine", active)).steer?.allowed)
      .toBe(true);
    expect(runActions(jobIn("running-codex", active)).steer?.allowed)
      .toBe(true);
    expect(runActions(jobIn("running-engine")).steer?.allowed).toBe(false);
    expect(runActions(jobIn("running-engine", {
      claimedBy: "dev_fixture",
    })).steer?.allowed).toBe(false);
    for (const state of JobStateSchema.options.filter((candidate) =>
      candidate !== "running-engine" && candidate !== "running-codex")) {
      expect(runActions(jobIn(state, active)).steer?.allowed, state)
        .toBe(false);
    }
    expect(runActions(jobIn("running-engine", {
      ...active,
      cancellationRequestedAt: "2026-08-01T12:00:00.000Z",
    })).steer?.allowed).toBe(false);
  });

  it("mirrors the follow-up queue preconditions", () => {
    const resumable = jobIn("failed", {
      engineSessionId: "sess_1",
      engineSessionResumable: true,
      engineWorkspace: { ...retainedWorkspace },
    });
    const owner = [station()];
    expect(runActions(resumable, owner).followUp?.allowed).toBe(true);
    expect(runActions(resumable).followUp).toEqual({
      allowed: false,
      reason: "The station that owns this workspace is unavailable.",
    });
    expect(runActions(jobIn("failed"), owner).followUp?.allowed).toBe(false);
    expect(runActions({
      ...resumable,
      pendingVerificationResume: {
        id: "revalidate_pending1",
        requestedBy: "op",
        requestedAt: "2026-08-01T12:00:00.000Z",
        stationId: "dev_fixture",
        mode: "run",
      },
    }, owner).followUp?.allowed).toBe(false);
    expect(runActions({
      ...resumable,
      pendingOperatorSubmission: {
        id: "submitwork_pending1",
        requestedBy: "op",
        requestedAt: "2026-08-01T12:00:00.000Z",
        stationId: "dev_fixture",
        idempotencyKey: "submit-key-1",
      },
    }, owner).followUp?.allowed).toBe(false);
    expect(runActions({
      ...resumable,
      state: "running-engine",
    }, owner).followUp).toEqual({
      allowed: false,
    reason: "The active engine turn must be steered instead of resumed.",
    });
  });

  it("gates submit-current-work on operator control and station capability", () => {
    const base = jobIn("awaiting-operator-submission", {
      control: "operator",
      engineWorkspace: { ...retainedWorkspace },
    });
    const capable = station(["developer.investigation.submit-current-work"]);
    expect(runActions(base, [capable]).submitCurrentWork?.allowed).toBe(true);
    expect(runActions(base, [station()]).submitCurrentWork).toEqual({
      allowed: false,
      reason:
        "Upgrade the Device that owns this workspace to enable operator submission.",
    });
    expect(runActions(jobIn("awaiting-operator-submission", {
      engineWorkspace: { ...retainedWorkspace },
    }), [capable]).submitCurrentWork?.allowed).toBe(false);
    expect(runActions(jobIn("complete", {
      control: "operator",
      engineWorkspace: { ...retainedWorkspace },
    }), [capable]).submitCurrentWork?.allowed).toBe(false);
    expect(runActions({
      ...base,
      pendingOperatorSubmission: {
        id: "submitwork_pending1",
        requestedBy: "op",
        requestedAt: "2026-08-01T12:00:00.000Z",
        stationId: "dev_fixture",
        idempotencyKey: "submit-key-1",
      },
    }, [capable]).submitCurrentWork?.allowed).toBe(false);
  });

  it("serves approve and reject from the shared approval availability", () => {
    const approval = {
      id: "apr_1",
      organizationId: "org_default",
      jobId: "job_fixture",
      incidentId: "inc_1",
      repositorySlug: "owner/repo",
      type: "issue-publication",
      status: "pending",
      requestedBy: "dev_fixture",
      requestedAt: "2026-08-01T12:00:00.000Z",
      summary: "Create the tracker issue.",
    } as ApprovalRecord;
    const job = jobIn("awaiting-issue-approval");
    const actions = runActions(job, [], approval);
    expect(actions.approve?.allowed).toBe(true);
    expect(actions.approve).toEqual(approvalAvailability(approval, job));
    expect(actions.reject).toEqual(actions.approve);
    expect(runActions(jobIn("verifying"), [], approval).approve?.allowed)
      .toBe(false);
    expect(runActions(job).approve).toEqual({
      allowed: false,
      reason: "No approval is waiting on this run.",
    });
  });

  it("accepts verification under the same gate as revalidation", () => {
    const job = jobIn("failed", {
      failureCheckpoint: { ...recoverableCheckpoint },
      engineWorkspace: { ...retainedWorkspace },
    });
    const capable = station(["developer.investigation.revalidate"]);
    const actions = runActions(job, [capable]);
    expect(actions.revalidate.allowed).toBe(true);
    expect(actions.acceptVerification?.allowed).toBe(true);
    expect(runActions(job, [station()]).acceptVerification?.allowed)
      .toBe(false);
  });

  it("resumes a verified retained pipeline after a provider-audit failure without another model turn", () => {
    const job = jobIn("failed", {
      engineWorkspace: { ...retainedWorkspace },
      manifest: {
        capturedAt: "2026-07-28T12:20:00.000Z",
        files: [{ path: "src/fix.ts", state: "modified" }],
        preexistingFiles: [],
        diffSummary: "1 file changed",
      },
      patchDigest: "b".repeat(64),
      verification: { passed: true } as InvestigationJob["verification"],
      failureCheckpoint: {
        stage: "provider-audit",
        recoverableFrom: "provider-audit",
        failedAt: "2026-07-28T12:30:00.000Z",
        detail: "Provider audit command failed.",
      },
    });
    const actions = runActions(job, [
      station(["developer.investigation.revalidate"]),
    ]);
    expect(actions.revalidate).toMatchObject({
      allowed: true,
      reason: expect.stringMatching(/resume provider audit and publication/i),
    });
    expect(actions.acceptVerification?.allowed).toBe(false);

    const legacyEscapedFailure = jobIn("failed", {
      ...job,
      failureCheckpoint: undefined,
    });
    expect(runActions(legacyEscapedFailure, [
      station(["developer.investigation.revalidate"]),
    ]).revalidate.allowed).toBe(true);
  });

  it("keeps every action disabled with a reason on archived runs", () => {
    const archived = jobIn("failed", {
      archivedAt: "2026-08-01T12:00:00.000Z",
      failureCheckpoint: { ...recoverableCheckpoint },
      engineWorkspace: { ...retainedWorkspace },
      control: "operator",
    });
    const actions = runActions(archived, [
      station([
        "developer.investigation.revalidate",
        "developer.investigation.submit-current-work",
      ]),
    ]);
    for (const [name, availability] of Object.entries(actions)) {
      // Restore is the way back, and workspace cleanup must stay
      // available while archived because delete requires it first.
      if (["restore", "delete", "workspaceCleanup"].includes(name)) continue;
      expect(availability?.allowed, name).toBe(false);
      expect(availability?.reason?.length, name).toBeGreaterThan(0);
    }
    expect(actions.restore.allowed).toBe(true);
    expect(actions.workspaceCleanup.allowed).toBe(true);
  });
});

describe("run pipeline presentation", () => {
  it.each([
    ["a recorded checkpoint", { failureCheckpoint: { stage: "provider-audit", failedAt: "2026-09-09T12:00:00Z", detail: "Fixture failure" } }, "Provider audit failed"],
    ["an engine failure without a checkpoint", { engineFailure: { code: "transport-failure", status: "transport", actionable: true, detail: "Fixture failure" } }, "Engine investigation failed"],
    ["no failure evidence", {}, "Failure stage not reported"],
  ] as const)("names the failed pipeline stage from %s only", (_evidence, overrides, stage) => {
    const presentation = runPresentation(jobIn("failed", overrides as Partial<InvestigationJob>));
    expect(presentation.pipeline?.stage).toBe(stage);
  });
});
