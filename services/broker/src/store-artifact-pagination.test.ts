import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { BrokerStore } from "./store.js";
import { FileStateBackend } from "./state-backend.js";
import type { BrokerData } from "./store-data.js";

const directories: string[] = [];

afterEach(async () => {
  await Promise.all(directories.splice(0).map((directory) =>
    rm(directory, { recursive: true, force: true })));
});

describe("bounded artifact pagination", () => {
  it("uses category-filtered keyset continuation across retention deletion and insertion", async () => {
    const directory = await mkdtemp(join(tmpdir(), "faultline-artifact-page-"));
    directories.push(directory);
    const path = join(directory, "store.json");
    const backend = new FileStateBackend(path);
    const initial = emptyArtifactDocument();
    initial.artifacts = [
      ...Array.from({ length: 105 }, (_, index) => artifact(
        `art_page_${String(index).padStart(3, "0")}`,
        "t3-transcript",
        index,
      )),
      artifact("art_event_000", "t3-orchestration-events", 1_000),
      artifact("art_beta_000", "t3-transcript", 2_000, "org_beta"),
    ];
    await backend.initialize(initial);
    const store = new BrokerStore(backend);
    await store.initialize();

    const first = await store.listArtifactPage({
      organizationId: "org_alpha",
      categories: ["t3-transcript"],
      limit: 20,
    });
    expect(first.items).toHaveLength(20);
    expect(first.nextCursor).toBeDefined();
    expect(first.nextCursor).not.toMatch(/^\d+$/);
    expect(first.items.every((item) => item.category === "t3-transcript")).toBe(true);

    const changed = await backend.read() as BrokerData;
    changed.artifacts = changed.artifacts
      .filter((item) => item.id !== "art_page_030")
      .concat([
        artifact("art_inserted_before_cursor", "t3-transcript", 10.5),
        artifact("art_inserted_after_cursor", "t3-transcript", 200),
      ]);
    await backend.write(changed);

    const returned = [...first.items];
    let cursor = first.nextCursor;
    while (cursor) {
      const page = await store.listArtifactPage({
        organizationId: "org_alpha",
        categories: ["t3-transcript"],
        cursor,
        limit: 20,
      });
      expect(page.items.length).toBeLessThanOrEqual(20);
      returned.push(...page.items);
      cursor = page.nextCursor;
    }

    const ids = returned.map((item) => item.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids).toHaveLength(105);
    expect(ids).not.toContain("art_page_030");
    expect(ids).not.toContain("art_inserted_before_cursor");
    expect(ids).toContain("art_inserted_after_cursor");
    expect(ids).not.toContain("art_event_000");
    expect(ids).not.toContain("art_beta_000");
  });

  it("rejects oversized pages and invalid continuation cursors", async () => {
    const directory = await mkdtemp(join(tmpdir(), "faultline-artifact-page-invalid-"));
    directories.push(directory);
    const backend = new FileStateBackend(join(directory, "store.json"));
    await backend.initialize(emptyArtifactDocument());
    const store = new BrokerStore(backend);
    await store.initialize();

    await expect(store.listArtifactPage({
      organizationId: "org_alpha",
      categories: ["t3-transcript"],
      limit: 101,
    })).rejects.toThrow(/limit/i);
    await expect(store.listArtifactPage({
      organizationId: "org_alpha",
      categories: ["t3-transcript"],
      cursor: "not-a-cursor",
      limit: 10,
    })).rejects.toThrow(/cursor/i);
  });
});

function emptyArtifactDocument(): BrokerData {
  return {
    odinSources: [], odinReceipts: [],
    schemaVersion: 13,
    incidents: [],
    jobs: [],
    triageTasks: [],
    agents: [],
    observedStates: [],
    agentSessions: [],
    enrollmentTokens: [],
    accessTokens: [],
    usedAgentNonces: [],
    commands: [],
    commandAttempts: [],
    approvals: [],
    artifacts: [],
    artifactDeletionJobs: [],
    audits: [],
    repositoryDesiredStates: [],
    eventReceipts: [],
    mobileDevices: [],
    mutationReceipts: [],
    devices: [],
    deviceEndpoints: [],
    pairingKeys: [],
    enrollmentTransactions: [],
    decommissionRequests: [],
    deviceReleaseStates: [],
    tenantMemberships: [],
    oidcAuthorizationTransactions: [],
    portalSessions: [],
    t3SessionRecords: [],
    t3SyncDemands: [],
    emailAccountStates: [],
    emailCredentials: [],
    emailDeliveryReceipts: [],
    emailAttachments: [],
    emailConversations: [],
    emailIntakes: [],
    emailReprocessJobs: [],
    azureDevOpsCredentials: [],
    azureDevOpsSourceStates: [],
    azureDevOpsIntakes: [],
    azureDevOpsWorkItemLinks: [],
  };
}

function artifact(
  id: string,
  category: "t3-transcript" | "t3-orchestration-events",
  offset: number,
  organizationId = "org_alpha",
) {
  const createdAt = new Date(Date.UTC(2026, 0, 1, 0, 0, Math.floor(offset), Math.round((offset % 1) * 1_000)))
    .toISOString();
  return {
    id,
    organizationId,
    category,
    objectKey: `${organizationId}/${id}`,
    contentType: "application/x-ndjson",
    byteLength: 1,
    sha256: "a".repeat(64),
    createdAt,
    expiresAt: "2027-01-01T00:00:00.000Z",
  };
}
