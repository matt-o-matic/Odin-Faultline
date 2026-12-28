import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  DEFAULT_ORGANIZATION_ID,
  type FatalClassification,
  type MiniTriageResult,
  type ObservedError,
  type TriageTask,
  type TriageTaskResult,
} from "@faultline/contracts";
import { BrokerStore } from "./store.js";
import { advanceRecurrence } from "./store-data.js";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(
    temporaryDirectories.splice(0).map((directory) =>
      rm(directory, { recursive: true, force: true })),
  );
});

describe("durable investigation promotion policy", () => {
  it("tracks an exact sliding window, including delayed and boundary events", () => {
    const first = advanceRecurrence(
      undefined,
      "2026-07-24T00:00:00.000Z",
      60,
    );
    const boundary = advanceRecurrence(
      first,
      "2026-07-24T01:00:00.000Z",
      60,
    );
    expect(boundary).toMatchObject({
      occurrences: 2,
      qualifiedAt: "2026-07-24T01:00:00.000Z",
    });

    const shifted = advanceRecurrence(
      boundary,
      "2026-07-24T01:59:00.000Z",
      60,
    );
    expect(shifted).toMatchObject({
      startedAt: "2026-07-24T01:00:00.000Z",
      lastOccurrenceAt: "2026-07-24T01:59:00.000Z",
      occurrences: 2,
      qualifiedAt: "2026-07-24T01:00:00.000Z",
    });

    const delayedWithinWindow = advanceRecurrence(
      shifted,
      "2026-07-24T01:30:00.000Z",
      60,
    );
    expect(delayedWithinWindow).toMatchObject({
      startedAt: "2026-07-24T01:00:00.000Z",
      lastOccurrenceAt: "2026-07-24T01:59:00.000Z",
      occurrences: 3,
    });

    const delayedOutsideWindow = advanceRecurrence(
      delayedWithinWindow,
      "2026-07-23T20:00:00.000Z",
      60,
    );
    expect(delayedOutsideWindow).toMatchObject({
      startedAt: "2026-07-24T01:00:00.000Z",
      lastOccurrenceAt: "2026-07-24T01:59:00.000Z",
      occurrences: 3,
    });
  });

  it("waits for first-occurrence mini triage before recurrence promotion", async () => {
    const { store } = await temporaryStore();
    await store.recordError(observedError());
    await store.recordError(observedError({
      occurredAt: "2026-07-24T00:05:00.000Z",
    }));
    const miniTask = await store.claimNextTriageTask(
      "dev_mini",
      DEFAULT_ORGANIZATION_ID,
    );
    const repeatTask = await store.claimNextTriageTask(
      "dev_nano",
      DEFAULT_ORGANIZATION_ID,
    );

    const early = await complete(
      store,
      repeatTask!,
      triageResult("non-fatal"),
    );
    expect(early?.incident?.triage?.state).toBe("pending");
    expect(early?.job).toBeUndefined();

    const promoted = await complete(
      store,
      miniTask!,
      triageResult("non-fatal", mini({
        severity: "warning",
        recovery: "recovered",
        userImpact: "none",
      })),
    );
    expect(promoted?.job).toMatchObject({
      state: "queued",
      promotionReason: "recurrence",
      priority: {
        computed: expect.any(Number),
        impactScore: 0,
      },
    });
    expect(promoted?.job?.priority?.computed).toBeGreaterThan(0);
  });

  it("promotes qualifying recurrence after terminal mini failure", async () => {
    const { store } = await temporaryStore();
    await store.recordError(observedError());
    await store.recordError(observedError({
      occurredAt: "2026-07-24T00:05:00.000Z",
    }));
    const miniTask = await store.claimNextTriageTask(
      "dev_mini",
      DEFAULT_ORGANIZATION_ID,
    );
    const repeatTask = await store.claimNextTriageTask(
      "dev_nano",
      DEFAULT_ORGANIZATION_ID,
    );
    await complete(store, repeatTask!, triageResult("non-fatal"));

    const failed = await store.updateTriageTask(miniTask!.id, {
      state: "failed",
      claimAttempt: miniTask!.attempts,
      reason: "Mini capability is temporarily unavailable.",
      retryable: false,
    });

    expect(failed?.incident?.triage).toMatchObject({
      state: "failed",
      failureReason: "Mini capability is temporarily unavailable.",
    });
    expect(failed?.job).toMatchObject({
      state: "queued",
      promotionReason: "recurrence",
    });
  });

  it("upgrades queued recurrence when later fatal evidence arrives", async () => {
    const { store } = await temporaryStore();
    await store.recordError(observedError());
    await store.recordError(observedError({
      occurredAt: "2026-07-24T00:05:00.000Z",
    }));
    const first = await store.claimNextTriageTask(
      "dev_first",
      DEFAULT_ORGANIZATION_ID,
    );
    const second = await store.claimNextTriageTask(
      "dev_second",
      DEFAULT_ORGANIZATION_ID,
    );
    const recurrence = await complete(
      store,
      first!,
      triageResult("non-fatal", mini()),
    );
    expect(recurrence?.job?.promotionReason).toBe("recurrence");

    const upgraded = await complete(
      store,
      second!,
      triageResult("fatal"),
    );
    expect(upgraded?.job?.id).toBe(recurrence?.job?.id);
    expect(upgraded?.job?.promotionReason).toBe("fatal");
    expect(upgraded?.incident?.promotionReason).toBe("fatal");
    const audits = await store.listAudits(DEFAULT_ORGANIZATION_ID);
    expect(audits.map((audit) => audit.action)).toEqual(
      expect.arrayContaining([
        "investigation.promote",
        "investigation.promotion.update",
      ]),
    );
  });

  it("orders manual work first, then computed signals, then age", async () => {
    const { store } = await temporaryStore();
    const manual = await promoteRecurringCleanup(
      store,
      "manual-low",
      "2026-07-24T01:00:00.000Z",
    );
    await store.setJobPriority(
      DEFAULT_ORGANIZATION_ID,
      manual.id,
      1,
      "oidc:test:admin",
    );
    const critical = await promoteFatal(
      store,
      "critical-high",
      "2026-07-24T02:00:00.000Z",
    );
    const olderTie = await promoteRecurringCleanup(
      store,
      "older-tie",
      "2026-07-24T03:00:00.000Z",
    );
    const newerTie = await promoteRecurringCleanup(
      store,
      "newer-tie",
      "2026-07-24T04:00:00.000Z",
    );

    const eligible = new Set(["acme/payments"]);
    expect((await store.claimNextJob(
      "dev_manual",
      eligible,
      DEFAULT_ORGANIZATION_ID,
    ))?.id).toBe(manual.id);
    expect((await store.claimNextJob(
      "dev_critical",
      eligible,
      DEFAULT_ORGANIZATION_ID,
    ))?.id).toBe(critical.id);
    expect((await store.claimNextJob(
      "dev_age_one",
      eligible,
      DEFAULT_ORGANIZATION_ID,
    ))?.id).toBe(olderTie.id);
    expect((await store.claimNextJob(
      "dev_age_two",
      eligible,
      DEFAULT_ORGANIZATION_ID,
    ))?.id).toBe(newerTie.id);
  });

  it("survives restart indefinitely and explicitly cleans only unclaimed tenant work", async () => {
    const fixture = await temporaryStore();
    const queued = await promoteFatal(
      fixture.store,
      "restart-queued",
      "2026-07-24T05:00:00.000Z",
    );
    const claimed = await promoteFatal(
      fixture.store,
      "restart-claimed",
      "2026-07-24T06:00:00.000Z",
    );
    await fixture.store.claimNextJob(
      "dev_claimed",
      new Set(["acme/payments"]),
      DEFAULT_ORGANIZATION_ID,
      3_600,
      1,
      { jobId: claimed.id },
    );

    const restarted = new BrokerStore(fixture.path);
    await restarted.initialize();
    expect((await restarted.getJob(queued.id))?.state).toBe("queued");
    expect(await restarted.removeQueuedJobs(
      "org_other",
      "oidc:other:admin",
      { scope: "all" },
    )).toEqual({ removed: 0 });
    expect(await restarted.removeQueuedJobs(
      DEFAULT_ORGANIZATION_ID,
      "oidc:test:admin",
      { scope: "all" },
    )).toEqual({ removed: 1 });
    expect(await restarted.getJob(queued.id)).toBeUndefined();
    expect((await restarted.getJob(claimed.id))?.state).toBe("claimed");
    expect((await restarted.listAudits(DEFAULT_ORGANIZATION_ID)).some(
      (audit) =>
        audit.action === "investigation.queue.cleanup"
        && audit.reason === "1 unclaimed item(s) removed",
    )).toBe(true);
  });

  it("rejects cross-tenant candidates and binds duplicate decisions to the reviewed reference", async () => {
    const { store } = await temporaryStore();
    const queued = await promoteFatal(
      store,
      "duplicate-tenant-boundary",
      "2026-07-24T07:00:00.000Z",
    );
    const claim = await store.claimNextJob(
      "dev_duplicate-boundary",
      new Set(["acme/payments"]),
      DEFAULT_ORGANIZATION_ID,
      60,
    );
    const ownership = {
      organizationId: DEFAULT_ORGANIZATION_ID,
      workerId: "dev_duplicate-boundary",
      claimAttempt: claim!.attempts,
    };
    await store.updateJob(
      queued.id,
      { state: "checking-duplicates" },
      ownership,
    );
    const candidate = {
      organizationId: DEFAULT_ORGANIZATION_ID,
      adapterId: "github" as const,
      kind: "issue" as const,
      externalId: "42",
      url: "https://github.com/acme/payments/issues/42",
      status: "OPEN",
      title: "Possible settlement duplicate",
    };
    await expect(store.updateJob(
      queued.id,
      {
        state: "possible-duplicate",
        duplicateCandidates: [{
          ...candidate,
          organizationId: "org_other",
        }],
      },
      ownership,
    )).rejects.toThrow(/job's organization/i);
    expect((await store.getJob(queued.id))?.state).toBe(
      "checking-duplicates",
    );
    await store.updateJob(
      queued.id,
      {
        state: "possible-duplicate",
        duplicateCandidates: [candidate],
      },
      ownership,
    );
    await expect(store.resolvePossibleDuplicate(
      DEFAULT_ORGANIZATION_ID,
      queued.id,
      {
        decision: "duplicate",
        selectedReference: {
          ...candidate,
          url: "https://attacker.invalid/forged",
        },
      },
      "oidc:test:operator",
    )).rejects.toThrow(/reviewed candidates/i);

    const resolved = await store.resolvePossibleDuplicate(
      DEFAULT_ORGANIZATION_ID,
      queued.id,
      { decision: "duplicate", selectedReference: candidate },
      "oidc:test:operator",
    );
    expect(resolved?.duplicateResolution).toMatchObject({
      decision: "duplicate",
      selectedReference: candidate,
    });
  });

  it("rejects a first-occurrence completion that omits required mini triage", async () => {
    const { store } = await temporaryStore();
    await store.recordError(observedError());
    const task = await store.claimNextTriageTask(
      "dev_invalid",
      DEFAULT_ORGANIZATION_ID,
    );
    await expect(complete(
      store,
      task!,
      triageResult("non-fatal"),
    )).rejects.toThrow(/cannot complete without.*mini/i);
    expect((await store.getTriageTask(task!.id))?.state).toBe("claimed");
  });
});

async function temporaryStore(): Promise<{
  store: BrokerStore;
  path: string;
}> {
  const directory = await mkdtemp(join(tmpdir(), "faultline-queue-policy-"));
  temporaryDirectories.push(directory);
  const path = join(directory, "store.json");
  const store = new BrokerStore(path);
  await store.initialize();
  return { store, path };
}

async function promoteFatal(
  store: BrokerStore,
  marker: string,
  occurredAt: string,
) {
  await store.recordError(observedError({
    message: `Error: ${marker}`,
    occurredAt,
  }));
  const task = await store.claimNextTriageTask(
    `triage_${marker}`,
    DEFAULT_ORGANIZATION_ID,
  );
  return (await complete(
    store,
    task!,
    triageResult("fatal", mini({
      severity: "critical",
      recovery: "unhandled",
      userImpact: "high",
    })),
  ))!.job!;
}

async function promoteRecurringCleanup(
  store: BrokerStore,
  marker: string,
  occurredAt: string,
) {
  const next = new Date(
    new Date(occurredAt).getTime() + 60_000,
  ).toISOString();
  await store.recordError(observedError({
    message: `Error: ${marker}`,
    occurredAt,
  }));
  const first = await store.claimNextTriageTask(
    `triage_${marker}_first`,
    DEFAULT_ORGANIZATION_ID,
  );
  await complete(
    store,
    first!,
    triageResult("non-fatal", mini({
      severity: "warning",
      recovery: "recovered",
      userImpact: "none",
    })),
  );
  await store.recordError(observedError({
    message: `Error: ${marker}`,
    occurredAt: next,
  }));
  const repeat = await store.claimNextTriageTask(
    `triage_${marker}_repeat`,
    DEFAULT_ORGANIZATION_ID,
  );
  return (await complete(
    store,
    repeat!,
    triageResult("non-fatal"),
  ))!.job!;
}

function complete(
  store: BrokerStore,
  task: TriageTask,
  result: TriageTaskResult,
) {
  return store.updateTriageTask(task.id, {
    state: "complete",
    claimAttempt: task.attempts,
    result,
  });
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
    message: "Error: settlement timed out",
    occurredAt: "2026-07-24T00:00:00.000Z",
    repository: { slug: "acme/payments" },
    attributes: {},
    ...overrides,
  };
}

function triageResult(
  classification: FatalClassification,
  miniResult?: MiniTriageResult,
): TriageTaskResult {
  return {
    engine: {
      adapterId: "codex",
      accountId: "acct_queue-policy",
    },
    nano: {
      classification,
      confidence: 0.91,
      rationale: "Queue policy test assessment.",
      resolvedModel: "test-nano",
    },
    mini: miniResult,
  };
}

function mini(
  overrides: Partial<MiniTriageResult> = {},
): MiniTriageResult {
  return {
    severity: "error",
    recovery: "unhandled",
    userImpact: "moderate",
    confidence: 0.85,
    rationale: "Queue policy mini triage.",
    resolvedModel: "test-mini",
    ...overrides,
  };
}
