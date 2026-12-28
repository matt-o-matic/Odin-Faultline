import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  DEFAULT_ORGANIZATION_ID,
  type ObservedError,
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

describe("incident corrections", () => {
  it("marks an incident as a duplicate: link, alias, variant, and correction", async () => {
    const store = await temporaryStore();
    const primary = (await store.recordError(observedError({
      message: "Error: primary failure",
    }))).incident;
    const duplicate = (await store.recordError(observedError({
      message: "Error: other failure",
    }))).incident;

    const marked = await store.linkIncidentDuplicate(
      DEFAULT_ORGANIZATION_ID,
      duplicate.id,
      primary.id,
      "oidc:test:operator",
      "mark-duplicate",
    );

    expect(marked?.duplicateOfIncidentId).toBe(primary.id);
    expect(marked?.corrections?.[0]).toMatchObject({
      kind: "mark-duplicate",
      otherIncidentId: primary.id,
      actor: "oidc:test:operator",
    });
    const refreshedPrimary = await store.getIncident(primary.id);
    expect(refreshedPrimary?.fingerprintAliases).toContain(duplicate.fingerprint);
    expect(refreshedPrimary?.variants?.[0]?.fingerprint).toBe(duplicate.fingerprint);
    expect((await store.listAudits(DEFAULT_ORGANIZATION_ID))
      .some((event) => event.action === "incident.mark-duplicate")).toBe(true);
  });

  it("resolves a linked target to its primary and refuses cycles", async () => {
    const store = await temporaryStore();
    const primary = (await store.recordError(observedError({
      message: "Error: primary failure",
    }))).incident;
    const middle = (await store.recordError(observedError({
      message: "Error: middle failure",
    }))).incident;
    const third = (await store.recordError(observedError({
      message: "Error: third failure",
    }))).incident;
    await store.linkIncidentDuplicate(
      DEFAULT_ORGANIZATION_ID, middle.id, primary.id, "oidc:test:operator", "mark-duplicate");

    const linked = await store.linkIncidentDuplicate(
      DEFAULT_ORGANIZATION_ID, third.id, middle.id, "oidc:test:operator", "mark-duplicate");
    expect(linked?.duplicateOfIncidentId).toBe(primary.id);

    await expect(store.linkIncidentDuplicate(
      DEFAULT_ORGANIZATION_ID, primary.id, middle.id, "oidc:test:operator", "mark-duplicate"))
      .rejects.toThrow(/cannot be collapsed under itself|Separate the incidents/);
  });

  it("refuses to collapse a primary that still has linked duplicates", async () => {
    const store = await temporaryStore();
    const primary = (await store.recordError(observedError({
      message: "Error: primary failure",
    }))).incident;
    const child = (await store.recordError(observedError({
      message: "Error: child failure",
    }))).incident;
    const other = (await store.recordError(observedError({
      message: "Error: other failure",
    }))).incident;
    await store.linkIncidentDuplicate(
      DEFAULT_ORGANIZATION_ID, child.id, primary.id, "oidc:test:operator", "mark-duplicate");

    await expect(store.linkIncidentDuplicate(
      DEFAULT_ORGANIZATION_ID, primary.id, other.id, "oidc:test:operator", "merge"))
      .rejects.toThrow(/Separate the incidents grouped under this one first/);
  });

  it("rejects a cross-organization link", async () => {
    const store = await temporaryStore();
    const primary = (await store.recordError(observedError({
      message: "Error: primary failure",
    }))).incident;
    const foreign = (await store.recordError(observedError({
      message: "Error: foreign failure",
      organizationId: "org_other",
    }))).incident;

    await expect(store.linkIncidentDuplicate(
      DEFAULT_ORGANIZATION_ID, primary.id, foreign.id, "oidc:test:operator", "merge"))
      .rejects.toThrow(/does not exist in this organization/);
  });

  it("rejects linking a duplicate to a closed primary", async () => {
    const store = await temporaryStore();
    const primary = (await store.recordError(observedError({
      message: "Error: closed primary failure",
    }))).incident;
    const duplicate = (await store.recordError(observedError({
      message: "Error: later duplicate failure",
    }))).incident;
    await store.closeIncident(
      DEFAULT_ORGANIZATION_ID,
      primary.id,
      { code: "not-an-issue" },
      "oidc:test:operator",
    );

    await expect(store.linkIncidentDuplicate(
      DEFAULT_ORGANIZATION_ID,
      duplicate.id,
      primary.id,
      "oidc:test:operator",
      "mark-duplicate",
    )).rejects.toThrow(/closed incident cannot accept linked duplicates/);
  });

  it("separates a linked duplicate and removes the alias so it accrues independently again", async () => {
    const store = await temporaryStore();
    const primary = (await store.recordError(observedError({
      message: "Error: primary failure",
    }))).incident;
    const duplicate = (await store.recordError(observedError({
      message: "Error: other failure",
    }))).incident;
    await store.linkIncidentDuplicate(
      DEFAULT_ORGANIZATION_ID, duplicate.id, primary.id, "oidc:test:operator", "mark-duplicate");

    const separated = await store.separateIncident(
      DEFAULT_ORGANIZATION_ID, duplicate.id, {}, "oidc:test:operator");

    expect(separated?.duplicateOfIncidentId).toBeUndefined();
    const refreshedPrimary = await store.getIncident(primary.id);
    expect(refreshedPrimary?.fingerprintAliases ?? []).not.toContain(duplicate.fingerprint);
    expect(refreshedPrimary?.variants ?? []).toEqual([]);

    const next = await store.recordError(observedError({
      message: "Error: other failure",
      occurredAt: "2026-07-21T21:00:00.000Z",
    }));
    expect(next.incident.id).toBe(duplicate.id);
    expect(next.incident.occurrences).toBe(2);
  });

  it("detaches a grouped variant fingerprint so its next occurrence opens a new incident", async () => {
    const store = await temporaryStore();
    const primary = (await store.recordError(observedError({
      message: "Error: primary failure",
    }))).incident;
    const duplicate = (await store.recordError(observedError({
      message: "Error: other failure",
    }))).incident;
    await store.linkIncidentDuplicate(
      DEFAULT_ORGANIZATION_ID, duplicate.id, primary.id, "oidc:test:operator", "mark-duplicate");

    const detached = await store.separateIncident(
      DEFAULT_ORGANIZATION_ID,
      primary.id,
      { fingerprint: duplicate.fingerprint },
      "oidc:test:operator",
    );
    expect(detached?.fingerprintAliases).toBeUndefined();
    expect(detached?.corrections?.[0]).toMatchObject({
      kind: "separate",
      fingerprint: duplicate.fingerprint,
    });
    // The linked child is unlinked with its fingerprint, so the next
    // occurrence accrues on the restored incident, not the primary.
    const child = await store.getIncident(duplicate.id);
    expect(child?.duplicateOfIncidentId).toBeUndefined();
    const next = await store.recordError(observedError({
      message: "Error: other failure",
      occurredAt: "2026-07-21T21:00:00.000Z",
    }));
    expect(next.incident.id).toBe(duplicate.id);
  });

  it("re-parenting a linked duplicate detaches it from the old primary first", async () => {
    const store = await temporaryStore();
    const first = (await store.recordError(observedError({
      message: "Error: primary failure",
    }))).incident;
    const second = (await store.recordError(observedError({
      message: "Error: second primary",
    }))).incident;
    const child = (await store.recordError(observedError({
      message: "Error: child failure",
    }))).incident;
    await store.linkIncidentDuplicate(
      DEFAULT_ORGANIZATION_ID, child.id, first.id, "oidc:test:operator", "mark-duplicate");
    await store.linkIncidentDuplicate(
      DEFAULT_ORGANIZATION_ID, child.id, second.id, "oidc:test:operator", "mark-duplicate");

    const oldPrimary = await store.getIncident(first.id);
    expect(oldPrimary?.fingerprintAliases ?? []).not.toContain(child.fingerprint);
    expect(oldPrimary?.variants ?? []).toEqual([]);
    const newPrimary = await store.getIncident(second.id);
    expect(newPrimary?.fingerprintAliases).toContain(child.fingerprint);
    expect((await store.getIncident(child.id))?.duplicateOfIncidentId)
      .toBe(second.id);
  });

  it("binds merge to the active suggestion and leaves mark-duplicate general", async () => {
    const store = await temporaryStore();
    const primary = (await store.recordError(observedError({
      message: "Error: primary failure",
    }))).incident;
    const other = (await store.recordError(observedError({
      message: "Error: other failure",
    }))).incident;

    await expect(store.linkIncidentDuplicate(
      DEFAULT_ORGANIZATION_ID, other.id, primary.id, "oidc:test:operator", "merge"))
      .rejects.toThrow(/Merge accepts the active possible-duplicate suggestion/);
    const detail = await store.getIncidentDetail(other.id, DEFAULT_ORGANIZATION_ID);
    expect(detail?.actions?.merge.allowed).toBe(false);
    expect(detail?.actions?.markDuplicate.allowed).toBe(true);
  });

  it("dismisses a suggestion once and projects incident actions accordingly", async () => {
    const store = await temporaryStore();
    await enrollCapableDeveloper(store);
    await store.saveTriagePolicy({
      recurrenceWindowMinutes: 24 * 60,
      nanoClassTier: "nano-class",
      miniClassTier: "mini-class",
      semanticClustering: true,
    }, "oidc:test:admin", DEFAULT_ORGANIZATION_ID);
    const primary = (await store.recordError(observedError({
      message: "Error: primary failure",
    }))).incident;
    await store.claimNextTriageTask("dev_test");
    const suggested = await store.recordError(observedError({
      message: "Error: other failure",
    }));
    const task = await store.claimNextTriageTask("dev_test");
    await store.updateTriageTask(task!.id, {
      state: "complete",
      claimAttempt: task!.attempts,
      result: {
        engine: { adapterId: "codex", accountId: "acct_test" },
        nano: {
          classification: "non-fatal",
          confidence: 0.9,
          rationale: "Handled.",
          resolvedModel: "test-nano",
        },
        mini: {
          severity: "error",
          recovery: "recovered",
          userImpact: "low",
          confidence: 0.8,
          rationale: "Recovered.",
          resolvedModel: "test-mini",
        },
        duplicateClassification: {
          verdict: "possible-duplicate",
          candidateIncidentId: primary.id,
          causalEvidence: "Similar frames.",
          rationale: "Could be the same.",
          failOpen: false,
          classifiedAt: "2026-07-21T20:05:00.000Z",
        },
      },
    });

    const before = await store.getIncidentDetail(
      suggested.incident.id, DEFAULT_ORGANIZATION_ID);
    expect(before?.actions?.dismissSuggestion.allowed).toBe(true);
    expect(before?.actions?.merge.allowed).toBe(true);

    const dismissed = await store.dismissDuplicateSuggestion(
      DEFAULT_ORGANIZATION_ID, suggested.incident.id, "oidc:test:operator");
    expect(dismissed?.duplicateSuggestion?.dismissedAt).toBeTruthy();
    expect(dismissed?.duplicateSuggestion?.dismissedBy).toBe("oidc:test:operator");

    await expect(store.dismissDuplicateSuggestion(
      DEFAULT_ORGANIZATION_ID, suggested.incident.id, "oidc:test:operator"))
      .rejects.toThrow(/no active possible-duplicate suggestion/);
    const after = await store.getIncidentDetail(
      suggested.incident.id, DEFAULT_ORGANIZATION_ID);
    expect(after?.actions?.dismissSuggestion.allowed).toBe(false);
  });

  it("projects collapse-aware actions on incident detail", async () => {
    const store = await temporaryStore();
    const primary = (await store.recordError(observedError({
      message: "Error: primary failure",
    }))).incident;
    const duplicate = (await store.recordError(observedError({
      message: "Error: other failure",
    }))).incident;
    await store.linkIncidentDuplicate(
      DEFAULT_ORGANIZATION_ID, duplicate.id, primary.id, "oidc:test:operator", "mark-duplicate");

    const linkedDetail = await store.getIncidentDetail(
      duplicate.id, DEFAULT_ORGANIZATION_ID);
    expect(linkedDetail?.actions).toMatchObject({
      merge: { allowed: false },
      markDuplicate: { allowed: false },
      separate: { allowed: true },
    });
    const primaryDetail = await store.getIncidentDetail(
      primary.id, DEFAULT_ORGANIZATION_ID);
    expect(primaryDetail?.actions).toMatchObject({
      merge: { allowed: false },
      separate: { allowed: true },
    });
  });
});

async function temporaryStore(): Promise<BrokerStore> {
  const directory = await mkdtemp(join(tmpdir(), "faultline-corrections-"));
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
