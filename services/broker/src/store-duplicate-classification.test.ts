import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  DEFAULT_ORGANIZATION_ID,
  type DuplicateClassificationResult,
  type FatalClassification,
  type ObservedError,
  type TriageTask,
  type TriageTaskResult,
} from "@faultline/contracts";
import { BrokerStore } from "./store.js";
import { enrollCapableDeveloper } from "./duplicate-test-fixtures.js";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(
    temporaryDirectories.splice(0).map((directory) =>
      rm(directory, { recursive: true, force: true })),
  );
});

describe("semantic duplicate classification", () => {
  it("attaches no candidate pool while the clustering switch is off", async () => {
    const store = await temporaryStore();
    await store.recordError(observedError({ message: "Error: primary failure" }));
    await complete(store, (await claim(store))!, result("non-fatal", true));

    const recorded = await store.recordError(observedError({
      message: "Error: second failure",
    }));
    expect(recorded.triageTask?.duplicateCandidates).toBeUndefined();
  });

  it("attaches same-repo/service/environment candidates when the switch is on", async () => {
    const store = await clusteringStore();
    await store.recordError(observedError({ message: "Error: primary failure" }));
    await complete(store, (await claim(store))!, result("non-fatal", true));
    await store.recordError(observedError({
      message: "Error: unrelated service",
      service: "search",
    }));
    await complete(store, (await claim(store))!, result("non-fatal", true));

    const recorded = await store.recordError(observedError({
      message: "Error: second failure",
    }));
    const candidates = recorded.triageTask?.duplicateCandidates;
    expect(candidates).toHaveLength(1);
    expect(candidates?.[0]?.title).toContain("primary failure");
    expect(candidates?.map((candidate) => candidate.error.service))
      .toEqual(["payments"]);
  });

  it("collapses a likely duplicate under the primary and suppresses promotion", async () => {
    const store = await clusteringStore();
    const primary = await store.recordError(observedError({
      message: "Error: primary failure",
    }));
    await complete(store, (await claim(store))!, result("non-fatal", true));

    const duplicate = await store.recordError(observedError({
      message: "Error: second failure",
    }));
    const task = (await claim(store))!;
    const outcome = await complete(store, task, result("fatal", true, {
      verdict: "likely-duplicate",
      candidateIncidentId: primary.incident.id,
      causalEvidence: "Both stacks dereference a null settlement handle in the same frame.",
      rationale: "Same root cause; message differs only by request id.",
      canonicalTitle: "Settlement handle is null during checkout",
      failOpen: false,
      classifiedAt: "2026-07-21T20:05:00.000Z",
    }));

    // The child's own run is suppressed, but its fatal evidence folds
    // into the primary, which promotes in the same transaction.
    expect(outcome?.job?.incidentId).toBe(primary.incident.id);
    expect(outcome?.incident?.duplicateOfIncidentId).toBe(primary.incident.id);
    const linkedPrimary = await store.getIncident(primary.incident.id);
    expect(linkedPrimary?.fingerprintAliases)
      .toContain(duplicate.incident.fingerprint);
    expect(linkedPrimary?.canonicalTitle)
      .toBe("Settlement handle is null during checkout");
    expect(linkedPrimary?.variants?.[0]?.fingerprint)
      .toBe(duplicate.incident.fingerprint);
    expect(linkedPrimary?.triage?.nano?.classification).toBe("fatal");
    expect(linkedPrimary?.promotionReason).toBe("fatal");
    expect(linkedPrimary?.timeline.map((event) => event.label))
      .toContain("Duplicate linked");
  });

  it("promotes the primary by cross-fingerprint recurrence when a duplicate collapses into it", async () => {
    const store = await clusteringStore();
    const primary = await store.recordError(observedError({
      message: "Error: primary failure",
    }));
    await complete(store, (await claim(store))!, result("non-fatal", true));

    await store.recordError(observedError({
      message: "Error: second failure",
      occurredAt: "2026-07-21T20:20:00.000Z",
    }));
    const outcome = await complete(store, (await claim(store))!, result("non-fatal", true, {
      verdict: "likely-duplicate",
      candidateIncidentId: primary.incident.id,
      causalEvidence: "Same failing frame.",
      rationale: "Same cause, different first line.",
      failOpen: false,
      classifiedAt: "2026-07-21T20:21:00.000Z",
    }));

    // Neither occurrence alone recurs, but the cluster does.
    expect(outcome?.job?.incidentId).toBe(primary.incident.id);
    const refreshed = await store.getIncident(primary.incident.id);
    expect(refreshed?.promotionReason).toBe("recurrence");
    expect(refreshed?.recurrence?.occurrences).toBe(2);
  });

  it("ranks an established cluster primary ahead of ungrouped candidates", async () => {
    const store = await clusteringStore();
    const primary = await store.recordError(observedError({
      message: "Error: primary failure",
    }));
    await complete(store, (await claim(store))!, result("non-fatal", true));

    await store.recordError(observedError({ message: "Error: first variant" }));
    await complete(store, (await claim(store))!, result("non-fatal", true, {
      verdict: "likely-duplicate",
      candidateIncidentId: primary.incident.id,
      causalEvidence: "Same failing operation and cause.",
      rationale: "The first variant belongs to the primary cluster.",
      failOpen: false,
      classifiedAt: "2026-07-21T20:05:00.000Z",
    }));

    await store.recordError(observedError({ message: "Error: unrelated peer" }));
    await complete(store, (await claim(store))!, result("non-fatal", true, {
      verdict: "unique",
      rationale: "Different root cause.",
      failOpen: false,
      classifiedAt: "2026-07-21T20:06:00.000Z",
    }));

    const next = await store.recordError(observedError({
      message: "Error: later variant",
      occurredAt: "2026-07-21T20:30:00.000Z",
    }));
    expect(next.triageTask?.duplicateCandidates?.[0]).toMatchObject({
      incidentId: primary.incident.id,
      linkedDuplicateCount: 1,
      aggregateOccurrences: 2,
    });
  });

  it("routes the next occurrence of an aliased fingerprint to the primary", async () => {
    const store = await clusteringStore();
    const primary = await store.recordError(observedError({
      message: "Error: primary failure",
    }));
    await complete(store, (await claim(store))!, result("non-fatal", true));
    await store.recordError(observedError({ message: "Error: second failure" }));
    await complete(store, (await claim(store))!, result("non-fatal", true, {
      verdict: "likely-duplicate",
      candidateIncidentId: primary.incident.id,
      causalEvidence: "Identical null dereference.",
      rationale: "Same failure.",
      failOpen: false,
      classifiedAt: "2026-07-21T20:05:00.000Z",
    }));

    const recorded = await store.recordError(observedError({
      message: "Error: second failure",
      occurredAt: "2026-07-21T21:00:00.000Z",
    }));
    expect(recorded.incident.id).toBe(primary.incident.id);
    expect(recorded.created).toBe(false);
    const refreshed = await store.getIncident(primary.incident.id);
    expect(refreshed?.variants?.[0]?.occurrences).toBe(2);
    expect(refreshed?.variants?.[0]?.lastSeenAt)
      .toBe("2026-07-21T21:00:00.000Z");
  });

  it("records a possible duplicate as a non-blocking suggestion without touching promotion", async () => {
    const store = await clusteringStore();
    const primary = await store.recordError(observedError({
      message: "Error: primary failure",
    }));
    await complete(store, (await claim(store))!, result("non-fatal", true));

    await store.recordError(observedError({ message: "Error: second failure" }));
    const outcome = await complete(store, (await claim(store))!, result("fatal", true, {
      verdict: "possible-duplicate",
      candidateIncidentId: primary.incident.id,
      causalEvidence: "Similar frames, different entry points.",
      materialDifferences: "The failing operation differs.",
      rationale: "Could share a root cause; not certain.",
      failOpen: false,
      classifiedAt: "2026-07-21T20:05:00.000Z",
    }));

    expect(outcome?.job?.state).toBe("queued");
    expect(outcome?.incident?.duplicateOfIncidentId).toBeUndefined();
    expect(outcome?.incident?.duplicateSuggestion?.incidentId)
      .toBe(primary.incident.id);
  });

  it("fails open as unique when the verdict names a candidate outside the offered pool", async () => {
    const store = await clusteringStore();
    await store.recordError(observedError({ message: "Error: primary failure" }));
    await complete(store, (await claim(store))!, result("non-fatal", true));

    await store.recordError(observedError({ message: "Error: second failure" }));
    const outcome = await complete(store, (await claim(store))!, result("fatal", true, {
      verdict: "likely-duplicate",
      candidateIncidentId: "inc_not-offered",
      causalEvidence: "Fabricated.",
      rationale: "Model hallucinated a candidate.",
      failOpen: false,
      classifiedAt: "2026-07-21T20:05:00.000Z",
    }));

    expect(outcome?.job?.state).toBe("queued");
    expect(outcome?.incident?.duplicateOfIncidentId).toBeUndefined();
    expect(outcome?.incident?.clusterAssessment?.verdict).toBe("unique");
    expect(outcome?.incident?.clusterAssessment?.failOpen).toBe(true);
  });

  it("folds a likely duplicate despite pre-session orchestration and closes its queued job", async () => {
    const store = await clusteringStore();
    const primary = await store.recordError(observedError({
      message: "Error: primary failure",
    }));
    await complete(store, (await claim(store))!, result("non-fatal", true));

    await store.recordError(observedError({ message: "Error: second failure" }));
    const promoted = await complete(
      store,
      (await claim(store))!,
      result("fatal", true),
    );
    expect(promoted?.job?.state).toBe("queued");

    await store.recordError(observedError({
      message: "Error: second failure",
      occurredAt: "2026-07-21T20:30:00.000Z",
    }));
    const outcome = await complete(store, (await claim(store))!, result("fatal", false, {
      verdict: "likely-duplicate",
      candidateIncidentId: primary.incident.id,
      causalEvidence: "Same null dereference.",
      rationale: "Same failure, but a run already exists.",
      failOpen: false,
      classifiedAt: "2026-07-21T20:31:00.000Z",
    }));

    expect(outcome?.incident?.duplicateOfIncidentId).toBe(primary.incident.id);
    expect(await store.getJob(promoted!.job!.id)).toMatchObject({
      state: "duplicate",
      message: expect.stringContaining("no developer session was started"),
    });
    expect((await store.listJobs({
      organizationId: DEFAULT_ORGANIZATION_ID,
      page: 1,
      pageSize: 20,
      sort: "newest",
    })).total).toBe(0);
  });

  it("downgrades a likely verdict once the incident has a real engine session", async () => {
    const store = await clusteringStore();
    const primary = await store.recordError(observedError({
      message: "Error: primary failure",
    }));
    await complete(store, (await claim(store))!, result("non-fatal", true));

    await store.recordError(observedError({ message: "Error: second failure" }));
    const promoted = await complete(
      store,
      (await claim(store))!,
      result("fatal", true),
    );
    await store.updateJob(promoted!.job!.id, {
      state: promoted!.job!.state,
      engineId: "t3",
      engineSessionId: "thread_real_investigation",
    });

    await store.recordError(observedError({
      message: "Error: second failure",
      occurredAt: "2026-07-21T20:30:00.000Z",
    }));
    const outcome = await complete(store, (await claim(store))!, result("fatal", false, {
      verdict: "likely-duplicate",
      candidateIncidentId: primary.incident.id,
      causalEvidence: "Same null dereference.",
      rationale: "Same failure, but developer execution already started.",
      failOpen: false,
      classifiedAt: "2026-07-21T20:31:00.000Z",
    }));

    expect(outcome?.incident?.duplicateOfIncidentId).toBeUndefined();
    expect(outcome?.incident?.duplicateSuggestion?.incidentId)
      .toBe(primary.incident.id);
    expect(outcome?.incident?.timeline.map((event) => event.label))
      .toContain("Possible duplicate suggested (auto-link skipped)");
  });

  it("withholds candidate-bearing tasks from stations without the duplicate capability and ignores unauthorized verdicts", async () => {
    const store = await clusteringStore();
    await store.recordError(observedError({ message: "Error: primary failure" }));
    await complete(store, (await claim(store))!, result("non-fatal", true));

    await store.recordError(observedError({ message: "Error: second failure" }));
    const withheld = await store.claimNextTriageTask(
      "dev_legacy",
      undefined,
      300,
      { nanoClass: true, miniClass: true, duplicateClass: false },
    );
    expect(withheld).toBeUndefined();

    const task = (await store.claimNextTriageTask(
      "dev_capable",
      undefined,
      300,
      { nanoClass: true, miniClass: true, duplicateClass: true },
    ))!;
    expect(task.duplicateCandidates).toHaveLength(1);
    await complete(store, task, result("non-fatal", true, {
      verdict: "unique",
      rationale: "Distinct root cause.",
      failOpen: false,
      classifiedAt: "2026-07-21T20:05:00.000Z",
    }));

    // A verdict attached to a task that offered no candidates is
    // ignored entirely: no assessment, no canonical title.
    const third = await store.recordError(observedError({
      message: "Error: primary failure",
      occurredAt: "2026-07-21T20:30:00.000Z",
    }));
    expect(third.triageTask?.duplicateCandidates?.length ?? 0).toBeGreaterThan(0);
    const unauthorizedTarget = await store.recordError(observedError({
      message: "Error: primary failure",
      occurredAt: "2026-07-21T20:31:00.000Z",
      environment: "staging",
    }));
    const staleTask = unauthorizedTarget.triageTask!;
    expect(staleTask.duplicateCandidates).toBeUndefined();
    const claimed = (await store.claimNextTriageTask(
      "dev_capable", undefined, 300,
      { nanoClass: true, miniClass: true, duplicateClass: true },
      staleTask.id,
    ))!;
    const outcome = await complete(store, claimed, result("non-fatal", true, {
      verdict: "unique",
      canonicalTitle: "Should never be written",
      rationale: "Unauthorized verdict.",
      failOpen: false,
      classifiedAt: "2026-07-21T20:32:00.000Z",
    }));
    expect(outcome?.incident?.clusterAssessment).toBeUndefined();
    expect(outcome?.incident?.canonicalTitle).toBeUndefined();
  });

  it("lets the next occurrence retry after a fail-open classification", async () => {
    const store = await clusteringStore();
    await store.recordError(observedError({ message: "Error: primary failure" }));
    await complete(store, (await claim(store))!, result("non-fatal", true));

    await store.recordError(observedError({ message: "Error: second failure" }));
    await complete(store, (await claim(store))!, result("non-fatal", true, {
      verdict: "unique",
      rationale: "No eligible classification route was available.",
      failOpen: true,
      classifiedAt: "2026-07-21T20:05:00.000Z",
    }));

    const retry = await store.recordError(observedError({
      message: "Error: second failure",
      occurredAt: "2026-07-21T20:30:00.000Z",
    }));
    expect(retry.triageTask?.duplicateCandidates).toHaveLength(1);
    await complete(store, (await claim(store))!, result("non-fatal", false, {
      verdict: "unique",
      rationale: "Distinct root cause after review.",
      failOpen: false,
      classifiedAt: "2026-07-21T20:31:00.000Z",
    }));

    const settled = await store.recordError(observedError({
      message: "Error: second failure",
      occurredAt: "2026-07-21T20:32:00.000Z",
    }));
    expect(settled.triageTask?.duplicateCandidates).toBeUndefined();
  });
});

async function temporaryStore(): Promise<BrokerStore> {
  const directory = await mkdtemp(join(tmpdir(), "faultline-dupclass-"));
  temporaryDirectories.push(directory);
  const store = new BrokerStore(join(directory, "store.json"));
  await store.initialize();
  return store;
}

async function clusteringStore(): Promise<BrokerStore> {
  const store = await temporaryStore();
  await enrollCapableDeveloper(store);
  await store.saveTriagePolicy({
    recurrenceWindowMinutes: 24 * 60,
    nanoClassTier: "nano-class",
    miniClassTier: "mini-class",
    semanticClustering: true,
  }, "oidc:test:admin", DEFAULT_ORGANIZATION_ID);
  return store;
}

function claim(store: BrokerStore) {
  return store.claimNextTriageTask("dev_test");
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
  duplicateClassification?: DuplicateClassificationResult,
): TriageTaskResult {
  return {
    engine: {
      adapterId: "codex",
      accountId: "acct_dupclass-test",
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
    ...(duplicateClassification ? { duplicateClassification } : {}),
  };
}
