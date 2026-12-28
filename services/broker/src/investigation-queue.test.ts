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

describe("investigation recurrence baseline", () => {
  it("triages a first non-fatal occurrence without queuing full engine work", async () => {
    const store = await temporaryStore();
    const recorded = await store.recordError(observedError());
    const task = await store.claimNextTriageTask("dev_test");

    expect(task?.id).toBe(recorded.triageTask?.id);
    const outcome = await complete(store, task!, result("non-fatal", true));

    expect(outcome?.incident?.status).toBe("triaged");
    expect(outcome?.incident?.recurrence?.occurrences).toBe(1);
    expect(outcome?.job).toBeUndefined();
  });

  it("does not promote recurrences outside the sliding window", async () => {
    const store = await temporaryStore();
    await store.recordError(observedError());
    await complete(
      store,
      (await store.claimNextTriageTask("dev_test"))!,
      result("non-fatal", true),
    );

    await store.recordError(observedError({
      occurredAt: "2026-07-23T20:01:00.000Z",
    }));
    const repeatTask = await store.claimNextTriageTask("dev_test");
    const outcome = await complete(
      store,
      repeatTask!,
      result("non-fatal", false),
    );

    expect(outcome?.incident?.recurrence?.occurrences).toBe(1);
    expect(outcome?.job).toBeUndefined();
  });
});

async function temporaryStore(): Promise<BrokerStore> {
  const directory = await mkdtemp(join(tmpdir(), "faultline-queue-"));
  temporaryDirectories.push(directory);
  const store = new BrokerStore(join(directory, "store.json"));
  await store.initialize();
  return store;
}

function complete(
  store: BrokerStore,
  task: TriageTask,
  triageResult: TriageTaskResult,
) {
  return store.updateTriageTask(task.id, {
    state: "complete",
    claimAttempt: task.attempts,
    result: triageResult,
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
    severity: "critical",
    message: "Error: settlement timed out",
    occurredAt: "2026-07-21T20:00:00.000Z",
    repository: { slug: "acme/payments" },
    attributes: {},
    ...overrides,
  };
}

function result(
  classification: FatalClassification,
  includeMini: boolean,
): TriageTaskResult {
  return {
    engine: {
      adapterId: "codex",
      accountId: "acct_queue-test",
    },
    nano: {
      classification,
      confidence: 0.91,
      rationale: "Test assessment.",
      resolvedModel: "test-nano",
    },
    mini: includeMini
      ? {
          severity: "error",
          recovery: "unhandled",
          userImpact: "moderate",
          confidence: 0.85,
          rationale: "Test triage.",
          resolvedModel: "test-mini",
        }
      : undefined,
  };
}
