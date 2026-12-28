import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  DEFAULT_ORGANIZATION_ID,
  type FatalClassification,
  type ObservedError,
  type TriageTask,
  type TriageTaskResult,
} from "@faultline/contracts";
import { BrokerStore } from "./store.js";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(
    temporaryDirectories.splice(0).map((directory) =>
      rm(directory, { recursive: true, force: true })),
  );
});

describe("lightweight triage persistence", () => {
  it("classifies only production/staging events and schedules mini once during rapid recurrence", async () => {
    const store = await temporaryStore();
    const development = await store.recordError(
      observedError({ environment: "development", service: "development-api" }),
    );
    expect(development.triageTask).toBeUndefined();
    expect(development.incident.triage).toBeUndefined();

    const first = await store.recordError(observedError());
    const second = await store.recordError(
      observedError({ occurredAt: "2026-07-24T00:01:00.000Z" }),
    );
    const staging = await store.recordError(
      observedError({ environment: "staging", service: "staging-api" }),
    );

    expect(first.triageTask?.includeMini).toBe(true);
    expect(second.triageTask?.includeMini).toBe(false);
    expect(staging.triageTask?.includeMini).toBe(true);

    const nanoOnly = await store.claimNextTriageTask(
      "dev_nano",
      DEFAULT_ORGANIZATION_ID,
      300,
      { nanoClass: true, miniClass: false },
    );
    expect(nanoOnly?.id).toBe(second.triageTask?.id);

    const fullClassifier = await store.claimNextTriageTask(
      "dev_full",
      DEFAULT_ORGANIZATION_ID,
      300,
      { nanoClass: true, miniClass: true },
    );
    expect(fullClassifier?.id).toBe(first.triageTask?.id);
  });

  it("persists each completed per-log result and rejects stale or repeated completion", async () => {
    const store = await temporaryStore();
    const recorded = await store.recordError(observedError());
    const task = await store.claimNextTriageTask(
      "dev_classifier",
      DEFAULT_ORGANIZATION_ID,
    );
    const result = classificationResult("crash-like", true);

    const completed = await store.updateTriageTask(task!.id, {
      state: "complete",
      claimAttempt: task!.attempts,
      result,
    });

    expect(completed?.task).toMatchObject({
      id: recorded.triageTask?.id,
      state: "complete",
      claimedBy: undefined,
      result,
    });
    expect(completed?.task.completedAt).toBeTruthy();
    expect((await store.getTriageTask(task!.id))?.result).toEqual(result);
    expect(await store.updateTriageTask(task!.id, {
      state: "complete",
      claimAttempt: task!.attempts,
      result: classificationResult("non-fatal", true),
    })).toBeUndefined();

    const repeat = await store.recordError(
      observedError({ occurredAt: "2026-07-24T00:02:00.000Z" }),
    );
    const repeatTask = await store.claimNextTriageTask(
      "dev_classifier",
      DEFAULT_ORGANIZATION_ID,
    );
    expect(repeatTask?.id).toBe(repeat.triageTask?.id);
    expect(await store.updateTriageTask(repeatTask!.id, {
      state: "complete",
      claimAttempt: repeatTask!.attempts + 1,
      result: classificationResult("non-fatal", false),
    })).toBeUndefined();
    expect((await store.getTriageTask(repeatTask!.id))?.state).toBe("claimed");
  });

  it("does not let an out-of-order weaker result hide a crash-like occurrence", async () => {
    const store = await temporaryStore();
    await store.recordError(observedError());
    await store.recordError(
      observedError({ occurredAt: "2026-07-24T00:01:00.000Z" }),
    );
    const first = await store.claimNextTriageTask(
      "dev_first",
      DEFAULT_ORGANIZATION_ID,
    );
    const second = await store.claimNextTriageTask(
      "dev_second",
      DEFAULT_ORGANIZATION_ID,
    );

    await store.updateTriageTask(second!.id, {
      state: "complete",
      claimAttempt: second!.attempts,
      result: classificationResult("crash-like", false),
    });
    await store.updateTriageTask(first!.id, {
      state: "complete",
      claimAttempt: first!.attempts,
      result: classificationResult("non-fatal", true),
    });

    expect((await store.getIncident(first!.incidentId))?.triage?.nano)
      .toMatchObject({ classification: "crash-like" });
    expect((await store.getTriageTask(first!.id))?.result?.nano.classification)
      .toBe("non-fatal");
    expect((await store.getTriageTask(second!.id))?.result?.nano.classification)
      .toBe("crash-like");
  });

  it("records terminal classifier failure honestly and permits a later mini retry", async () => {
    const store = await temporaryStore();
    const recorded = await store.recordError(observedError());
    let task: TriageTask | undefined;
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      task = await store.claimNextTriageTask(
        `dev_attempt_${attempt}`,
        DEFAULT_ORGANIZATION_ID,
      );
      const outcome = await store.updateTriageTask(task!.id, {
        state: "failed",
        claimAttempt: task!.attempts,
        reason: "Classifier output was invalid.",
        retryable: true,
      });
      expect(outcome?.task.state).toBe(attempt < 3 ? "queued" : "failed");
    }

    expect((await store.getIncident(recorded.incident.id))?.triage).toMatchObject({
      state: "failed",
      failureReason: "Classifier output was invalid.",
    });
    expect(task?.result).toBeUndefined();

    const recurrence = await store.recordError(
      observedError({ occurredAt: "2026-07-24T00:03:00.000Z" }),
    );
    expect(recurrence.triageTask?.includeMini).toBe(true);
  });

  it("returns an expired claimed task to the dispatch queue", async () => {
    const store = await temporaryStore();
    await store.recordError(observedError());
    const claimed = await store.claimNextTriageTask(
      "dev_expired",
      DEFAULT_ORGANIZATION_ID,
      1,
    );
    const afterExpiry = new Date(
      Date.parse(claimed!.leaseExpiresAt!) + 1,
    ).toISOString();

    const recovered = await store.recoverExpiredTriageTaskLeases(
      DEFAULT_ORGANIZATION_ID,
      afterExpiry,
    );

    expect(recovered).toHaveLength(1);
    expect(recovered[0]).toMatchObject({
      id: claimed!.id,
      state: "queued",
      attempts: 1,
      claimedBy: undefined,
      leasedAt: undefined,
      leaseExpiresAt: undefined,
      failureReason: "The prior triage lease expired and was returned to the queue.",
    });
  });

  it("does not leak tenant work to another organization's classifier", async () => {
    const store = await temporaryStore();
    await store.recordError(observedError({
      organizationId: "org_alpha",
      service: "alpha-api",
    }));
    await store.recordError(observedError({
      organizationId: "org_beta",
      service: "beta-api",
    }));

    const alpha = await store.claimNextTriageTask("dev_alpha", "org_alpha");
    const beta = await store.claimNextTriageTask("dev_beta", "org_beta");

    expect(alpha?.organizationId).toBe("org_alpha");
    expect(alpha?.error.service).toBe("alpha-api");
    expect(beta?.organizationId).toBe("org_beta");
    expect(beta?.error.service).toBe("beta-api");
  });
});

async function temporaryStore(): Promise<BrokerStore> {
  const directory = await mkdtemp(join(tmpdir(), "faultline-triage-"));
  temporaryDirectories.push(directory);
  const store = new BrokerStore(join(directory, "store.json"));
  await store.initialize();
  return store;
}

function observedError(
  overrides: Partial<ObservedError> = {},
): ObservedError {
  return {
    organizationId: DEFAULT_ORGANIZATION_ID,
    source: "flat-file",
    service: "payments-api",
    environment: "production",
    severity: "error",
    message: "Error: checkout request failed",
    stack: "Error: checkout request failed\n    at checkout (payments.ts:42:1)",
    occurredAt: "2026-07-24T00:00:00.000Z",
    repository: { slug: "example/payments" },
    attributes: {},
    ...overrides,
  };
}

function classificationResult(
  classification: FatalClassification,
  includeMini: boolean,
): TriageTaskResult {
  return {
    engine: {
      adapterId: "codex",
      accountId: "acct_triage-test",
    },
    nano: {
      classification,
      confidence: 0.93,
      rationale: "Bounded nano assessment.",
      resolvedModel: "small-mini",
    },
    mini: includeMini
      ? {
          severity: "critical",
          recovery: "unhandled",
          userImpact: "high",
          confidence: 0.88,
          rationale: "Bounded mini assessment.",
          resolvedModel: "balanced-luna",
        }
      : undefined,
  };
}
