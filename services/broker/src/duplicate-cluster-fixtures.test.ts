import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  DEFAULT_ORGANIZATION_ID,
  type DuplicateClassificationResult,
  type ObservedError,
  type TriageTaskResult,
} from "@faultline/contracts";
import { BrokerStore } from "./store.js";
import { enrollCapableDeveloper } from "./duplicate-test-fixtures.js";

/**
 * The plan's eight-variant fixture set: one root cause observed through
 * four telemetry shapes must collapse into a single cluster, while four
 * alike-titled but causally distinct failures must stay separate — and
 * collapsing must never erase the distinct telemetry (stack tails below
 * the fingerprinted frames and attribute differences stay visible).
 * Verdicts are supplied as recorded classifier results; the suite
 * proves the pipeline that surrounds the model.
 */

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(
    temporaryDirectories.splice(0).map((directory) =>
      rm(directory, { recursive: true, force: true })),
  );
});

// One root cause — a null cart dereference in CheckoutService.submit —
// seen through four different telemetry shapes.
const sameCauseShapes: Array<{ error: Partial<ObservedError>; label: string }> = [
  {
    label: "canonical shape",
    error: {
      message: "NullReferenceException: Object reference not set — CheckoutService.submit",
      stack: "at CheckoutService.submit (checkout.ts:42)\nat OrderPipeline.run (pipeline.ts:9)",
    },
  },
  {
    label: "request-id decorated message",
    error: {
      message: "Unhandled error in request 8f31c: cannot read properties of null (reading 'total') in CheckoutService.submit",
      stack: "at CheckoutService.submit (checkout.ts:42)\nat OrderPipeline.run (pipeline.ts:9)",
    },
  },
  {
    label: "stack differing below the fingerprinted frames",
    error: {
      message: "TypeError: cart is null during checkout submission",
      stack: [
        "at CheckoutService.submit (checkout.ts:42)",
        "at OrderPipeline.run (pipeline.ts:9)",
        "at RetryDecorator.invoke (retry.ts:77)",
        "at QueueConsumer.poll (consumer.ts:301)",
        "at Scheduler.tick (scheduler.ts:15)",
        "at EventLoop.drain (loop.ts:8)",
        "at WorkerHost.main (host.ts:112)",
      ].join("\n"),
    },
  },
  {
    label: "attribute-differentiated shape",
    error: {
      message: "Checkout submit failed: null cart handle",
      stack: "at CheckoutService.submit (checkout.ts:42)",
      attributes: { region: "eu-west-1", tenantTier: "enterprise" },
    },
  },
];

// Four failures whose first lines read almost identically but whose
// causal evidence is distinct.
const alikeTitledDistinct: Array<{ error: Partial<ObservedError> }> = [
  { error: { message: "Error: request failed", stack: "at PaymentsGateway.charge (gateway.ts:10): connection refused" } },
  { error: { message: "Error: request failed ", stack: "at InventoryClient.reserve (inventory.ts:55): 504 upstream timeout" } },
  { error: { message: "Error: request failed  ", stack: "at EmailSender.send (email.ts:21): invalid API credentials" } },
  { error: { message: "Error: request failed   ", stack: "at LedgerWriter.append (ledger.ts:88): disk quota exceeded" } },
];

describe("eight-variant clustering fixtures", () => {
  it("collapses one root cause across four telemetry shapes into a single cluster", async () => {
    const store = await clusteringStore();
    const primary = (await store.recordError(
      observedError(sameCauseShapes[0]!.error),
    )).incident;
    await completeTriage(store, verdictFor(undefined));

    for (const shape of sameCauseShapes.slice(1)) {
      const recorded = await store.recordError(observedError({
        ...shape.error,
        occurredAt: "2026-07-21T20:10:00.000Z",
      }));
      expect(recorded.created).toBe(true);
      expect(recorded.triageTask?.duplicateCandidates?.map((c) => c.incidentId))
        .toContain(primary.id);
      await completeTriage(store, verdictFor({
        verdict: "likely-duplicate",
        candidateIncidentId: primary.id,
        causalEvidence: "Same null cart dereference at CheckoutService.submit (checkout.ts:42).",
        rationale: "Identical failing frame and cause behind different first lines.",
        canonicalTitle: "Null cart dereference in CheckoutService.submit",
        failOpen: false,
        classifiedAt: "2026-07-21T20:11:00.000Z",
      }));
    }

    const list = await store.listIncidents({
      organizationId: DEFAULT_ORGANIZATION_ID,
      page: 1,
      pageSize: 20,
      sort: "newest",
    });
    expect(list.total).toBe(1);
    const row = list.items[0]!;
    expect(row.id).toBe(primary.id);
    expect(row.canonicalTitle).toBe("Null cart dereference in CheckoutService.submit");
    expect(row.linkedDuplicateCount).toBe(3);
    expect(row).not.toHaveProperty("linkedDuplicates");
    expect(row.aggregateOccurrences).toBe(4);

    // Collapsing must not erase the distinct telemetry: every variant
    // keeps its own fingerprint, and the shape-specific stack tail and
    // attributes remain readable from the recorded variants.
    const refreshed = await store.getIncident(primary.id);
    expect(refreshed?.variants).toHaveLength(3);
    const fingerprints = new Set(refreshed?.variants?.map((v) => v.fingerprint));
    expect(fingerprints.size).toBe(3);
    expect(refreshed?.variants?.some((variant) =>
      variant.error?.stack?.includes("QueueConsumer.poll"))).toBe(true);
    expect(refreshed?.variants?.some((variant) =>
      variant.error?.attributes?.region === "eu-west-1")).toBe(true);
    // Only the primary promotes investigation orchestration; a collapsed
    // duplicate never creates a second job, and no Run appears before an
    // engine session exists.
    const jobs = await store.listJobs({
      page: 1,
      pageSize: 20,
      sort: "newest",
      organizationId: DEFAULT_ORGANIZATION_ID,
    });
    expect(jobs.total).toBe(0);
    expect((await store.getIncidentDetail(
      primary.id,
      DEFAULT_ORGANIZATION_ID,
    ))?.investigation?.incidentId).toBe(primary.id);
  });

  it("keeps four alike-titled but causally distinct failures separate", async () => {
    const store = await clusteringStore();
    const first = (await store.recordError(
      observedError(alikeTitledDistinct[0]!.error),
    )).incident;
    await completeTriage(store, verdictFor(undefined));

    for (const fixture of alikeTitledDistinct.slice(1)) {
      const recorded = await store.recordError(observedError({
        ...fixture.error,
        occurredAt: "2026-07-21T20:10:00.000Z",
      }));
      expect(recorded.created).toBe(true);
      expect(recorded.triageTask?.duplicateCandidates?.length).toBeGreaterThan(0);
      await completeTriage(store, verdictFor({
        verdict: "unique",
        rationale: "The first line matches, but the failing operation and cause differ.",
        failOpen: false,
        classifiedAt: "2026-07-21T20:11:00.000Z",
      }));
    }

    const list = await store.listIncidents({
      organizationId: DEFAULT_ORGANIZATION_ID,
      page: 1,
      pageSize: 20,
      sort: "newest",
    });
    expect(list.total).toBe(4);
    expect(list.items.every((item) => !item.linkedDuplicateCount)).toBe(true);
    expect(new Set([first.id, ...list.items.map((item) => item.id)]).size).toBe(4);
  });

  it("routes the next occurrence of every collapsed shape to the primary", async () => {
    const store = await clusteringStore();
    const primary = (await store.recordError(
      observedError(sameCauseShapes[0]!.error),
    )).incident;
    await completeTriage(store, verdictFor(undefined));
    await store.recordError(observedError({
      ...sameCauseShapes[1]!.error,
      occurredAt: "2026-07-21T20:10:00.000Z",
    }));
    await completeTriage(store, verdictFor({
      verdict: "likely-duplicate",
      candidateIncidentId: primary.id,
      causalEvidence: "Same failing frame.",
      rationale: "Same cause.",
      failOpen: false,
      classifiedAt: "2026-07-21T20:11:00.000Z",
    }));

    const again = await store.recordError(observedError({
      ...sameCauseShapes[1]!.error,
      occurredAt: "2026-07-21T21:00:00.000Z",
    }));
    expect(again.created).toBe(false);
    expect(again.incident.id).toBe(primary.id);
    // No re-classification for a settled cluster.
    expect(again.triageTask?.duplicateCandidates).toBeUndefined();
  });
});

async function clusteringStore(): Promise<BrokerStore> {
  const directory = await mkdtemp(join(tmpdir(), "faultline-fixtures-"));
  temporaryDirectories.push(directory);
  const store = new BrokerStore(join(directory, "store.json"));
  await store.initialize();
  await enrollCapableDeveloper(store);
  await store.saveTriagePolicy({
    recurrenceWindowMinutes: 24 * 60,
    nanoClassTier: "nano-class",
    miniClassTier: "mini-class",
    semanticClustering: true,
  }, "oidc:test:admin", DEFAULT_ORGANIZATION_ID);
  return store;
}

async function completeTriage(
  store: BrokerStore,
  result: TriageTaskResult,
): Promise<void> {
  const task = await store.claimNextTriageTask("dev_fixture");
  if (!task) throw new Error("Expected a queued triage task.");
  await store.updateTriageTask(task.id, {
    state: "complete",
    claimAttempt: task.attempts,
    result,
  });
}

function verdictFor(
  duplicateClassification: DuplicateClassificationResult | undefined,
): TriageTaskResult {
  return {
    engine: { adapterId: "codex", accountId: "acct_fixture" },
    nano: {
      classification: "fatal",
      confidence: 0.93,
      rationale: "The process terminated.",
      resolvedModel: "test-nano",
    },
    mini: {
      severity: "critical",
      recovery: "unhandled",
      userImpact: "high",
      confidence: 0.9,
      rationale: "Checkout is failing.",
      resolvedModel: "test-mini",
    },
    ...(duplicateClassification ? { duplicateClassification } : {}),
  };
}

function observedError(
  overrides: Partial<ObservedError> = {},
): ObservedError {
  return {
    organizationId: DEFAULT_ORGANIZATION_ID,
    source: "flat-file",
    service: "checkout-api",
    environment: "production",
    severity: "critical",
    message: "Error: checkout failed",
    occurredAt: "2026-07-21T20:00:00.000Z",
    repository: { slug: "acme/payments" },
    attributes: {},
    ...overrides,
  };
}
