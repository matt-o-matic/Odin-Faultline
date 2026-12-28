import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AzureDevOpsSourceSchema,
  AzureDevOpsWorkItemSnapshotSchema,
} from "@faultline/contracts";
import { afterEach, describe, expect, it } from "vitest";
import { BrokerStore } from "./store.js";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((directory) =>
    rm(directory, { recursive: true, force: true })));
});

describe("Azure DevOps persistence", () => {
  it("encrypts PATs and returns only credential summaries", async () => {
    const { store, path } = await temporaryStore();

    const summary = await store.saveAzureDevOpsCredential({
      id: "azure_devops_credential_primary",
      accountId: "azure_devops_account_primary",
      pat: "private-pat",
    }, "org_test", "test:admin");

    expect(summary).not.toHaveProperty("ciphertext");
    expect(await readFile(path, "utf8")).not.toContain("private-pat");
    expect(await store.getAzureDevOpsCredential(
      "org_test",
      "azure_devops_credential_primary",
    )).toBe("private-pat");
    expect(await store.getAzureDevOpsCredential(
      "org_other",
      "azure_devops_credential_primary",
    )).toBeUndefined();
  });

  it("deduplicates one remote work item into one incident and intake", async () => {
    const { store } = await temporaryStore();
    const source = AzureDevOpsSourceSchema.parse({
      id: "azure_devops_source_api",
      label: "API",
      accountId: "azure_devops_account_primary",
      project: "API",
      filterIds: ["azure_devops_filter_api"],
    });
    const original = AzureDevOpsWorkItemSnapshotSchema.parse({
      id: 42,
      revision: 1,
      url: "https://dev.azure.com/acme/API/_workitems/edit/42",
      title: "Lease expires while preparing worktree",
      body: "The job cannot start.",
      workItemType: "Bug",
      state: "New",
      tags: ["faultline"],
      changedAt: "2026-08-13T12:00:00.000Z",
      createdAt: "2026-08-13T11:00:00.000Z",
    });

    const first = await store.recordAzureDevOpsWorkItem({
      organizationId: "org_test",
      accountId: source.accountId,
      source,
      filterId: "azure_devops_filter_api",
      repositorySlug: "acme/api",
      environment: "production",
      workItem: original,
    });
    const second = await store.recordAzureDevOpsWorkItem({
      organizationId: "org_test",
      accountId: source.accountId,
      source,
      filterId: "azure_devops_filter_api",
      repositorySlug: "acme/api",
      environment: "production",
      workItem: { ...original, revision: 2, state: "Active" },
    });

    expect(first.created).toBe(true);
    expect(second.created).toBe(false);
    expect(second.incident.id).toBe(first.incident.id);
    expect(first.incident.error.environment).toBe("production");
    expect(second.intake.id).toBe(first.intake.id);
    expect(second.incident.state).toBe("active");
    expect(second.intake.workItem.revision).toBe(2);
    expect(await store.getIncidentDetail(first.incident.id, "org_test"))
      .toMatchObject({ manualStart: { allowed: true, code: "eligible" } });
  });

  it("keeps outbound work items in the same project state-sync path", async () => {
    const { store } = await temporaryStore();
    const source = AzureDevOpsSourceSchema.parse({
      id: "azure_devops_source_api",
      label: "API",
      accountId: "azure_devops_account_primary",
      project: "API",
      filterIds: [],
    });
    const recorded = await store.recordError({
      organizationId: "org_test",
      source: "flat-file",
      service: "api",
      environment: "production",
      severity: "error",
      message: "Lease expired",
      occurredAt: "2026-08-13T11:00:00.000Z",
      repository: { slug: "acme/api" },
      attributes: {},
    });
    const item = AzureDevOpsWorkItemSnapshotSchema.parse({
      id: 84,
      revision: 1,
      url: "https://dev.azure.com/acme/API/_workitems/edit/84",
      title: "Lease expired",
      body: "Created by Faultline.",
      workItemType: "Issue",
      state: "New",
      tags: ["faultline"],
      changedAt: "2026-08-13T12:00:00.000Z",
      createdAt: "2026-08-13T12:00:00.000Z",
    });
    const link = await store.saveOutboundAzureDevOpsLink({
      organizationId: "org_test",
      accountId: source.accountId,
      sourceId: source.id,
      project: source.project,
      incidentId: recorded.incident.id,
      workItem: item,
    });

    const [linked] = await store.listAzureDevOpsLinksForSource("org_test", source.id);
    expect(linked).toMatchObject({ link: { id: link.id }, incident: { id: recorded.incident.id } });
    expect(linked?.intake).toBeUndefined();
    expect(await store.updateLinkedAzureDevOpsWorkItem({
      organizationId: "org_test",
      linkId: link.id,
      incidentId: recorded.incident.id,
      source,
      workItem: { ...item, revision: 2, state: "Closed" },
    })).toBe(true);
    expect(await store.getIncident(recorded.incident.id, "org_test")).toMatchObject({
      state: "closed",
      azureDevOps: { workItemId: 84, revision: 2, remoteState: "Closed" },
    });
  });
});

async function temporaryStore() {
  const directory = await mkdtemp(join(tmpdir(), "faultline-azure-devops-"));
  temporaryDirectories.push(directory);
  const path = join(directory, "state.json");
  const store = new BrokerStore(path, {
    emailCredentialKey: Buffer.alloc(32, 17).toString("base64"),
  });
  await store.initialize();
  return { store, path };
}
