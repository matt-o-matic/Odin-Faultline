import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DEFAULT_ORGANIZATION_ID,
  type ApprovalRecord,
  type ObservedError,
} from "@faultline/contracts";
import { afterEach, describe, expect, it } from "vitest";
import type { StateTransactionScope } from "./state-backend.js";
import { BrokerStore } from "./store.js";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((directory) =>
    rm(directory, { recursive: true, force: true })));
});

describe("updateJob transaction scope", () => {
  it("uses row-qualified incident and approval locks", async () => {
    const directory = await mkdtemp(join(tmpdir(), "faultline-job-scope-"));
    temporaryDirectories.push(directory);
    const store = new BrokerStore(join(directory, "store.json"));
    await store.initialize();
    const recorded = await store.recordError(observedError());
    const job = await store.createJob(
      recorded.incident.id,
      DEFAULT_ORGANIZATION_ID,
    );
    const unrelated = await store.recordError(observedError("billing"));
    const unrelatedJob = await store.createJob(
      unrelated.incident.id,
      DEFAULT_ORGANIZATION_ID,
    );
    const approvalIds = ["apr_first", "apr_second"];
    const document = await store.backend.read() as {
      approvals: ApprovalRecord[];
    };
    document.approvals.push(
      ...approvalIds.map((id) => approval(
        id,
        job!.id,
        recorded.incident.id,
      )),
      approval(
        "apr_unrelated",
        unrelatedJob!.id,
        unrelated.incident.id,
      ),
    );
    await store.backend.write(document);
    const unrelatedIncidentBefore = await store.getIncident(
      unrelated.incident.id,
    );
    const write = store.backend.write.bind(store.backend);
    let scope: StateTransactionScope | undefined;
    store.backend.write = async (document, nextScope) => {
      scope = nextScope;
      await write(document, nextScope);
    };

    await store.updateJob(job!.id, {
      state: "failed",
      message: "Deterministic test failure.",
    });

    expect(scope).toEqual({
      organizationId: DEFAULT_ORGANIZATION_ID,
      collections: ["jobs", "incidents", "approvals", "audits"],
      appendOnlyCollections: ["audits"],
      locks: [
        { collection: "jobs", ids: [job!.id] },
        { collection: "incidents", ids: [recorded.incident.id] },
        { collection: "approvals", ids: approvalIds },
      ],
    });
    await expect(Promise.all(approvalIds.map((id) =>
      store.getApproval(id, DEFAULT_ORGANIZATION_ID))))
      .resolves.toEqual(approvalIds.map(() =>
        expect.objectContaining({ status: "cancelled" })));
    await expect(store.getApproval(
      "apr_unrelated",
      DEFAULT_ORGANIZATION_ID,
    )).resolves.toMatchObject({ status: "pending" });
    await expect(store.getIncident(unrelated.incident.id))
      .resolves.toEqual(unrelatedIncidentBefore);
  });
});

function approval(
  id: string,
  jobId: string,
  incidentId: string,
): ApprovalRecord {
  return {
    id,
    organizationId: DEFAULT_ORGANIZATION_ID,
    jobId,
    incidentId,
    repositorySlug: "acme/payments",
    type: "issue-publication",
    status: "pending",
    requestedBy: "dev_scope_test",
    requestedAt: "2026-07-24T18:05:00.000Z",
    summary: "Publish the issue.",
  };
}

function observedError(service = "payments"): ObservedError {
  return {
    organizationId: DEFAULT_ORGANIZATION_ID,
    source: "flat-file",
    service,
    environment: "production",
    severity: "error",
    message: "Settlement timed out",
    occurredAt: "2026-07-24T18:00:00.000Z",
    repository: { slug: "acme/payments" },
    attributes: {},
  };
}
