import { expect, it } from "vitest";
import { InvestigationJobSchema } from "@faultline/contracts";
import { OdinIngestionStore } from "./store-odin-ingestion.js";
import type { StoreContext } from "./store-context.js";
import type { OdinSource } from "./odin-ingestion-data.js";

const source = { organizationId: "org_test", id: "odin_source" } as OdinSource;
function fixture(status = "MERGED") {
  const receipt = { organizationId: "org_test", sourceId: source.id, reportId: "report_one", incidentId: "inc_one" };
  const incident = { id: "inc_one", organizationId: "org_test", state: "closed", combinedInvestigation: undefined as undefined | { jobId: string } };
  const job = InvestigationJobSchema.parse({
    id: "job_one", organizationId: "org_test", incidentId: incident.id,
    state: "complete", correlationId: "cor_one", traceId: "trace_one",
    createdAt: "2026-09-19T12:00:00Z", updatedAt: "2026-09-19T13:00:00Z",
    engineSummary: "Prevent duplicate checkout submissions.",
    providerReferences: [{ organizationId: "org_test", adapterId: "github", kind: "pull-request",
      externalId: "8", url: "https://github.com/acme/website/pull/8", status, title: "Fix checkout" }],
  });
  const data = { odinReceipts: [receipt], incidents: [incident], jobs: [job] };
  // Odin polls this per open report: only the receipts are read whole, never the incident or job collections.
  const store = new OdinIngestionStore({ read: async (scope: unknown) => {
    expect(scope).toEqual({ organizationId: "org_test", collections: ["odinReceipts"] });
    return { odinReceipts: data.odinReceipts };
  }, readConsoleDetail: async (input: unknown) => {
    expect(input).toEqual({ organizationId: "org_test", incidentId: receipt.incidentId });
    return { incidents: data.incidents, jobs: data.jobs };
  } } as unknown as StoreContext);
  return { data, job, incident, receipt, resolve: () => store.resolution(source, receipt.reportId) };
}

it.each(["OPEN", "CLOSED", "merged"])("does not treat incident closure or PR %s as verified merge", async (status) => {
  expect(await fixture(status).resolve()).toMatchObject({ merged: false });
});

it("requires a complete job and every change request merged", async () => {
  const f = fixture();
  f.job.state = "failed";
  expect(await f.resolve()).toMatchObject({ merged: false });
  f.job.state = "complete";
  f.job.providerReferences.push({ ...f.job.providerReferences[0]!, externalId: "9", status: "OPEN" });
  expect(await f.resolve()).toMatchObject({ merged: false });
  f.job.providerReferences = [];
  expect(await f.resolve()).toMatchObject({ merged: false });
});

it("returns bounded evidence and tolerates absent summaries and titles", async () => {
  const f = fixture();
  f.job.engineSummary = "x".repeat(20_000);
  expect(await f.resolve()).toMatchObject({ fixSummary: "x".repeat(12_000) });
  delete f.job.engineSummary;
  delete f.job.providerReferences[0]!.title;
  expect(await f.resolve()).toEqual({ reportId: "report_one", incidentId: "inc_one", merged: true,
    mergeId: "https://github.com/acme/website/pull/8", pullRequest: { url: "https://github.com/acme/website/pull/8" } });
});

it("does not expose receipts, jobs, or references from another source or organization", async () => {
  for (const field of ["receiptSource", "receiptOrg", "incidentOrg", "jobOrg", "referenceOrg"]) {
    const f = fixture();
    if (field === "receiptSource") f.receipt.sourceId = "odin_other";
    if (field === "receiptOrg") f.receipt.organizationId = "org_other";
    if (field === "incidentOrg") f.incident.organizationId = "org_other";
    if (field === "jobOrg") f.job.organizationId = "org_other";
    if (field === "referenceOrg") f.job.providerReferences[0]!.organizationId = "org_other";
    expect((await f.resolve())?.merged).not.toBe(true);
  }
});

it("honors current combined membership while keeping the receipt incident ID", async () => {
  const f = fixture();
  f.job.incidentId = "inc_primary";
  f.job.combinedIncidentIds = [f.incident.id];
  expect(await f.resolve()).toMatchObject({ merged: false });
  f.incident.combinedInvestigation = { jobId: f.job.id };
  expect(await f.resolve()).toMatchObject({ merged: true, incidentId: "inc_one" });
  f.incident.combinedInvestigation.jobId = "job_replacement";
  expect(await f.resolve()).toMatchObject({ merged: false });
});

it("does not use an old merged run when a newer investigation is unfinished", async () => {
  const f = fixture();
  f.data.jobs.push({ ...f.job, id: "job_new", createdAt: "2026-09-19T14:00:00Z", state: "queued", providerReferences: [] });
  expect(await f.resolve()).toMatchObject({ merged: false });
});
