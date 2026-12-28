import { createHash } from "node:crypto";
import { rm } from "node:fs/promises";
import {
  canonicalJson,
  type ApprovalRecord,
  type InvestigationJob,
  type JobUpdate,
} from "@faultline/contracts";
import { afterEach, describe, expect, it } from "vitest";
import {
  approvalSubjectFor,
  approvalSubjectStale,
  approvalSubjectsMatch,
} from "./approval-lifecycle.js";
import type { BrokerStore } from "./store.js";
import {
  activeTestAgent,
  claimedTestJob,
  temporaryTestStore,
} from "./approval-test-fixtures.js";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(
    temporaryDirectories.splice(0).map((directory) =>
      rm(directory, { recursive: true, force: true })),
  );
});

function verifiedEvidence(summary: string): Pick<
  JobUpdate, "manifest" | "verification"
> {
  return {
    manifest: {
      capturedAt: "2026-08-01T12:00:00.000Z",
      files: [{ path: "src/cart.ts", state: "modified" }],
      preexistingFiles: [],
      diffSummary: summary,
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
  };
}

describe("approval subjects", () => {
  it("derives publication subjects from the patch and verification", () => {
    const job = {
      state: "awaiting-publication-approval",
      engineWorkspace: {
        status: "retained",
        stationId: "dev_fixture",
        retainedAt: "2026-08-01T11:00:00.000Z",
        baselineRevision: "a".repeat(40),
      },
      publicationPolicyHash: "b".repeat(64),
      ...verifiedEvidence("one file changed"),
    } as unknown as InvestigationJob;
    const subject = approvalSubjectFor(job, "change-request-publication");
    expect(subject).toMatchObject({
      type: "change-request-publication",
      boundState: "awaiting-publication-approval",
      baselineRevision: "a".repeat(40),
      policyHash: "b".repeat(64),
    });
    const drifted = approvalSubjectFor({
      ...job,
      ...verifiedEvidence("two files changed"),
    } as InvestigationJob, "change-request-publication");
    expect(approvalSubjectsMatch(subject, drifted)).toBe(false);
  });

  it("cannot derive a publication subject without evidence", () => {
    expect(approvalSubjectFor(
      { state: "awaiting-publication-approval" } as InvestigationJob,
      "change-request-publication",
    )).toBeUndefined();
  });

  it("keeps publication approval valid across timestamp-only revalidation", () => {
    const original = {
      state: "awaiting-publication-approval",
      patchDigest: "a".repeat(64),
      publicationPolicyHash: "b".repeat(64),
      ...verifiedEvidence("same patch"),
    } as unknown as InvestigationJob;
    original.verification!.commandResults = [{
      command: ["npm", "run", "ci"],
      startedAt: "2026-08-01T12:01:00.000Z",
      completedAt: "2026-08-01T12:05:00.000Z",
      passed: true,
      stdout: "All suites passed.\n",
      stderr: "",
    }];
    const reverified = structuredClone(original);
    reverified.verification!.startedAt = "2026-08-02T08:00:00.000Z";
    reverified.verification!.completedAt = "2026-08-02T08:04:00.000Z";
    reverified.verification!.commandResults[0]!.startedAt =
      "2026-08-02T08:00:00.000Z";
    reverified.verification!.commandResults[0]!.completedAt =
      "2026-08-02T08:04:00.000Z";

    expect(approvalSubjectsMatch(
      approvalSubjectFor(original, "change-request-publication"),
      approvalSubjectFor(reverified, "change-request-publication"),
    )).toBe(true);
  });

  it("requires fresh approval when deterministic verification evidence changes", () => {
    const original = {
      state: "awaiting-publication-approval",
      patchDigest: "a".repeat(64),
      publicationPolicyHash: "b".repeat(64),
      ...verifiedEvidence("same patch"),
    } as unknown as InvestigationJob;
    const changed = structuredClone(original);
    changed.verification!.summary = "A different verification result.";

    expect(approvalSubjectsMatch(
      approvalSubjectFor(original, "change-request-publication"),
      approvalSubjectFor(changed, "change-request-publication"),
    )).toBe(false);
  });

  it("upgrades a timestamp-bound legacy decision after identical revalidation", () => {
    const original = {
      state: "awaiting-publication-approval",
      patchDigest: "a".repeat(64),
      publicationPolicyHash: "b".repeat(64),
      ...verifiedEvidence("same patch"),
    } as unknown as InvestigationJob;
    const legacySubject = {
      ...approvalSubjectFor(original, "change-request-publication")!,
      verificationDigest: createHash("sha256")
        .update(canonicalJson(original.verification))
        .digest("hex"),
    };
    const reverified = structuredClone(original);
    reverified.verification!.startedAt = "2026-08-02T08:00:00.000Z";
    reverified.verification!.completedAt = "2026-08-02T08:04:00.000Z";
    reverified.verificationAttempts = [{
      id: "verify_original",
      source: "initial",
      status: "passed",
      stationId: "dev_fixture",
      policyHash: "c".repeat(64),
      requestedAt: "2026-08-01T12:00:00.000Z",
      startedAt: original.verification!.startedAt,
      completedAt: original.verification!.completedAt,
      result: original.verification,
    }];

    expect(approvalSubjectStale({
      type: "change-request-publication",
      status: "pending",
      subject: legacySubject,
    } as ApprovalRecord, reverified)).toBe(false);
  });

  it("binds issue subjects to the requested summary", () => {
    const job = {} as InvestigationJob;
    const subject = approvalSubjectFor(job, "issue-publication", "Create issue A");
    const other = approvalSubjectFor(job, "issue-publication", "Create issue B");
    expect(subject?.type).toBe("issue-publication");
    expect(approvalSubjectsMatch(subject, other)).toBe(false);
  });
});

describe("approval subject binding in the store", () => {
  async function verifiedPublicationApproval(store: BrokerStore) {
    const agent = await activeTestAgent(store);
    const claimed = await claimedTestJob(store, agent);
    await store.updateJob(claimed.id, {
      state: "awaiting-publication-approval",
      message: "Verified fix is waiting for publication approval.",
      ...verifiedEvidence("initial patch"),
    });
    const approval = await store.createApproval(
      agent,
      claimed.id,
      "change-request-publication",
      "Publish verified fix",
    );
    return { store, agent, jobId: claimed.id, approval: approval! };
  }

  it("blocks a decision after the publication inputs change", async () => {
    const { store, agent, jobId, approval } =
      await verifiedPublicationApproval(
        await temporaryTestStore(temporaryDirectories),
      );
    await store.updateJob(jobId, {
      state: "awaiting-publication-approval",
      message: "Operator adjusted the patch before deciding.",
      ...verifiedEvidence("amended patch"),
    });
    await expect(store.decideApproval(
      agent.organizationId,
      approval.id,
      { decision: "approved" },
      "oidc:test:user",
    )).rejects.toThrow(/already cancelled|changed/);
    const stale = await store.getApproval(approval.id, agent.organizationId);
    expect(stale?.status).toBe("cancelled");
  });

  it("refuses to consume an approval whose evidence drifted", async () => {
    const { store, agent, jobId, approval } =
      await verifiedPublicationApproval(
        await temporaryTestStore(temporaryDirectories),
      );
    await store.decideApproval(
      agent.organizationId,
      approval.id,
      { decision: "approved" },
      "oidc:test:user",
    );
    await store.updateJob(jobId, {
      state: "awaiting-publication-approval",
      message: "Patch changed after approval.",
      ...verifiedEvidence("post-approval drift"),
    });
    expect(await store.consumeApproval(agent, jobId, approval.id))
      .toBeUndefined();
    const cancelled = await store.getApproval(approval.id, agent.organizationId);
    expect(cancelled?.status).toBe("cancelled");
  });

  it("keeps an approved identical operation reusable across a full retry", async () => {
    const { store, agent, jobId, approval } =
      await verifiedPublicationApproval(
        await temporaryTestStore(temporaryDirectories),
      );
    await store.decideApproval(
      agent.organizationId,
      approval.id,
      { decision: "approved" },
      "oidc:test:user",
    );
    await store.updateJob(jobId, {
      state: "failed",
      message: "Station stopped before publication.",
    }, {
      organizationId: agent.organizationId,
      workerId: agent.id,
      claimAttempt: (await store.getJob(jobId))!.attempts,
    });
    expect((await store.getApproval(approval.id, agent.organizationId))?.status)
      .toBe("approved");

    await store.retryJob(agent.organizationId, jobId, "oidc:test:user");
    const reclaimed = await store.claimNextJob(
      agent.id,
      new Set(["acme/payments"]),
      agent.organizationId,
      45,
      10,
      { jobId },
    );
    expect(reclaimed?.id).toBe(jobId);
    const claim = {
      organizationId: agent.organizationId,
      workerId: agent.id,
      claimAttempt: reclaimed!.attempts,
    };
    await store.updateJob(jobId, {
      state: "preparing-worktree",
      message: "Reopening the retained workspace.",
    }, claim);
    await store.updateJob(jobId, {
      state: "verifying",
      message: "Verification running.",
    }, claim);
    await store.updateJob(jobId, {
      state: "awaiting-publication-approval",
      message: "Byte-identical work is waiting for publication approval.",
      ...verifiedEvidence("initial patch"),
    }, claim);
    const reused = await store.createApproval(
      agent,
      jobId,
      "change-request-publication",
      "Resume the approved publication",
    );
    expect(reused?.id).toBe(approval.id);
    expect(reused?.status).toBe("approved");
    const consumed = await store.consumeApproval(agent, jobId, approval.id);
    expect(consumed?.status).toBe("consumed");
  });

  it("requires a fresh decision when approved work changes", async () => {
    const { store, agent, jobId, approval } =
      await verifiedPublicationApproval(
        await temporaryTestStore(temporaryDirectories),
      );
    await store.decideApproval(
      agent.organizationId,
      approval.id,
      { decision: "approved" },
      "oidc:test:user",
    );
    await store.updateJob(jobId, {
      state: "awaiting-publication-approval",
      message: "The retried station produced a different patch.",
      ...verifiedEvidence("divergent patch"),
    });
    const replacement = await store.createApproval(
      agent,
      jobId,
      "change-request-publication",
      "Publish the divergent fix",
    );
    expect(replacement?.id).not.toBe(approval.id);
    expect(replacement?.status).toBe("pending");
    expect((await store.getApproval(approval.id, agent.organizationId))?.status)
      .toBe("cancelled");
  });

  it("cancels approvals when a queued run is removed from the backlog", async () => {
    const { store, agent, jobId, approval } =
      await verifiedPublicationApproval(
        await temporaryTestStore(temporaryDirectories),
      );
    await store.decideApproval(
      agent.organizationId,
      approval.id,
      { decision: "approved" },
      "oidc:test:user",
    );
    await store.updateJob(jobId, {
      state: "failed",
      message: "Station stopped before publication.",
    }, {
      organizationId: agent.organizationId,
      workerId: agent.id,
      claimAttempt: (await store.getJob(jobId))!.attempts,
    });
    await store.retryJob(agent.organizationId, jobId, "oidc:test:user");
    await store.removeQueuedJobs(agent.organizationId, "oidc:test:user", {
      scope: "selected",
      jobIds: [jobId],
    });
    expect((await store.getApproval(approval.id, agent.organizationId))?.status)
      .toBe("cancelled");
  });
});
