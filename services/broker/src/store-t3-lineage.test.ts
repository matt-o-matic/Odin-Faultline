import { generateKeyPairSync } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DEFAULT_ORGANIZATION_ID,
  CONTRACT_VERSION,
  CommandEnvelopeSchema,
  InvestigationJobSchema,
  type AgentInventory,
  type ObservedError,
  type T3SessionReference,
} from "@faultline/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  FileStateBackend,
  type StateBackend,
  type StateReadScope,
  type StateTransactionScope,
} from "./state-backend.js";
import { BrokerStore } from "./store.js";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  vi.useRealTimers();
  await Promise.all(
    temporaryDirectories.splice(0).map((directory) =>
      rm(directory, { recursive: true, force: true })),
  );
});

describe("T3 session lineage and controls", () => {
  it("atomically controls T3, persists every session lineage page, and resumes after restart", async () => {
    const directory = await mkdtemp(join(tmpdir(), "faultline-t3-control-"));
    temporaryDirectories.push(directory);
    const path = join(directory, "store.json");
    const store = new BrokerStore(path);
    await store.initialize();
    const agent = await activeTestAgent(store);
    const staleTargetAgent = await activeTestAgent(store);
    const recorded = await store.recordError(observedError());
    const queued = await store.createJob(recorded.incident.id, DEFAULT_ORGANIZATION_ID);
    const claimed = await store.claimNextJob(
      agent.id,
      new Set(["acme/payments"]),
      DEFAULT_ORGANIZATION_ID,
    );
    const baseSession = t3Session(0, true);
    await store.updateJob(queued!.id, {
      state: "running-engine",
      engineId: "t3",
      engineSessionId: baseSession.sessionId,
      engineSessionResumable: true,
      t3ThreadId: baseSession.threadId,
      t3Sessions: [baseSession],
      engineWorkspace: {
        status: "retained",
        stationId: agent.id,
        retainedAt: baseSession.startedAt,
        baselineRevision: "a".repeat(40),
      },
    });

    const invalidTarget = controlCommand(queued!.id, agent.id, "pause-after-turn", "bad-target");
    invalidTarget.target = { kind: "device", deviceId: "device_missing" };
    await expect(store.requestT3PauseAfterTurn(
      DEFAULT_ORGANIZATION_ID,
      queued!.id,
      "oidc:test:admin",
      invalidTarget,
    )).rejects.toThrow(/must target an agent station/i);
    expect((await store.getJob(queued!.id))?.control).toBeUndefined();
    expect(await store.listCommands(DEFAULT_ORGANIZATION_ID)).toHaveLength(0);

    const pause = controlCommand(queued!.id, staleTargetAgent.id, "pause-after-turn", "pause-idempotent");
    await expect(store.requestT3PauseAfterTurn(
      DEFAULT_ORGANIZATION_ID,
      queued!.id,
      "oidc:test:admin",
      pause,
    )).resolves.toMatchObject({
      job: { control: "operator", t3Automation: { mode: "pause-after-turn" } },
    });
    await store.requestT3PauseAfterTurn(
      DEFAULT_ORGANIZATION_ID,
      queued!.id,
      "oidc:test:admin",
      pause,
    );
    expect(await store.listCommands(DEFAULT_ORGANIZATION_ID)).toHaveLength(1);
    expect((await store.listCommands(DEFAULT_ORGANIZATION_ID))[0]?.envelope.target).toEqual({
      kind: "agent",
      agentId: agent.id,
    });

    const beforeEnqueueFailure = await store.getJob(queued!.id);
    const quotaLimitedStore = new BrokerStore(path, {
      tenantLimits: { pendingCommands: 1 },
    });
    await quotaLimitedStore.initialize();
    await expect(quotaLimitedStore.requestT3StopNow(
      DEFAULT_ORGANIZATION_ID,
      queued!.id,
      "oidc:test:admin",
      controlCommand(queued!.id, agent.id, "stop-now", "stop-quota-rejected"),
    )).rejects.toThrow(/quota|pending command/i);
    expect(await quotaLimitedStore.getJob(queued!.id)).toMatchObject({
      state: beforeEnqueueFailure?.state,
      control: beforeEnqueueFailure?.control,
      t3Automation: beforeEnqueueFailure?.t3Automation,
    });
    expect(await quotaLimitedStore.listCommands(DEFAULT_ORGANIZATION_ID)).toHaveLength(1);

    const stop = controlCommand(queued!.id, agent.id, "stop-now", "stop-idempotent");
    await expect(store.requestT3StopNow(
      DEFAULT_ORGANIZATION_ID,
      queued!.id,
      "oidc:test:admin",
      stop,
    )).resolves.toMatchObject({
      job: { control: "operator", t3Automation: { mode: "paused" } },
      interrupt: true,
    });
    const activeResume = controlCommand(queued!.id, staleTargetAgent.id, "resume-automation", "resume-active");
    await expect(store.resumeT3Automation(
      DEFAULT_ORGANIZATION_ID,
      queued!.id,
      "oidc:test:admin",
      activeResume,
    )).resolves.toMatchObject({
      active: true,
      job: { control: "automatic", t3Automation: { mode: "enabled" } },
    });
    expect((await store.listCommands(DEFAULT_ORGANIZATION_ID)).at(-1)?.envelope.target).toEqual({
      kind: "agent",
      agentId: agent.id,
    });
    await store.requestT3StopNow(
      DEFAULT_ORGANIZATION_ID,
      queued!.id,
      "oidc:test:admin",
      controlCommand(queued!.id, staleTargetAgent.id, "stop-now", "stop-after-resume"),
    );
    await store.updateJob(queued!.id, {
      state: "blocked",
      message: "The active T3 turn was interrupted and retained.",
      t3Automation: {
        mode: "paused",
        requestedBy: "oidc:test:admin",
        requestedAt: baseSession.startedAt,
        reason: "stop-now",
        cursor: baseSession.cursor,
        gapDetected: false,
        lastSyncedAt: baseSession.startedAt,
      },
    }, {
      organizationId: DEFAULT_ORGANIZATION_ID,
      workerId: agent.id,
      claimAttempt: claimed!.attempts,
    });

    for (let index = 0; index < 51; index += 1) {
      const updated = await store.updateJob(queued!.id, {
        state: "blocked",
        engineId: "t3",
        engineSessionId: `thread_t3_${index}`,
        t3ThreadId: `thread_t3_${index}`,
        t3EventCursor: index,
        t3Sessions: [t3Session(index, index === 50)],
      });
      expect(updated).toBeDefined();
    }

    const firstPage = await store.listT3Sessions(DEFAULT_ORGANIZATION_ID, queued!.id, { limit: 25 });
    const secondPage = await store.listT3Sessions(DEFAULT_ORGANIZATION_ID, queued!.id, {
      cursor: firstPage.nextCursor,
      limit: 25,
    });
    const thirdPage = await store.listT3Sessions(DEFAULT_ORGANIZATION_ID, queued!.id, {
      cursor: secondPage.nextCursor,
      limit: 25,
    });
    const allSessions = [...firstPage.items, ...secondPage.items, ...thirdPage.items];
    expect(allSessions).toHaveLength(51);
    expect(allSessions.filter((session) => session.active)).toHaveLength(1);
    expect(allSessions.at(-1)).toMatchObject({
      sessionId: "thread_t3_50",
      active: true,
      modelId: "gpt-5.6-luna",
      reasoningEffort: "max",
    });
    expect((await store.getJob(queued!.id))?.t3Sessions).toHaveLength(1);

    await store.updateJob(queued!.id, {
      state: "blocked",
      engineId: "t3",
      engineSessionId: "thread_t3_route_change",
      t3ThreadId: "thread_t3_route_change",
      t3EventCursor: 52,
      t3Sessions: [t3Session(52, true, "completed", "route_changed", "thread_t3_route_change")],
    });
    const afterRouteChange = await store.listT3Sessions(DEFAULT_ORGANIZATION_ID, queued!.id, { limit: 100 });
    expect(afterRouteChange.items.filter((session) => session.active)).toHaveLength(1);
    expect(afterRouteChange.items.at(-1)).toMatchObject({
      sessionId: "thread_t3_route_change",
      status: "completed",
      active: true,
      routeSelectionId: "route_changed",
    });
    expect(afterRouteChange.items.find((session) => session.sessionId === "thread_t3_50")?.active).toBe(false);

    const restarted = new BrokerStore(path);
    await restarted.initialize();
    expect(await restarted.listT3Sessions(DEFAULT_ORGANIZATION_ID, queued!.id, { limit: 100 }))
      .toMatchObject({ items: expect.arrayContaining([expect.objectContaining({ sessionId: "thread_t3_50" })]) });
    const resumed = await restarted.resumeT3Automation(
      DEFAULT_ORGANIZATION_ID,
      queued!.id,
      "oidc:test:admin",
    );
    expect(resumed).toMatchObject({
      active: false,
      job: {
        state: "queued",
        control: "automatic",
        pendingEngineFollowUp: { stationId: agent.id },
      },
    });
    const persisted = InvestigationJobSchema.parse(await restarted.getJob(queued!.id));
    expect(persisted.pendingEngineFollowUp?.id).toMatch(/^followup_[A-Za-z0-9._-]{8,200}$/);
    const claimedAgain = await restarted.claimNextJob(
      agent.id,
      new Set(["acme/payments"]),
      DEFAULT_ORGANIZATION_ID,
    );
    expect(claimedAgain).toMatchObject({
      id: queued!.id,
      state: "claimed",
      engineSessionId: "thread_t3_route_change",
      pendingEngineFollowUp: { id: persisted.pendingEngineFollowUp?.id },
    });
    const reloadedAfterClaim = new BrokerStore(path);
    await reloadedAfterClaim.initialize();
    expect(InvestigationJobSchema.parse(await reloadedAfterClaim.getJob(queued!.id))).toMatchObject({
      state: "claimed",
      engineSessionId: "thread_t3_route_change",
      pendingEngineFollowUp: { id: persisted.pendingEngineFollowUp?.id },
    });
  });

  it("shares one on-demand watcher and invalidates stale verification after direct T3 changes", async () => {
    const directory = await mkdtemp(join(tmpdir(), "faultline-t3-sync-"));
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
    const session = t3Session(10, true, "completed");
    const verifiedAt = new Date().toISOString();
    await store.updateJob(queued!.id, {
      state: "complete",
      engineId: "t3",
      engineSessionId: session.sessionId,
      engineSessionResumable: true,
      t3ThreadId: session.threadId,
      t3EventCursor: session.cursor,
      t3Sessions: [session],
      engineWorkspace: {
        status: "retained",
        stationId: agent.id,
        retainedAt: verifiedAt,
        baselineRevision: "a".repeat(40),
      },
      patchDigest: "a".repeat(64),
      verification: {
        tier: "full-suite",
        commands: [["npm", "test"]],
        commandResults: [],
        startedAt: verifiedAt,
        completedAt: verifiedAt,
        passed: true,
        summary: "Verified before direct T3 activity.",
      },
    });
    const lastUserActivityAt = (await store.getJob(queued!.id))!.updatedAt;

    const first = await store.requestT3Sync(
      DEFAULT_ORGANIZATION_ID,
      queued!.id,
      "view_first_fixture",
      "oidc:test:admin",
      syncCommand(queued!.id, agent.id, "first"),
    );
    expect(writes.at(-1)?.locks).toContainEqual({
      collection: "agents",
      ids: [agent.id],
    });
    expect(writes.at(-1)?.locks).toContainEqual(expect.objectContaining({
      collection: "commands",
      ids: [expect.any(String)],
    }));
    const second = await store.requestT3Sync(
      DEFAULT_ORGANIZATION_ID,
      queued!.id,
      "view_second_fixture",
      "oidc:test:viewer",
      syncCommand(queued!.id, agent.id, "second"),
    );

    expect(first?.job.t3Sync?.status).toBe("syncing");
    expect(first?.job.updatedAt).toBe(lastUserActivityAt);
    expect(second).toBeDefined();
    expect(first?.viewers.map((viewer) => viewer.actor)).toEqual(["oidc:test:admin"]);
    expect(second?.viewers.map((viewer) => viewer.actor)).toEqual(["oidc:test:admin", "oidc:test:viewer"]);
    expect(second?.viewers.every((viewer) => !Object.hasOwn(viewer, "viewerId"))).toBe(true);
    expect(await store.listCommands(DEFAULT_ORGANIZATION_ID)).toHaveLength(1);
    vi.useFakeTimers();
    vi.setSystemTime(Date.now() + 20_000);
    await store.requestT3Sync(
      DEFAULT_ORGANIZATION_ID,
      queued!.id,
      "view_first_fixture",
      "oidc:test:admin",
      syncCommand(queued!.id, agent.id, "heartbeat"),
    );
    expect(await store.listCommands(DEFAULT_ORGANIZATION_ID)).toHaveLength(1);
    vi.setSystemTime(Date.now() + 11_000);
    const expiredViewer = await store.requestT3Sync(
      DEFAULT_ORGANIZATION_ID, queued!.id, "view_first_fixture", "oidc:test:admin",
      syncCommand(queued!.id, agent.id, "presence-expiry"), false,
    );
    expect(expiredViewer?.viewers.map((viewer) => viewer.actor)).toEqual(["oidc:test:admin"]);
    await store.requestT3Sync(
      DEFAULT_ORGANIZATION_ID, queued!.id, "view_second_fixture", "oidc:test:viewer",
      syncCommand(queued!.id, agent.id, "presence-return"), false,
    );
    vi.useRealTimers();
    expect(await store.listActiveT3SyncDemands(agent)).toHaveLength(1);

    const syncedAt = new Date(Date.now() + 1_000).toISOString();
    await store.updateT3Sync(agent, queued!.id, {
      status: "error",
      syncedAt,
      detail: "Transient synchronization failure.",
    });
    expect((await store.getJob(queued!.id))?.updatedAt)
      .toBe(lastUserActivityAt);
    await store.updateT3Sync(agent, queued!.id, {
      status: "current",
      syncedAt,
      t3Session: { ...session, cursor: 20 },
      patchDigest: "b".repeat(64),
      manifest: {
        capturedAt: syncedAt,
        files: [{ path: "src/direct-t3-change.ts", state: "modified" }],
        preexistingFiles: [],
        diffSummary: "1 file changed",
      },
    });
    const changed = await store.getJob(queued!.id);
    expect(changed?.updatedAt).toBe(syncedAt);
    expect(changed?.verification).toBeUndefined();
    expect(changed).toMatchObject({
      t3Sync: {
        status: "current",
        verificationStale: true,
        workspaceChangedAt: syncedAt,
      },
    });

    await store.updateJob(queued!.id, {
      state: "complete",
      verification: {
        tier: "full-suite",
        commands: [["npm", "test"]],
        commandResults: [],
        startedAt: syncedAt,
        completedAt: syncedAt,
        passed: true,
        summary: "Re-verified after direct T3 activity.",
      },
    });
    expect((await store.getJob(queued!.id))?.t3Sync?.verificationStale)
      .toBe(false);
    const verifiedUserActivityAt = (await store.getJob(queued!.id))!.updatedAt;

    await store.releaseT3Sync(
      DEFAULT_ORGANIZATION_ID,
      queued!.id,
      "view_first_fixture",
    );
    expect((await store.getJob(queued!.id))?.t3Sync?.status).toBe("current");
    await store.releaseT3Sync(
      DEFAULT_ORGANIZATION_ID,
      queued!.id,
      "view_second_fixture",
      syncStopCommand(queued!.id, agent.id),
    );
    expect((await store.getJob(queued!.id))?.t3Sync?.status).toBe("idle");
    expect((await store.getJob(queued!.id))?.updatedAt)
      .toBe(verifiedUserActivityAt);
    expect((await store.listCommands(DEFAULT_ORGANIZATION_ID)).some(
      (command) => command.envelope.type === "developer.investigation.sync-session.stop",
    )).toBe(true);
  });
});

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
    publicKeyJwk: publicKey.export({ format: "jwk" }) as Record<string, unknown>,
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

function observedError(overrides: Partial<ObservedError> = {}): ObservedError {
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

function controlCommand(
  jobId: string,
  agentId: string,
  action: "pause-after-turn" | "stop-now" | "resume-automation",
  idempotencyKey: string,
) {
  const now = "2026-08-04T16:00:00.000Z";
  const type = `developer.investigation.${action}` as const;
  return CommandEnvelopeSchema.parse({
    schemaVersion: CONTRACT_VERSION,
    commandId: `cmd_${action}_${idempotencyKey}`,
    organizationId: DEFAULT_ORGANIZATION_ID,
    target: { kind: "agent", agentId },
    type,
    payload: { type, data: { runId: jobId } },
    requestedBy: "oidc:test:admin",
    requestedAt: now,
    expiresAt: "2026-08-04T16:10:00.000Z",
    idempotencyKey,
    correlationId: `job_${jobId}`,
    traceId: `trace_${idempotencyKey}`,
    approvalIds: [],
  });
}

function syncCommand(jobId: string, agentId: string, key: string) {
  const requestedAt = new Date();
  const type = "developer.investigation.sync-session" as const;
  return CommandEnvelopeSchema.parse({
    schemaVersion: CONTRACT_VERSION,
    commandId: `cmd_sync_${key}`,
    organizationId: DEFAULT_ORGANIZATION_ID,
    target: { kind: "agent", agentId },
    type,
    payload: { type, data: { runId: jobId } },
    requestedBy: "oidc:test:admin",
    requestedAt: requestedAt.toISOString(),
    expiresAt: new Date(requestedAt.getTime() + 60_000).toISOString(),
    idempotencyKey: `t3-sync-${key}`,
    correlationId: `job_${jobId}`,
    traceId: `trace_sync_${key}`,
    approvalIds: [],
  });
}

function syncStopCommand(jobId: string, agentId: string) {
  const requestedAt = new Date();
  const type = "developer.investigation.sync-session.stop" as const;
  return CommandEnvelopeSchema.parse({
    schemaVersion: CONTRACT_VERSION,
    commandId: "cmd_sync_stop_fixture",
    organizationId: DEFAULT_ORGANIZATION_ID,
    target: { kind: "agent", agentId },
    type,
    payload: { type, data: { runId: jobId } },
    requestedBy: "oidc:test:admin",
    requestedAt: requestedAt.toISOString(),
    expiresAt: new Date(requestedAt.getTime() + 60_000).toISOString(),
    idempotencyKey: "t3-sync-stop-fixture",
    correlationId: `job_${jobId}`,
    traceId: "trace_sync_stop_fixture",
    approvalIds: [],
  });
}

function t3Session(
  index: number,
  active: boolean,
  status: T3SessionReference["status"] = active ? "running" : "interrupted",
  routeSelectionId = "route_fixture",
  sessionId = `thread_t3_${index}`,
): T3SessionReference {
  const startedAt = new Date(Date.parse("2026-08-04T16:00:00.000Z") + index * 1_000)
    .toISOString();
  return {
    sessionId,
    environmentId: "env_fixture",
    projectId: "project_fixture",
    threadId: sessionId,
    adapterId: "t3",
    accountId: "provider_fixture",
    modelId: "gpt-5.6-luna",
    reasoningEffort: "max",
    worktreePath: "/tmp/faultline-t3",
    routeSelectionId,
    runtimeMode: "auto-accept-edits",
    interactionMode: "default",
    commandLedger: [],
    status,
    active,
    cursor: index,
    cursorState: "continuous",
    gapDetected: false,
    archiveComplete: true,
    startedAt,
    ...(status === "running" ? {} : { endedAt: startedAt }),
    t3Url: "https://t3.example.test",
  };
}
