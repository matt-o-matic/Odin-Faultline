import type { Incident, InvestigationJob } from "@faultline/contracts";
import { describe, expect, it } from "vitest";
import { attentionInvestigation, incidentAttention } from "./incident-attention.js";
import { emptyData } from "./store-data.js";
import type { StoreContext } from "./store-context.js";
import { WorkQueryStore } from "./store-work-query.js";

const incident = (id: string, overrides: Partial<Incident> = {}): Incident => ({
  id, organizationId: "org_default", title: id, state: "active", status: "investigating",
  occurrences: 1, fingerprint: id, lastSeenAt: "2026-09-09T12:00:00.000Z",
  error: { service: "payments", environment: "production", repository: { slug: "acme/payments" }, attributes: { sourceId: "src_logs" } },
  ...overrides,
} as Incident);

const job = (id: string, incidentId: string, state: InvestigationJob["state"], overrides: Partial<InvestigationJob> = {}): InvestigationJob => ({
  id, incidentId, state, organizationId: "org_default", engineSessionId: id,
  providerReferences: [],
  createdAt: "2026-09-09T12:00:00.000Z", updatedAt: "2026-09-09T12:00:00.000Z",
  ...overrides,
} as InvestigationJob);

describe("incident attention", () => {
  it.each(["OPEN", "CLOSED", "MERGED"])("tracks published PR status %s in Needs attention", (status) => {
    const published = job("job_pr", "inc_pr", "complete", { providerReferences: [{
      organizationId: "org_default", adapterId: "github", kind: "pull-request",
      externalId: "8", url: "https://github.com/acme/payments/pull/8", status,
    }] });
    const reasons = incidentAttention(incident("inc_pr"), published);
    expect(reasons.map((reason) => reason.reason)).toEqual(status === "MERGED" ? [] : ["pull-request"]);
    if (status === "CLOSED") expect(reasons[0]?.label).toContain("without merge");
  });
  it("returns simultaneous reasons in priority order and only uses recorded control attribution", () => {
    const candidate = job("job_hold", "inc_hold", "awaiting-publication-approval", {
      control: "operator",
      t3Automation: { mode: "paused", reason: "operator", requestedBy: "oidc:alice", cursor: 0, gapDetected: false },
    });
    const result = incidentAttention(incident("inc_hold", {
      duplicateSuggestion: { incidentId: "inc_other", rationale: "Same failure", createdAt: candidate.createdAt },
    }), candidate);
    expect(result.map((item) => item.reason)).toEqual(["operator-hold", "approval", "duplicate-suggestion"]);
    expect(result[0]).toMatchObject({ actor: "oidc:alice", label: "Operator hold by oidc:alice", runId: "job_hold" });
    expect(incidentAttention(incident("inc_hold"), { ...candidate, t3Automation: undefined })[0])
      .toEqual({ reason: "operator-hold", label: "Operator hold", priority: 1, runId: "job_hold" });
  });

  it("shows an operator decision without inferred control and leaves explicit cancellation out of attention", () => {
    expect(incidentAttention(incident("inc_one"), job("job_one", "inc_one", "awaiting-operator-submission"))[0]?.reason).toBe("operator-hold");
    expect(incidentAttention(incident("inc_one"), job("job_one", "inc_one", "cancelled", {
      control: "operator", engineWorkspace: { status: "retained", stationId: "dev_one", retainedAt: "2026-09-09T12:00:00.000Z" },
      failureCheckpoint: { stage: "verification", recoverableFrom: "verification", failedAt: "2026-09-09T12:00:00.000Z", detail: "Cancelled" },
    }))).toEqual([]);
  });

  it("keeps incident suggestions visible without a run and clears dismissed or closed attention", () => {
    const suggestion = { incidentId: "inc_other", rationale: "Same failure", createdAt: "2026-09-09T12:00:00.000Z" };
    expect(incidentAttention(incident("inc_one", { duplicateSuggestion: suggestion })))
      .toEqual([{ reason: "duplicate-suggestion", label: "Duplicate suggestion", priority: 4 }]);
    expect(incidentAttention(incident("inc_one", { duplicateSuggestion: { ...suggestion, dismissedAt: suggestion.createdAt } }))).toEqual([]);
    expect(incidentAttention(incident("inc_one", { state: "closed" }), job("job_one", "inc_one", "failed"))).toEqual([]);
    expect(incidentAttention(incident("inc_one"), job("job_one", "inc_one", "complete", { control: "operator" }))).toEqual([]);
  });

  it("selects the same authoritative run despite newer historical records and deterministic ties", () => {
    const active = job("job_a", "inc_one", "awaiting-publication-approval");
    expect(attentionInvestigation([active, job("job_new", "inc_one", "complete", { createdAt: "2026-09-10T12:00:00.000Z" })])).toEqual(active);
    expect(attentionInvestigation([active, { ...active, id: "job_b" }])?.id).toBe("job_b");
  });

  it("filters and sorts before pagination, scopes tenants, and preserves multiple reasons", async () => {
    const data = { ...emptyData(), incidents: [incident("inc_failure"), incident("inc_hold"), incident("inc_working"), incident("inc_other", { organizationId: "org_other" })],
      jobs: [job("job_failure", "inc_failure", "failed"), job("job_hold", "inc_hold", "awaiting-publication-approval", { control: "operator" }), job("job_working", "inc_working", "running-engine"), job("job_other", "inc_other", "failed", { organizationId: "org_other" })] };
    const store = new WorkQueryStore({ backend: {}, read: async () => data } as unknown as StoreContext);
    const options = { organizationId: "org_default", page: 1, pageSize: 1, sort: "attention" as const, attention: true };
    const first = await store.listIncidents(options);
    expect(first.total).toBe(2);
    expect(first.items[0]?.id).toBe("inc_hold");
    expect(first.items[0]?.attention?.map((item) => item.reason)).toEqual(["operator-hold", "approval"]);
    expect((await store.listIncidents({ ...options, page: 2 })).items[0]?.id).toBe("inc_failure");
    expect((await store.listIncidents({ ...options, operatorHoldOnly: true })).total).toBe(1);
    expect((await store.listIncidents({ ...options, attentionReason: "approval" })).items[0]?.id).toBe("inc_hold");
    expect((await store.listIncidents({ ...options, sourceId: "src_missing" })).total).toBe(0);
    expect((await store.listIncidents({ ...options, repositoryId: "acme/missing" })).total).toBe(0);
    expect((await store.listJobs({ organizationId: "org_default", page: 1, pageSize: 1, sort: "newest", modes: ["decision-approval"], incidentId: "inc_hold" })).items[0])
      .toMatchObject({ id: "job_hold", mode: "decision-approval", control: "operator" });
  });
});
