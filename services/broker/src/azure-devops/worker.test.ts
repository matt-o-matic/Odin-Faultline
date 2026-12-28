import { AzureDevOpsSourceSchema } from "@faultline/contracts";
import { describe, expect, it, vi } from "vitest";
import type { BrokerStore } from "../store.js";
import {
  AzureDevOpsIngestionWorker,
  azureDevOpsScanSince,
  nextAzureDevOpsWatermark,
} from "./worker.js";

describe("Azure DevOps ingestion worker", () => {
  it("advances the first-poll watermark while isolating local-state sync failures", async () => {
    const now = "2026-08-13T12:00:00.000Z";
    const source = AzureDevOpsSourceSchema.parse({
      id: "azure_devops_source_api",
      label: "API",
      accountId: "azure_devops_account_primary",
      project: "API",
      filterIds: ["azure_devops_filter_api"],
    });
    const saveAzureDevOpsSourceState = vi.fn(async (state) => state);
    const saveAzureDevOpsLink = vi.fn(async (link) => link);
    const recordAzureDevOpsWorkItem = vi.fn();
    const request = vi.fn(async (url: string) => {
      if (url.includes("/wiql?")) {
        return new Response(JSON.stringify({ workItems: [] }), { status: 200 });
      }
      if (url.includes("/workitems/11?")) {
        return new Response(JSON.stringify({ error: "deleted" }), { status: 404 });
      }
      return new Response(JSON.stringify({
        id: 12,
        rev: 4,
        url: "https://dev.azure.com/acme/API/_workitems/edit/12",
        fields: {
          "System.Title": "Second item",
          "System.WorkItemType": "Issue",
          "System.State": "Closed",
          "System.ChangedDate": now,
          "System.CreatedDate": now,
        },
      }), { status: 200 });
    });
    const links = [11, 12].map((workItemId) => ({
      link: {
        id: `azure_devops_link_${workItemId}`,
        organizationId: "org_test",
        sourceId: source.id,
        accountId: source.accountId,
        workItemId,
        workItemUrl: `https://dev.azure.com/acme/API/_workitems/edit/${workItemId}`,
        incidentId: `inc_${workItemId}`,
        revision: 3,
        remoteState: "Doing",
        lastIncidentState: "open",
        createdAt: now,
        updatedAt: now,
      },
      incident: {
        id: `inc_${workItemId}`,
        organizationId: "org_test",
        state: "closed",
      },
    }));
    const store = {
      listDueAzureDevOpsSourceRefs: vi.fn(async () => [{
        organizationId: "org_test",
        sourceId: source.id,
      }]),
      listAzureDevOpsConfiguration: vi.fn(async () => ({
        accounts: [{
          id: source.accountId,
          label: "Primary",
          organization: "acme",
          credentialId: "azure_devops_credential_primary",
          providerRegistrationId: "prg_azure_primary",
          enabled: true,
        }],
        sources: [source],
        filters: [{
          id: "azure_devops_filter_api",
          label: "API",
          enabled: true,
          environment: "production",
          workItemTypes: ["Issue"],
          states: ["Doing"],
          assignees: ["owner@example.com"],
          tags: ["api"],
          target: { kind: "repository", repositorySlug: "acme/api" },
        }],
        repositories: [{ slug: "acme/api", associations: { services: [] } }],
      })),
      claimAzureDevOpsSourceLease: vi.fn(async () => ({
        organizationId: "org_test",
        sourceId: source.id,
        health: { state: "unknown", consecutiveFailures: 0 },
        leaseOwner: "worker_test",
        leaseExpiresAt: "2026-08-13T12:05:00.000Z",
        updatedAt: now,
      })),
      getAzureDevOpsCredential: vi.fn(async () => "pat"),
      listAzureDevOpsLinksForSource: vi.fn(async () => links),
      saveAzureDevOpsSourceState,
      saveAzureDevOpsLink,
      recordAzureDevOpsWorkItem,
    } as unknown as BrokerStore;
    const worker = new AzureDevOpsIngestionWorker(store, {
      workerId: "worker_test",
      now: () => now,
      fetch: request as typeof fetch,
    });

    await worker.runOnce();

    expect(request).toHaveBeenCalledTimes(3);
    expect(recordAzureDevOpsWorkItem).not.toHaveBeenCalled();
    expect(saveAzureDevOpsSourceState).toHaveBeenCalledWith(expect.objectContaining({
      changedSince: now,
      reconciliationVersion: 1,
      reconciliationFingerprint: expect.any(String),
      health: expect.objectContaining({
        state: "degraded",
        consecutiveFailures: 1,
        detail: expect.stringContaining("#11"),
      }),
    }), "worker_test");
    expect(saveAzureDevOpsLink).toHaveBeenCalledTimes(1);
    expect(saveAzureDevOpsLink).toHaveBeenCalledWith(expect.objectContaining({
      workItemId: 12,
      remoteState: "Closed",
      lastIncidentState: "closed",
    }));
  });

  it("overlaps each scan and never moves the watermark backward", () => {
    expect(azureDevOpsScanSince("2026-08-13T12:10:00.000Z"))
      .toBe("2026-08-13T12:05:00.000Z");
    expect(nextAzureDevOpsWatermark(
      "2026-08-13T12:00:00.000Z",
      "2026-08-13T12:10:00.000Z",
      undefined,
    )).toBe("2026-08-13T12:10:00.000Z");
    expect(nextAzureDevOpsWatermark(
      "2026-08-13T12:12:00.000Z",
      "2026-08-13T12:10:00.000Z",
      undefined,
    )).toBe("2026-08-13T12:12:00.000Z");
  });
});
