import { createHash, generateKeyPairSync } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CONTRACT_VERSION,
  DEFAULT_ORGANIZATION_ID,
  canonicalJson,
  type AgentInventory,
  type ObservedError,
} from "@faultline/contracts";
import { afterEach, describe, expect, it } from "vitest";
import { BrokerStore } from "./store.js";
import type { BrokerData } from "./store-data.js";
import {
  FileStateBackend,
  type StateBackend,
  type StateReadScope,
  type StateTransactionScope,
} from "./state-backend.js";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(
    temporaryDirectories.splice(0).map((directory) =>
      rm(directory, { recursive: true, force: true })),
  );
});

describe("approval operations", () => {
  it("fences a late station failure after reconciling an existing PR", async () => {
    const store = await temporaryStore();
    const agent = await activeTestAgent(store);
    const claimed = await claimedJob(store, agent);
    await waitingForPublication(store, claimed.id);
    const approval = await store.createApproval(agent, claimed.id, "change-request-publication", "Publish verified fix");
    await store.updateJob(claimed.id, {
      state: "awaiting-publication-approval",
      providerAudits: [{ passed: true, checkedAt: new Date().toISOString(), unexplainedCommits: [], unexplainedReferences: [] }],
      providerReferences: [{ organizationId: agent.organizationId, adapterId: "github", kind: "pull-request",
        externalId: "42", url: "https://github.com/acme/payments/pull/42", status: "OPEN" }],
    });
    expect((await store.getApproval(approval!.id))?.status).toBe("cancelled");
    expect(await store.createApproval(agent, claimed.id, "change-request-publication", "Create it again"))
      .toBeUndefined();
    expect(await store.updateJob(claimed.id, { state: "failed", message: "Late approval request" }, {
      organizationId: agent.organizationId, workerId: agent.id, claimAttempt: claimed.attempts,
    })).toBeUndefined();
    expect((await store.getJob(claimed.id))?.state).toBe("complete");
  });

  it("rejects stale creation approvals when the run already records a PR", async () => {
    const store = await temporaryStore();
    const agent = await activeTestAgent(store);
    const claimed = await claimedJob(store, agent);
    await waitingForPublication(store, claimed.id);
    const approval = await store.createApproval(agent, claimed.id, "change-request-publication", "Publish verified fix");
    await store.updateJob(claimed.id, {
      state: "awaiting-publication-approval",
      providerReferences: [{ organizationId: agent.organizationId, adapterId: "github", kind: "pull-request",
        externalId: "42", url: "https://github.com/acme/payments/pull/42", status: "OPEN" }],
    });
    expect((await store.getApprovalDetail(approval!.id, agent.organizationId))?.actions.approve)
      .toMatchObject({ allowed: false, reason: expect.stringContaining("already has a review request") });
    await expect(store.decideApproval(agent.organizationId, approval!.id, { decision: "approved" }, "oidc:test:user"))
      .rejects.toThrow(/already has a review request/);
    expect(await store.createApproval(agent, claimed.id, "change-request-publication", "Create it again"))
      .toBeUndefined();
    expect((await store.getJob(claimed.id))?.state).not.toBe("queued");
  });

  it.each([true, false, undefined])("cleans up an audited publication only when requested: %s", async (deleteWorkspaceAfterPublication) => {
    const store = await temporaryStore();
    const agent = await activeTestAgent(store);
    const claimed = await claimedJob(store, agent);
    await waitingForPublication(store, claimed.id);
    await store.updateJob(claimed.id, {
      state: "awaiting-publication-approval",
      providerOperationKey: "publish-cleanup-test",
      providerRequestDigest: "5".repeat(64),
    });
    const approval = await store.createApproval(agent, claimed.id, "change-request-publication", "Publish verified fix");
    await store.decideApproval(agent.organizationId, approval!.id,
      { decision: "approved", deleteWorkspaceAfterPublication }, "oidc:test:user");
    await store.consumeApproval(agent, claimed.id, approval!.id);
    const publication = {
      publicationCommit: "6".repeat(40),
      providerReferences: [{ organizationId: agent.organizationId, adapterId: "github" as const, kind: "pull-request" as const,
        externalId: "42", url: "https://github.com/acme/payments/pull/42", status: "OPEN" }],
      providerAudits: [{ passed: true, unexplainedCommits: [], unexplainedReferences: [], checkedAt: new Date().toISOString() }],
    };
    await store.updateJob(claimed.id, { state: "opening-pr", ...publication });
    expect((await store.getJob(claimed.id))?.engineWorkspace?.status).toBe("retained");
    await store.updateJob(claimed.id, { state: "complete", ...publication });
    await store.updateJob(claimed.id, { state: "complete", ...publication });
    const persisted = await store.getApproval(approval!.id, agent.organizationId);
    expect(persisted?.deleteWorkspaceAfterPublication).toBe(deleteWorkspaceAfterPublication === true);
    expect((await store.getJob(claimed.id))?.engineWorkspace?.status)
      .toBe(deleteWorkspaceAfterPublication ? "cleanup-pending" : "retained");
    const commands = (await store.listCommands(agent.organizationId))
      .filter((command) => command.envelope.type === "developer.investigation.workspace.cleanup");
    expect(commands).toHaveLength(deleteWorkspaceAfterPublication ? 1 : 0);
    if (deleteWorkspaceAfterPublication) expect(commands[0]?.envelope).toMatchObject({
      target: { kind: "agent", agentId: agent.id },
      requestedBy: "oidc:test:user",
      payload: { type: "developer.investigation.workspace.cleanup", data: { runId: claimed.id } },
    });
  });

  it.each(["failed", "cancelled", "unconsumed", "different-operation", "audit-failed", "no-pr", "follow-up"])(
    "retains approved work when publication is %s", async (scenario) => {
      const store = await temporaryStore();
      const agent = await activeTestAgent(store);
      const claimed = await claimedJob(store, agent);
      await waitingForPublication(store, claimed.id);
      await store.updateJob(claimed.id, { state: "awaiting-publication-approval", providerOperationKey: "publication-one" });
      const approval = await store.createApproval(agent, claimed.id, "change-request-publication", "Publish verified fix");
      await store.decideApproval(agent.organizationId, approval!.id,
        { decision: "approved", deleteWorkspaceAfterPublication: true }, "oidc:test:user");
      if (scenario !== "unconsumed") await store.consumeApproval(agent, claimed.id, approval!.id);
      await store.updateJob(claimed.id, {
        state: scenario === "failed" || scenario === "cancelled" ? scenario : "complete",
        providerOperationKey: scenario === "different-operation" ? "publication-two" : "publication-one",
        publicationCommit: "6".repeat(40),
        providerReferences: scenario === "no-pr" ? [] : [{ organizationId: agent.organizationId, adapterId: "github", kind: "pull-request",
          externalId: "42", url: "https://github.com/acme/payments/pull/42", status: "OPEN" }],
        providerAudits: [{ passed: scenario !== "audit-failed", unexplainedCommits: [], unexplainedReferences: [], checkedAt: new Date().toISOString() }],
        ...(scenario === "follow-up" ? { pendingEngineFollowUp: {
          id: "followup_cleanup_test",
          stationId: agent.id, message: "Continue investigation", requestedBy: "oidc:test:user", requestedAt: new Date().toISOString(),
        } } : {}),
      });
      expect((await store.getJob(claimed.id))?.engineWorkspace?.status).toBe("retained");
      expect((await store.listCommands(agent.organizationId)).filter((command) => command.envelope.type === "developer.investigation.workspace.cleanup")).toHaveLength(0);
    },
  );

  it("records approval without requiring a distinct second approver", async () => {
    const store = await temporaryStore();
    const agent = await activeTestAgent(store);
    const claimed = await claimedJob(store, agent);
    await waitingForPublication(store, claimed.id);
    const approval = await store.createApproval(
      agent,
      claimed.id,
      "change-request-publication",
      "Publish verified fix",
    );
    const decided = await store.decideApproval(
      agent.organizationId,
      approval!.id,
      { decision: "approved" },
      "oidc:test:user",
    );
    expect(decided).toMatchObject({
      status: "approved",
      decidedBy: "oidc:test:user",
    });
    const consumed = await store.consumeApproval(
      agent,
      claimed.id,
      approval!.id,
    );
    expect(consumed?.status).toBe("consumed");
    expect(consumed?.consumedAt).toBeTruthy();
    expect(await store.consumeApproval(
      { ...agent, organizationId: "org_other" },
      claimed.id,
      approval!.id,
    )).toBeUndefined();
  });

  it("parks capable stations during approval and requeues the exact verified operation", async () => {
    const store = await temporaryStore();
    const agent = await activeTestAgent(store, true);
    const claimed = await claimedJob(store, agent);
    await waitingForPublication(store, claimed.id);
    const approval = await store.createApproval(
      agent,
      claimed.id,
      "change-request-publication",
      "Publish verified fix",
    );

    expect(await store.getJob(claimed.id, agent.organizationId)).toMatchObject({
      state: "awaiting-publication-approval",
      pendingVerificationResume: {
        id: expect.stringMatching(/^revalidate_[A-Za-z0-9._-]{8,200}$/),
        stationId: agent.id,
        sourceAttemptId: "verify_passed",
      },
    });
    expect((await store.getJob(claimed.id, agent.organizationId))?.claimedBy)
      .toBeUndefined();

    const workAvailable: string[] = [];
    store.onDeveloperWorkAvailable((organizationId) => {
      workAvailable.push(organizationId);
    });
    await store.decideApproval(
      agent.organizationId,
      approval!.id,
      { decision: "approved" },
      "oidc:test:user",
    );
    expect(await store.getJob(claimed.id, agent.organizationId)).toMatchObject({
      state: "queued",
      pendingVerificationResume: {
        stationId: agent.id,
        sourceAttemptId: "verify_passed",
      },
    });
    expect(workAvailable).toContain(agent.organizationId);

    const resumed = await store.claimNextJob(
      agent.id,
      new Set(["acme/payments"]),
      agent.organizationId,
      45,
      10,
      { jobId: claimed.id },
    );
    await waitingForPublication(store, resumed!.id);
    const reused = await store.createApproval(
      agent,
      resumed!.id,
      "change-request-publication",
      "Publish verified fix",
    );
    expect(reused).toMatchObject({ id: approval!.id, status: "approved" });
    expect((await store.consumeApproval(
      agent,
      resumed!.id,
      reused!.id,
    ))?.status).toBe("consumed");
  });

  it("consumes a legacy timestamp-bound approval after identical revalidation", async () => {
    const store = await temporaryStore();
    const agent = await activeTestAgent(store, true);
    const claimed = await claimedJob(store, agent);
    await waitingForPublication(store, claimed.id);
    const approval = await store.createApproval(
      agent,
      claimed.id,
      "change-request-publication",
      "Publish verified fix",
    );
    const persisted = await store.backend.read() as BrokerData;
    const persistedJob = persisted.jobs.find((job) => job.id === claimed.id)!;
    const persistedApproval = persisted.approvals.find((candidate) =>
      candidate.id === approval!.id)!;
    const legacyDigest = createHash("sha256")
      .update(canonicalJson(persistedJob.verification))
      .digest("hex");
    if (persistedApproval.subject?.type === "change-request-publication") {
      persistedApproval.subject.verificationDigest = legacyDigest;
      persistedJob.approvalSubject = persistedApproval.subject;
    }
    await store.backend.write(persisted);

    await store.decideApproval(
      agent.organizationId,
      approval!.id,
      { decision: "approved" },
      "oidc:test:user",
    );
    const resumed = await store.claimNextJob(
      agent.id,
      new Set(["acme/payments"]),
      agent.organizationId,
      45,
      10,
      { jobId: claimed.id },
    );
    await waitingForPublication(
      store,
      resumed!.id,
      "1 file changed",
      "2026-08-02T08:00:00.000Z",
      "2026-08-02T08:04:00.000Z",
    );
    const reused = await store.createApproval(
      agent,
      resumed!.id,
      "change-request-publication",
      "Publish verified fix",
    );

    expect(reused).toMatchObject({ id: approval!.id, status: "approved" });
    expect((await store.consumeApproval(
      agent,
      resumed!.id,
      reused!.id,
    ))?.status).toBe("consumed");
  });

  it("uses exact PostgreSQL-style rows when deciding a parked approval", async () => {
    const directory = await mkdtemp(join(tmpdir(), "faultline-approval-scope-"));
    temporaryDirectories.push(directory);
    const inner = new FileStateBackend(join(directory, "store.json"));
    const writes: Array<StateTransactionScope | undefined> = [];
    const backend: StateBackend = {
      initialize: (document) => inner.initialize(document),
      read: (scope?: StateReadScope) => inner.read(scope),
      write: (document, scope) => {
        writes.push(scope);
        return inner.write(document, scope);
      },
      heartbeatAgentSession: (input) => inner.heartbeatAgentSession(input),
      listOrganizationIds: () => inner.listOrganizationIds(),
      listArtifactDeletionOrganizationIds: (now) =>
        inner.listArtifactDeletionOrganizationIds(now),
    };
    const store = new BrokerStore(backend);
    await store.initialize();
    const agent = await activeTestAgent(store, true);
    const claimed = await claimedJob(store, agent);
    await waitingForPublication(store, claimed.id);
    const approval = await store.createApproval(
      agent,
      claimed.id,
      "change-request-publication",
      "Publish verified fix",
    );
    writes.length = 0;

    await store.decideApproval(
      agent.organizationId,
      approval!.id,
      { decision: "approved" },
      "oidc:test:user",
    );

    expect(writes.at(-1)).toEqual({
      organizationId: agent.organizationId,
      collections: ["approvals", "jobs", "incidents", "audits"],
      appendOnlyCollections: ["audits"],
      locks: [
        { collection: "approvals", ids: [approval!.id] },
        { collection: "jobs", ids: [claimed.id] },
        { collection: "incidents", ids: [claimed.incidentId] },
      ],
    });
    expect(await store.getJob(claimed.id, agent.organizationId)).toMatchObject({
      state: "queued",
      pendingVerificationResume: { stationId: agent.id },
    });
  });

  it("reconciles an already-approved publication stranded in its wait state", async () => {
    const store = await temporaryStore();
    const agent = await activeTestAgent(store, true);
    const claimed = await claimedJob(store, agent);
    await waitingForPublication(store, claimed.id);
    const approval = await store.createApproval(
      agent,
      claimed.id,
      "change-request-publication",
      "Publish verified fix",
    );
    const persisted = await store.backend.read() as BrokerData;
    const strandedApproval = persisted.approvals.find((candidate) =>
      candidate.id === approval!.id);
    if (!strandedApproval) throw new Error("Expected approval fixture.");
    strandedApproval.status = "approved";
    strandedApproval.decidedAt = new Date().toISOString();
    strandedApproval.decidedBy = "oidc:test:user";
    await store.backend.write(persisted);

    expect(await store.reconcileApprovedParkedApprovals(
      agent.organizationId,
    )).toBe(1);
    expect(await store.getJob(claimed.id, agent.organizationId)).toMatchObject({
      state: "queued",
      message: "Publication approval granted; resuming on the owning station.",
    });
    const incidents = await store.listIncidents({
      organizationId: agent.organizationId,
      page: 1,
      pageSize: 20,
      sort: "newest",
    });
    expect(incidents.items.find((incident) =>
      incident.id === claimed.incidentId)).toMatchObject({
        state: "open",
        status: "queued",
      });
    expect(await store.reconcileApprovedParkedApprovals(
      agent.organizationId,
    )).toBe(0);
  });

  it("finishes a parked run as blocked when publication is rejected", async () => {
    const store = await temporaryStore();
    const agent = await activeTestAgent(store, true);
    const claimed = await claimedJob(store, agent);
    await waitingForPublication(store, claimed.id);
    const approval = await store.createApproval(
      agent,
      claimed.id,
      "change-request-publication",
      "Publish verified fix",
    );

    await store.decideApproval(
      agent.organizationId,
      approval!.id,
      { decision: "rejected" },
      "oidc:test:user",
    );

    const rejected = await store.getJob(claimed.id, agent.organizationId);
    expect(rejected).toMatchObject({
      state: "blocked",
      message: "Publication approval was rejected.",
    });
    expect(rejected?.claimedBy).toBeUndefined();
    expect(rejected?.pendingVerificationResume).toBeUndefined();
  });

  it("keeps rejected history while a retried operation requests a new decision", async () => {
    const store = await temporaryStore();
    const agent = await activeTestAgent(store);
    const claimed = await claimedJob(store, agent);
    await waitingForPublication(store, claimed.id);
    const rejected = await store.createApproval(
      agent,
      claimed.id,
      "change-request-publication",
      "Publish verified fix",
    );
    await store.decideApproval(
      agent.organizationId,
      rejected!.id,
      { decision: "rejected" },
      "oidc:test:user",
    );
    const retriedDecision = await store.createApproval(
      agent,
      claimed.id,
      "change-request-publication",
      "Publish verified fix after retry",
    );
    expect(retriedDecision).toMatchObject({ status: "pending" });
    expect(retriedDecision?.id).not.toBe(rejected?.id);
    expect((await store.listApprovals(agent.organizationId)).map(
      (approval) => approval.status,
    ).sort()).toEqual(["pending", "rejected"]);
  });

  it("lets a reassigned station consume the same approved operation", async () => {
    const store = await temporaryStore();
    const firstAgent = await activeTestAgent(store);
    const secondAgent = await activeTestAgent(store);
    const firstClaim = await claimedJob(store, firstAgent);
    await waitingForPublication(store, firstClaim.id);
    const approval = await store.createApproval(
      firstAgent,
      firstClaim.id,
      "change-request-publication",
      "Publish verified fix",
    );
    await store.decideApproval(
      firstAgent.organizationId,
      approval!.id,
      { decision: "approved" },
      "oidc:test:user",
    );
    await store.updateJob(firstClaim.id, {
      state: "failed",
      message: "Station stopped before publication.",
    }, {
      organizationId: firstAgent.organizationId,
      workerId: firstAgent.id,
      claimAttempt: firstClaim.attempts,
    });
    await store.retryJob(
      firstAgent.organizationId,
      firstClaim.id,
      "oidc:test:user",
    );
    const reassigned = await store.claimNextJob(
      secondAgent.id,
      new Set(["acme/payments"]),
      secondAgent.organizationId,
    );
    await waitingForPublication(store, reassigned!.id);
    const reused = await store.createApproval(
      secondAgent,
      reassigned!.id,
      "change-request-publication",
      "Resume verified publication",
    );
    const consumed = await store.consumeApproval(
      secondAgent,
      reassigned!.id,
      reused!.id,
    );
    expect(reused?.id).toBe(approval?.id);
    expect(consumed?.status).toBe("consumed");
  });

  it("cancels and audits a pending approval when its investigation fails", async () => {
    const store = await temporaryStore();
    const agent = await activeTestAgent(store);
    const claimed = await claimedJob(store, agent);
    await waitingForPublication(store, claimed.id);
    const approval = await store.createApproval(
      agent,
      claimed.id,
      "change-request-publication",
      "Publish verified fix",
    );
    await store.updateJob(claimed.id, {
      state: "failed",
      message: "Station execution limit exceeded.",
    }, {
      organizationId: agent.organizationId,
      workerId: agent.id,
      claimAttempt: claimed.attempts,
    });
    expect(await store.getApprovalDetail(
      approval!.id,
      agent.organizationId,
    )).toMatchObject({
      approval: {
        status: "cancelled",
        decisionReason: expect.stringMatching(/became failed/i),
      },
      actions: {
        approve: { allowed: false },
        reject: { allowed: false },
      },
    });
    expect((await store.listAudits(agent.organizationId)).some((audit) =>
      audit.action === "approval.cancelled"
      && audit.targetId === approval!.id)).toBe(true);
  });

  it("cancels a legacy stale approval when its failed investigation is retried", async () => {
    const store = await temporaryStore();
    const agent = await activeTestAgent(store);
    const claimed = await claimedJob(store, agent);
    await waitingForPublication(store, claimed.id);
    const approval = await store.createApproval(
      agent,
      claimed.id,
      "change-request-publication",
      "Publish verified fix",
    );
    const persisted = await store.backend.read() as BrokerData;
    const persistedJob = persisted.jobs.find((job) => job.id === claimed.id);
    if (!persistedJob) throw new Error("Expected persisted investigation.");
    persistedJob.state = "failed";
    persistedJob.leaseExpiresAt = undefined;
    await store.backend.write(persisted);

    await store.retryJob(
      agent.organizationId,
      claimed.id,
      "oidc:test:user",
    );

    expect(await store.getApprovalDetail(
      approval!.id,
      agent.organizationId,
    )).toMatchObject({
      approval: {
        status: "cancelled",
        decisionReason: expect.stringMatching(/retry invalidated/i),
      },
      job: { state: "queued" },
    });
  });

  it("refuses a decision while the run is outside the matching approval state", async () => {
    const store = await temporaryStore();
    const agent = await activeTestAgent(store);
    const claimed = await claimedJob(store, agent);
    await store.updateJob(claimed.id, {
      state: "claimed",
      message: "Evidence reported ahead of the approval request.",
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
      claimed.id,
      "change-request-publication",
      "Publish verified fix",
    );
    expect(await store.getApprovalDetail(
      approval!.id,
      agent.organizationId,
    )).toMatchObject({
      job: { state: "claimed" },
      actions: {
        approve: {
          allowed: false,
          reason: expect.stringMatching(/must be awaiting/i),
        },
      },
    });
    await expect(store.decideApproval(
      agent.organizationId,
      approval!.id,
      { decision: "approved" },
      "oidc:test:user",
    )).rejects.toThrow(/must be awaiting/i);
  });
});

async function waitingForPublication(
  store: BrokerStore,
  jobId: string,
  diffSummary = "1 file changed",
  verificationStartedAt = "2026-08-01T12:01:00.000Z",
  verificationCompletedAt = "2026-08-01T12:05:00.000Z",
): Promise<void> {
  const stationId = (await store.getJob(jobId))?.claimedBy
    ?? "dev_fixture";
  await store.updateJob(jobId, {
    state: "awaiting-publication-approval",
    message: "Verified fix is waiting for publication approval.",
    manifest: {
      capturedAt: "2026-08-01T12:00:00.000Z",
      files: [{ path: "src/settlement.ts", state: "modified" }],
      preexistingFiles: [],
      diffSummary,
    },
    verification: {
      tier: "full-suite",
      commands: [["npm", "run", "ci"]],
      commandResults: [],
      startedAt: verificationStartedAt,
      completedAt: verificationCompletedAt,
      passed: true,
      summary: "All suites passed.",
    },
    engineWorkspace: {
      status: "retained",
      stationId,
      retainedAt: "2026-08-01T12:00:00.000Z",
      baselineRevision: "1111111111111111111111111111111111111111",
    },
    patchDigest: "2".repeat(64),
    publicationPolicyHash: "3".repeat(64),
    verificationAttempts: [{
      id: "verify_passed",
      source: "initial",
      status: "passed",
      stationId,
      policyHash: "4".repeat(64),
      requestedAt: "2026-08-01T12:00:00.000Z",
      startedAt: "2026-08-01T12:01:00.000Z",
      completedAt: "2026-08-01T12:05:00.000Z",
      result: {
        tier: "full-suite",
        commands: [["npm", "run", "ci"]],
        commandResults: [],
        startedAt: "2026-08-01T12:01:00.000Z",
        completedAt: "2026-08-01T12:05:00.000Z",
        passed: true,
        summary: "All suites passed.",
      },
    }],
  });
}

async function claimedJob(store: BrokerStore, agent: AgentInventory) {
  const recorded = await store.recordError(observedError());
  const queued = await store.createJob(
    recorded.incident.id,
    agent.organizationId,
  );
  return (await store.claimNextJob(
    agent.id,
    new Set(["acme/payments"]),
    agent.organizationId,
    45,
    10,
    { jobId: queued!.id },
  ))!;
}

async function temporaryStore(): Promise<BrokerStore> {
  const directory = await mkdtemp(join(tmpdir(), "faultline-approvals-"));
  temporaryDirectories.push(directory);
  const store = new BrokerStore(join(directory, "store.json"));
  await store.initialize();
  return store;
}

async function activeTestAgent(
  store: BrokerStore,
  approvalParking = false,
): Promise<AgentInventory> {
  const enrollment = await store.createEnrollmentToken({
    organizationId: DEFAULT_ORGANIZATION_ID,
    agentType: "developer",
    actor: "portal:Admin",
  });
  const { publicKey } = generateKeyPairSync("ed25519");
  const agent = await store.enrollAgent({
    enrollmentToken: enrollment.token,
    displayName: "Developer station",
    publicKeyJwk: publicKey.export({ format: "jwk" }) as Record<string, unknown>,
    platform: { os: "linux", architecture: "x64", version: "test" },
    capabilities: [
      { id: "developer.status", version: 1 },
      { id: "engine.codex", version: 1 },
      { id: "provider.github", version: 1 },
      { id: "tracker.github", version: 1 },
      ...(approvalParking
        ? [{ id: "developer.investigation.approval-parking", version: 1 }]
        : []),
    ],
    supportedContractVersions: [CONTRACT_VERSION],
  });
  return (await store.setAgentStatus(
    DEFAULT_ORGANIZATION_ID,
    agent.id,
    "active",
    "portal:Admin",
  ))!;
}

function observedError(): ObservedError {
  return {
    organizationId: DEFAULT_ORGANIZATION_ID,
    source: "flat-file",
    service: "payments",
    environment: "production",
    severity: "critical",
    message: `Settlement timed out ${Math.random()}`,
    occurredAt: "2026-07-21T20:00:00.000Z",
    repository: { slug: "acme/payments" },
    attributes: {},
  };
}
