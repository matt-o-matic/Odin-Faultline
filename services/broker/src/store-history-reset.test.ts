import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CONTRACT_VERSION,
  DEFAULT_ORGANIZATION_ID,
  type ObservedError,
} from "@faultline/contracts";
import { afterEach, describe, expect, it } from "vitest";
import { enrollCapableDeveloper } from "./duplicate-test-fixtures.js";
import { BrokerStore } from "./store.js";
import { tenantHistoryResetToken } from "./store-history-reset.js";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((directory) =>
    rm(directory, { recursive: true, force: true })));
});

describe("tenant history reset", () => {
  it("refuses a reset until semantic clustering and the developer fleet are ready", async () => {
    const store = await temporaryStore();
    await store.recordError(observedError());
    const preview = await store.previewTenantHistoryReset(
      DEFAULT_ORGANIZATION_ID,
    );

    await expect(store.resetTenantHistory(
      DEFAULT_ORGANIZATION_ID,
      "oidc:test:admin",
      tenantHistoryResetToken(preview),
    )).rejects.toThrow(/Enable semantic clustering/);
    expect((await store.listIncidents({
      organizationId: DEFAULT_ORGANIZATION_ID,
      page: 1,
      pageSize: 20,
      sort: "newest",
    })).total).toBe(1);
  });

  it("invalidates a preview token when history changes", async () => {
    const store = await readyStore();
    const preview = await store.previewTenantHistoryReset(
      DEFAULT_ORGANIZATION_ID,
    );
    await store.recordError(observedError({
      service: "new-after-preview",
      message: "New history after dry-run",
    }));

    await expect(store.resetTenantHistory(
      DEFAULT_ORGANIZATION_ID,
      "oidc:test:admin",
      tenantHistoryResetToken(preview),
    )).rejects.toThrow(/changed after preview/);
  });

  it("atomically activates clustering for an acknowledged legacy fleet and verified workspace cleanup", async () => {
    const store = await temporaryStore();
    const capable = await enrollCapableDeveloper(store, "Capable station");
    const legacy = await enrollCapableDeveloper(store, "Legacy station", {
      duplicateCapability: false,
    });
    const recorded = await store.recordError(observedError());
    const job = await store.createJob(
      recorded.incident.id,
      DEFAULT_ORGANIZATION_ID,
    );
    await store.updateJob(job!.id, {
      state: "complete",
      engineId: "codex",
      engineSessionId: "thread_history_reset",
      engineSessionResumable: true,
      engineWorkspace: {
        status: "retained",
        stationId: capable.id,
        retainedAt: "2026-08-01T12:00:00.000Z",
      },
    });
    const preview = await store.previewTenantHistoryReset(
      DEFAULT_ORGANIZATION_ID,
    );
    expect(preview).toMatchObject({
      semanticClusteringEnabled: false,
      developerFleetConverged: false,
      incapableActiveDeveloperIds: [legacy.id],
      retainedWorkspaceJobIds: [job!.id],
      activeJobLeases: 0,
    });

    await expect(store.resetTenantHistory(
      DEFAULT_ORGANIZATION_ID,
      "oidc:test:admin",
      tenantHistoryResetToken(preview),
      {
        activateSemanticClustering: true,
        acknowledgedIncapableDeveloperIds: [legacy.id],
      },
    )).rejects.toThrow(/Confirm the exact retained workspace/);

    await store.resetTenantHistory(
      DEFAULT_ORGANIZATION_ID,
      "oidc:test:admin",
      tenantHistoryResetToken(preview),
      {
        activateSemanticClustering: true,
        acknowledgedIncapableDeveloperIds: [legacy.id],
        confirmedRemovedWorkspaceJobIds: [job!.id],
      },
    );

    expect((await store.getRepositoryDesiredState(DEFAULT_ORGANIZATION_ID))
      .configuration.triage.semanticClustering).toBe(true);
    expect((await store.listAgents(DEFAULT_ORGANIZATION_ID)).map((agent) =>
      ({ id: agent.id, status: agent.status }))).toEqual(expect.arrayContaining([
      { id: capable.id, status: "active" },
      { id: legacy.id, status: "active" },
    ]));
    expect((await store.listJobs({
      organizationId: DEFAULT_ORGANIZATION_ID,
      page: 1,
      pageSize: 20,
      sort: "newest",
    })).total).toBe(0);
    expect((await store.listAudits(DEFAULT_ORGANIZATION_ID)).some((event) =>
      event.action === "investigation.workspace.removed"
      && event.targetId === job!.id)).toBe(true);
  });

  it("removes investigation history, queues artifacts, and preserves tenant configuration", async () => {
    const store = await readyStore();
    const agent = (await store.listAgents(DEFAULT_ORGANIZATION_ID))[0]!;
    const recorded = await store.recordError(observedError());
    const job = await store.createJob(
      recorded.incident.id,
      DEFAULT_ORGANIZATION_ID,
    );
    await store.createArtifact({
      organizationId: DEFAULT_ORGANIZATION_ID,
      actor: "developer:test",
      category: "patch",
      incidentId: recorded.incident.id,
      jobId: job!.id,
      objectKey: "org_local/reset-test.patch",
      contentType: "text/x-diff",
      byteLength: 12,
      sha256: "a".repeat(64),
      expiresAt: "2026-08-02T00:00:00.000Z",
    });
    await store.createCommand({
      schemaVersion: CONTRACT_VERSION,
      commandId: "cmd_history_reset_test",
      organizationId: DEFAULT_ORGANIZATION_ID,
      target: { kind: "agent", agentId: agent.id },
      type: "developer.investigation.retry",
      payload: {
        type: "developer.investigation.retry",
        data: { runId: job!.id },
      },
      requestedBy: "oidc:test:admin",
      requestedAt: "2026-08-01T12:00:00.000Z",
      idempotencyKey: "history-reset-test-command",
      correlationId: "cor_history_reset_test",
      traceId: "trc_history_reset_test",
      approvalIds: [],
    });

    const preview = await store.previewTenantHistoryReset(
      DEFAULT_ORGANIZATION_ID,
    );
    expect(preview).toMatchObject({
      semanticClusteringEnabled: true,
      developerFleetConverged: true,
      incidents: 1,
      jobs: 1,
      triageTasks: 1,
      commands: 1,
      artifacts: 1,
      retainedWorkspaces: 0,
      activeJobLeases: 0,
      activeCommands: 0,
    });

    const result = await store.resetTenantHistory(
      DEFAULT_ORGANIZATION_ID,
      "oidc:test:admin",
      tenantHistoryResetToken(preview),
    );

    expect(result).toMatchObject({
      incidents: 1,
      jobs: 1,
      artifactsQueued: 1,
    });
    expect((await store.listIncidents({
      organizationId: DEFAULT_ORGANIZATION_ID,
      page: 1,
      pageSize: 20,
      sort: "newest",
    })).total).toBe(0);
    expect((await store.listJobs({
      organizationId: DEFAULT_ORGANIZATION_ID,
      page: 1,
      pageSize: 20,
      sort: "newest",
    })).total).toBe(0);
    expect(await store.listCommands(DEFAULT_ORGANIZATION_ID)).toHaveLength(0);
    expect(await store.listArtifactDeletionJobs(
      DEFAULT_ORGANIZATION_ID,
    )).toHaveLength(1);
    expect(await store.listAgents(DEFAULT_ORGANIZATION_ID)).toHaveLength(1);
    expect((await store.getRepositoryDesiredState(DEFAULT_ORGANIZATION_ID))
      .configuration.triage.semanticClustering).toBe(true);
    expect((await store.listAudits(DEFAULT_ORGANIZATION_ID)).some((event) =>
      event.id === result.auditId
      && event.action === "tenant.history.reset")).toBe(true);
  });
});

async function readyStore(): Promise<BrokerStore> {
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

async function temporaryStore(): Promise<BrokerStore> {
  const directory = await mkdtemp(join(tmpdir(), "faultline-history-reset-"));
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
    service: "history-reset",
    environment: "production",
    severity: "error",
    message: "History reset fixture",
    occurredAt: "2026-08-01T12:00:00.000Z",
    repository: { slug: "acme/history-reset" },
    attributes: {},
    ...overrides,
  };
}
