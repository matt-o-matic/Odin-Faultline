import { expect, it, vi } from "vitest";
import { RepositoryPolicySchema, type ProviderAdapter, type ProviderObjectReference } from "@faultline/contracts";
import { refreshPullRequest } from "./pull-request-refresh.js";

const reference: ProviderObjectReference = { organizationId: "org_local", adapterId: "github",
  kind: "pull-request", externalId: "8", url: "https://github.com/acme/api/pull/8", status: "OPEN" };
const other = { ...reference, externalId: "9", url: "https://github.com/acme/api/pull/9" };
const policies = new Map([["acme/api", RepositoryPolicySchema.parse({ slug: "acme/api", localPath: "/source/api",
  scm: { adapterId: "github" }, tracker: { adapterId: "github" } })]]);

function fixture() {
  const broker = vi.fn().mockResolvedValueOnce(Response.json({
    job: { id: "job_one", state: "complete", providerReferences: [other, reference] },
    incident: { error: { repository: { slug: "acme/api" } } },
  })).mockResolvedValue(Response.json({ status: "MERGED" }));
  const getReferenceStatus = vi.fn().mockResolvedValue({ ...reference, status: "MERGED" });
  const provider = { id: "github", getReferenceStatus } as unknown as ProviderAdapter;
  return { broker, getReferenceStatus, run: (url = reference.url) =>
    refreshPullRequest({ runId: "job_one", referenceUrl: url }, broker, policies, [provider]) };
}

it("selects only the requested recorded PR when the job has several references", async () => {
  const f = fixture();
  expect(await f.run()).toBe("PR #8 is merged.");
  expect(f.getReferenceStatus).toHaveBeenCalledExactlyOnceWith(reference, policies.get("acme/api")!.scm, { slug: "acme/api" });
  expect(f.broker).toHaveBeenCalledTimes(2);
  expect(JSON.parse(f.broker.mock.calls[1]![1].body)).toEqual({ ...reference, status: "MERGED" });
});

it("does not query an unrecorded PR", async () => {
  const f = fixture();
  await expect(f.run("https://github.com/acme/api/pull/99")).rejects.toThrow("recorded PR");
  expect(f.getReferenceStatus).not.toHaveBeenCalled();
  expect(f.broker).toHaveBeenCalledTimes(1);
});

it("does not save a provider result for a different PR", async () => {
  const f = fixture();
  f.getReferenceStatus.mockResolvedValue(other);
  await expect(f.run()).rejects.toThrow("different PR");
  expect(f.broker).toHaveBeenCalledTimes(1);
});

it("reports a failed status save", async () => {
  const f = fixture();
  f.broker.mockResolvedValue(new Response("unavailable", { status: 503 }));
  await expect(f.run()).rejects.toThrow("could not be saved");
});
