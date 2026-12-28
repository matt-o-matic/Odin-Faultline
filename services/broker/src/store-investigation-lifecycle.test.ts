import {
  generateKeyPairSync,
} from "node:crypto";
import {
  mkdtemp,
  rm,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CONTRACT_VERSION,
  DEFAULT_ORGANIZATION_ID,
  type AgentInventory,
  type ObservedError,
} from "@faultline/contracts";
import {
  afterEach,
  describe,
  expect,
  it,
} from "vitest";
import { BrokerStore } from "./store.js";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((directory) =>
    rm(directory, { recursive: true, force: true })));
});

describe("investigation lifecycle persistence", () => {
  it("preserves the operator duplicate override on a replacement retry", async () => {
    const store = await temporaryStore();
    const providerState = await store.saveProviderRegistration({
      adapterId: "github",
      label: "Test GitHub",
      baseUrl: "https://github.com",
      enabled: true,
    }, "oidc:test:operator", DEFAULT_ORGANIZATION_ID);
    const registration = providerState.configuration.providerRegistrations[0]!;
    await store.saveRepositoryPolicy({
      slug: "acme/payments",
      defaultBranch: "main",
      testCommands: [],
      scm: { adapterId: "github", registrationId: registration.id },
      tracker: { adapterId: "github", registrationId: registration.id },
      associations: { services: ["payments"], processes: [], logPaths: [] },
    }, "oidc:test:operator", DEFAULT_ORGANIZATION_ID);
    await store.saveRepositoryPolicy({
      slug: "acme/payments-next",
      defaultBranch: "main",
      testCommands: [],
      scm: { adapterId: "github", registrationId: registration.id },
      tracker: { adapterId: "github", registrationId: registration.id },
      associations: { services: [], processes: [], logPaths: [] },
    }, "oidc:test:operator", DEFAULT_ORGANIZATION_ID);
    const promoted = await promoteError(store);
    await store.updateJob(promoted.id, {
      state: "duplicate",
      message: "Matched an existing open tracker item with 100% confidence.",
    });

    const restarted = await store.retryJob(
      DEFAULT_ORGANIZATION_ID,
      promoted.id,
      "oidc:test:operator",
      undefined,
      {
        actor: "oidc:test:operator",
        repositorySlug: "acme/payments-next",
      },
    );

    expect(restarted).toMatchObject({
      state: "queued",
      repositorySlug: "acme/payments-next",
      duplicateResolution: {
        decision: "novel",
        actor: "oidc:test:operator",
      },
    });
    expect(restarted?.id).not.toBe(promoted.id);
  });

  it("requeues resolved duplicates for reopening or a fresh issue", async () => {
    const store = await temporaryStore();
    const promoted = await promoteError(store);
    const candidate = {
      organizationId: DEFAULT_ORGANIZATION_ID,
      adapterId: "github" as const,
      kind: "issue" as const,
      externalId: "42",
      url: "https://github.com/acme/payments/issues/42",
      status: "CLOSED",
      title: "Previously resolved failure",
    };
    await store.updateJob(promoted.id, {
      state: "possible-duplicate",
      duplicateCandidates: [candidate],
    });

    const reopened = await store.resolvePossibleDuplicate(
      DEFAULT_ORGANIZATION_ID,
      promoted.id,
      { decision: "reopen", selectedReference: candidate },
      "oidc:test:operator",
    );
    expect(reopened).toMatchObject({
      state: "queued",
      duplicateResolution: { decision: "reopen" },
    });
    await store.updateJob(promoted.id, {
      state: "possible-duplicate",
      duplicateCandidates: [{ ...candidate, status: "OPEN" }],
    });
    const fresh = await store.resolvePossibleDuplicate(
      DEFAULT_ORGANIZATION_ID,
      promoted.id,
      { decision: "new-issue", selectedReference: candidate },
      "oidc:test:operator",
    );
    expect(fresh).toMatchObject({
      state: "queued",
      duplicateResolution: { decision: "new-issue" },
    });
  });

  it("parks a recurrence decision unclaimed and requeues it when reopened", async () => {
    const store = await temporaryStore();
    const promoted = await promoteError(store);
    const candidate = {
      organizationId: DEFAULT_ORGANIZATION_ID,
      adapterId: "github" as const,
      kind: "issue" as const,
      externalId: "42",
      url: "https://github.com/acme/payments/issues/42",
      status: "CLOSED",
      title: "Previously resolved failure",
    };
    const parked = await store.updateJob(promoted.id, {
      state: "awaiting-recurrence-decision",
      duplicateCandidates: [candidate],
      recurrenceContext: {
        reference: candidate,
        canReopen: true,
        detectedAt: "2026-08-01T12:00:00.000Z",
      },
    });
    expect(parked).toMatchObject({
      state: "awaiting-recurrence-decision",
      claimedBy: undefined,
      leaseExpiresAt: undefined,
    });
    const detail = await store.getRunDetail(
      promoted.id, DEFAULT_ORGANIZATION_ID);
    expect(detail?.mode).toBe("decision-recurrence");
    expect(detail?.actions.recurrenceReopen?.allowed).toBe(true);
    expect(detail?.actions.recurrenceCreateNew?.allowed).toBe(true);

    const reopened = await store.resolvePossibleDuplicate(
      DEFAULT_ORGANIZATION_ID,
      promoted.id,
      { decision: "reopen", selectedReference: candidate },
      "oidc:test:operator",
    );
    expect(reopened).toMatchObject({
      state: "queued",
      duplicateResolution: {
        decision: "reopen",
        selectedReference: { externalId: "42" },
      },
    });
  });

  it("refuses reopen when the provider cannot reopen and refuses non-recurrence decisions", async () => {
    const store = await temporaryStore();
    const promoted = await promoteError(store);
    const candidate = {
      organizationId: DEFAULT_ORGANIZATION_ID,
      adapterId: "jira" as const,
      kind: "work-item" as const,
      externalId: "PAY-7",
      url: "https://example.atlassian.net/browse/PAY-7",
      status: "Done",
      title: "Previously resolved failure",
    };
    await store.updateJob(promoted.id, {
      state: "awaiting-recurrence-decision",
      duplicateCandidates: [candidate],
      recurrenceContext: {
        reference: candidate,
        canReopen: false,
        detectedAt: "2026-08-01T12:00:00.000Z",
      },
    });
    const detail = await store.getRunDetail(
      promoted.id, DEFAULT_ORGANIZATION_ID);
    expect(detail?.actions.recurrenceReopen).toBeUndefined();
    expect(detail?.actions.recurrenceCreateNew?.allowed).toBe(true);

    await expect(store.resolvePossibleDuplicate(
      DEFAULT_ORGANIZATION_ID,
      promoted.id,
      { decision: "reopen", selectedReference: candidate },
      "oidc:test:operator",
    )).rejects.toThrow(/cannot be reopened/);
    await expect(store.resolvePossibleDuplicate(
      DEFAULT_ORGANIZATION_ID,
      promoted.id,
      { decision: "novel" },
      "oidc:test:operator",
    )).rejects.toThrow(/must either reopen/);

    const fresh = await store.resolvePossibleDuplicate(
      DEFAULT_ORGANIZATION_ID,
      promoted.id,
      { decision: "new-issue", selectedReference: candidate },
      "oidc:test:operator",
    );
    expect(fresh).toMatchObject({
      state: "queued",
      duplicateResolution: { decision: "new-issue" },
    });
  });

  it("schedules future cleanup when completion records Codex, issue, and pull request identities", async () => {
    const store = await temporaryStore();
    const agent = await activeDeveloper(store);
    const promoted = await promoteError(store);
    const claimed = await store.claimNextJob(
      agent.id,
      new Set(["acme/payments"]),
      agent.organizationId,
      60,
      1,
    );
    expect(claimed?.id).toBe(promoted.id);
    expect(await store.getAgentInvestigationResult(agent, claimed!.id))
      .toMatchObject({ job: { id: claimed!.id }, incident: { id: promoted.incidentId } });
    expect(await store.setInvestigationComment(agent, claimed!.id, {
      status: "synchronized",
      attempts: 1,
      contentSha256: "a".repeat(64),
      lastAttemptAt: new Date().toISOString(),
      synchronizedAt: new Date().toISOString(),
    })).toMatchObject({
      investigationComment: { status: "synchronized" },
    });
    const claim = {
      organizationId: agent.organizationId,
      workerId: agent.id,
      claimAttempt: claimed!.attempts,
    };
    for (const state of [
      "checking-duplicates",
      "preparing-worktree",
      "running-engine",
      "verifying",
    ] as const) {
      await store.updateJob(claimed!.id, { state }, claim);
    }
    const completed = await store.updateJob(claimed!.id, {
      state: "complete",
      engineId: "codex",
      engineSessionId: "thread_cleanup",
      engineWorkspace: {
        status: "retained",
        stationId: agent.id,
        retainedAt: new Date().toISOString(),
      },
      providerReferences: [{
        organizationId: agent.organizationId,
        adapterId: "github",
        kind: "issue",
        externalId: "42",
        url: "https://github.com/acme/payments/issues/42",
        status: "OPEN",
      }, {
        organizationId: agent.organizationId,
        adapterId: "github",
        kind: "pull-request",
        externalId: "84",
        url: "https://github.com/acme/payments/pull/84",
        status: "OPEN",
      }],
    }, claim);

    expect(completed?.sessionCleanup).toMatchObject({
      status: "pending",
      attempts: 0,
      archivedSessionIds: [],
    });
    expect(new Date(completed!.sessionCleanup!.nextCheckAt).getTime())
      .toBeGreaterThan(new Date(completed!.updatedAt).getTime());

    const lastUserActivityAt = completed!.updatedAt;
    await store.setSessionCleanup(agent, claimed!.id, {
      cleanup: {
        ...completed!.sessionCleanup!,
        attempts: 1,
        lastCheckedAt: new Date().toISOString(),
        nextCheckAt: new Date(Date.now() + 10 * 60_000).toISOString(),
      },
    });
    expect((await store.getJob(claimed!.id))?.updatedAt)
      .toBe(lastUserActivityAt);
    const refs = completed!.providerReferences;
    await store.setSessionCleanup(agent, claimed!.id, {
      cleanup: { ...completed!.sessionCleanup!, status: "timed-out", attempts: 20,
        lastCheckedAt: new Date(Date.now() - 301_000).toISOString(),
        nextCheckAt: new Date(Date.now() + 86_400_000).toISOString() },
    });
    expect((await store.listSessionCleanupCandidates(agent)).map(({ job }) => job.id)).toContain(claimed!.id);
    for (const status of ["OPEN", "CLOSED", "MERGED"]) {
      await store.setSessionCleanup(agent, claimed!.id, {
        cleanup: { ...completed!.sessionCleanup!, lastCheckedAt: new Date().toISOString() },
        providerReferences: refs.map((reference) => reference.kind === "pull-request"
          ? { ...reference, status } : reference),
      });
      const detail = await store.getRunDetail(claimed!.id, agent.organizationId);
      expect(detail?.incident.state).toBe(status === "MERGED" ? "closed" : "active");
      if (status === "MERGED") expect(detail?.incident.closure?.note).toContain("merged");
    }
  });
});

async function temporaryStore(): Promise<BrokerStore> {
  const directory = await mkdtemp(join(tmpdir(), "faultline-lifecycle-"));
  temporaryDirectories.push(directory);
  const store = new BrokerStore(join(directory, "store.json"));
  await store.initialize();
  return store;
}

async function promoteError(store: BrokerStore) {
  await store.recordError(observedError());
  const task = await store.claimNextTriageTask(
    "triage-worker",
    DEFAULT_ORGANIZATION_ID,
  );
  const result = await store.updateTriageTask(task!.id, {
    state: "complete",
    claimAttempt: task!.attempts,
    result: {
      engine: { adapterId: "codex", accountId: "acct_test" },
      nano: {
        classification: "fatal",
        confidence: 0.91,
        rationale: "Fatal production error.",
        resolvedModel: "test-nano",
      },
      mini: {
        severity: "error",
        recovery: "unhandled",
        userImpact: "moderate",
        confidence: 0.85,
        rationale: "Developer investigation required.",
        resolvedModel: "test-mini",
      },
    },
  });
  return result!.job!;
}

async function activeDeveloper(store: BrokerStore): Promise<AgentInventory> {
  const enrollment = await store.createEnrollmentToken({
    organizationId: DEFAULT_ORGANIZATION_ID,
    agentType: "developer",
    actor: "portal:Admin",
  });
  const { publicKey } = generateKeyPairSync("ed25519");
  const agent = await store.enrollAgent({
    enrollmentToken: enrollment.token,
    displayName: "Developer station",
    publicKeyJwk: publicKey.export({
      format: "jwk",
    }) as Record<string, unknown>,
    platform: { os: "linux", architecture: "x64", version: "test" },
    capabilities: [
      { id: "developer.status", version: 1 },
      { id: "engine.codex", version: 1 },
      { id: "provider.github", version: 1 },
      { id: "tracker.github", version: 1 },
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
    message: "Error: settlement timed out",
    occurredAt: "2026-07-21T20:00:00.000Z",
    repository: { slug: "acme/payments" },
    attributes: {},
  };
}
