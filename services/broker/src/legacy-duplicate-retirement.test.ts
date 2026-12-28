import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  DEFAULT_ORGANIZATION_ID,
  type ObservedError,
  type TriagePolicy,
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

const clusteringOn: TriagePolicy = {
  recurrenceWindowMinutes: 24 * 60,
  nanoClassTier: "nano-class",
  miniClassTier: "mini-class",
  semanticClustering: true,
};

describe("gated legacy duplicate retirement", () => {
  it("refuses to enable clustering until every active station is capable", async () => {
    const store = await temporaryStore();
    await expect(store.saveTriagePolicy(
      clusteringOn, "oidc:test:admin", DEFAULT_ORGANIZATION_ID,
    )).rejects.toThrow(/at least one active developer station/);

    const legacy = await enrollCapableDeveloper(store, "Legacy station", {
      duplicateCapability: false,
    });
    await expect(store.saveTriagePolicy(
      clusteringOn, "oidc:test:admin", DEFAULT_ORGANIZATION_ID,
    )).rejects.toThrow(/at least one active developer station/);

    // A mixed fleet is still rejected: the legacy station runs older
    // code that would keep emitting possible-duplicate holds.
    await enrollCapableDeveloper(store, "Upgraded station");
    await expect(store.saveTriagePolicy(
      clusteringOn, "oidc:test:admin", DEFAULT_ORGANIZATION_ID,
    )).rejects.toThrow(/every active developer station/);

    await store.setAgentStatus(
      DEFAULT_ORGANIZATION_ID, legacy.id, "revoked", "portal:Admin");
    await expect(store.saveTriagePolicy(
      clusteringOn, "oidc:test:admin", DEFAULT_ORGANIZATION_ID,
    )).resolves.toMatchObject({
      configuration: { triage: { semanticClustering: true } },
    });
  });

  it("requeues held legacy duplicate reviews when the fleet converges and the switch is on", async () => {
    const store = await temporaryStore();
    await enrollCapableDeveloper(store, "Upgraded station");
    const held = await promoteAndPark(store);

    const revision = await store.saveTriagePolicy(
      clusteringOn, "oidc:test:admin", DEFAULT_ORGANIZATION_ID);
    expect(revision.configuration.triage.semanticClustering).toBe(true);

    const requeued = await store.getRunDetail(held.id, DEFAULT_ORGANIZATION_ID);
    expect(requeued?.job.state).toBe("queued");
    expect(requeued?.job.message).toMatch(/requeued for re-evaluation/);
    expect((await store.listAudits(DEFAULT_ORGANIZATION_ID)).some((event) =>
      event.action === "investigation.legacy-duplicate.retire")).toBe(true);
  });

  it("holds reviews while the fleet is mixed, then the sweep retires them once it converges", async () => {
    const store = await temporaryStore();
    await enrollCapableDeveloper(store, "Upgraded station");
    // The switch was enabled while the fleet was converged…
    await store.saveTriagePolicy(
      clusteringOn, "oidc:test:admin", DEFAULT_ORGANIZATION_ID);
    // …then a legacy station enrolled and parked a review.
    const legacy = await enrollCapableDeveloper(store, "Legacy station", {
      duplicateCapability: false,
    });
    const held = await promoteAndPark(store);

    // De-converged fleet: neither a policy resave nor the sweep may
    // touch the held review, and the legacy surface stays functional.
    await store.saveTriagePolicy(
      clusteringOn, "oidc:test:admin", DEFAULT_ORGANIZATION_ID);
    expect(await store.sweepConvergedLegacyHolds()).toBe(0);
    const untouched = await store.getRunDetail(held.id, DEFAULT_ORGANIZATION_ID);
    expect(untouched?.job.state).toBe("possible-duplicate");
    expect(untouched?.mode).toBe("legacy-duplicate-review");

    // Convergence after enablement (the legacy station is revoked)
    // retires held reviews without a policy resave.
    await store.setAgentStatus(
      DEFAULT_ORGANIZATION_ID, legacy.id, "revoked", "portal:Admin");
    expect(await store.sweepConvergedLegacyHolds()).toBe(1);
    const requeued = await store.getRunDetail(held.id, DEFAULT_ORGANIZATION_ID);
    expect(requeued?.job.state).toBe("queued");
  });

  it("withholds investigation claims from incapable stations while clustering is on", async () => {
    const store = await temporaryStore();
    const capable = await enrollCapableDeveloper(store, "Upgraded station");
    await store.saveTriagePolicy(
      clusteringOn, "oidc:test:admin", DEFAULT_ORGANIZATION_ID);
    // A legacy station activates after enablement — it must not claim
    // work it would push back into the legacy possible-duplicate hold.
    const legacy = await enrollCapableDeveloper(store, "Legacy station", {
      duplicateCapability: false,
    });
    await promoteOnly(store);

    expect(await store.claimNextJob(
      legacy.id,
      new Set(["acme/payments"]),
      DEFAULT_ORGANIZATION_ID,
      60,
      1,
    )).toBeUndefined();
    const claimed = await store.claimNextJob(
      capable.id,
      new Set(["acme/payments"]),
      DEFAULT_ORGANIZATION_ID,
      60,
      1,
    );
    expect(claimed?.claimedBy).toBe(capable.id);
    expect(claimed?.semanticClustering).toBe(true);
  });
});

async function promoteOnly(store: BrokerStore) {
  await store.recordError(observedError());
  const task = await store.claimNextTriageTask("dev_triage_seed");
  const outcome = await store.updateTriageTask(task!.id, {
    state: "complete",
    claimAttempt: task!.attempts,
    result: {
      engine: { adapterId: "codex", accountId: "acct_test" },
      nano: {
        classification: "fatal",
        confidence: 0.93,
        rationale: "Fatal.",
        resolvedModel: "test-nano",
      },
      mini: {
        severity: "critical",
        recovery: "unhandled",
        userImpact: "high",
        confidence: 0.9,
        rationale: "Investigate.",
        resolvedModel: "test-mini",
      },
    },
  });
  return outcome!.job!;
}

async function temporaryStore(): Promise<BrokerStore> {
  const directory = await mkdtemp(join(tmpdir(), "faultline-retirement-"));
  temporaryDirectories.push(directory);
  const store = new BrokerStore(join(directory, "store.json"));
  await store.initialize();
  return store;
}

async function promoteAndPark(store: BrokerStore) {
  await store.recordError(observedError());
  const task = await store.claimNextTriageTask("dev_test");
  const outcome = await store.updateTriageTask(task!.id, {
    state: "complete",
    claimAttempt: task!.attempts,
    result: {
      engine: { adapterId: "codex", accountId: "acct_test" },
      nano: {
        classification: "fatal",
        confidence: 0.93,
        rationale: "Fatal.",
        resolvedModel: "test-nano",
      },
      mini: {
        severity: "critical",
        recovery: "unhandled",
        userImpact: "high",
        confidence: 0.9,
        rationale: "Investigate.",
        resolvedModel: "test-mini",
      },
    },
  });
  const job = outcome!.job!;
  await store.updateJob(job.id, {
    state: "possible-duplicate",
    message: "Possible duplicate requires user review before engine work.",
    duplicateCandidates: [{
      organizationId: DEFAULT_ORGANIZATION_ID,
      adapterId: "github",
      kind: "issue",
      externalId: "42",
      url: "https://github.com/acme/payments/issues/42",
      status: "OPEN",
      title: "Settlement timed out",
    }],
  });
  return job;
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
