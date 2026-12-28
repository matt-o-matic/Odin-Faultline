import { generateKeyPairSync } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AgentObservedStateSchema,
  AuditEventSchema,
  AuditPageQuerySchema,
  CommandAttemptSchema,
  CommandRecordSchema,
  CONTRACT_VERSION,
  type AgentInventory,
  type CommandOutcomeCode,
} from "@faultline/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  auditPage,
  operationalMetricsSnapshot,
  prometheusMetrics,
} from "./observability.js";
import { BrokerStore } from "./store.js";
import { emptyData } from "./store-data.js";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  vi.useRealTimers();
  await Promise.all(
    temporaryDirectories.splice(0).map((directory) =>
      rm(directory, { recursive: true, force: true })),
  );
});

describe("broker observability", () => {
  it("returns a complete finite empty snapshot and Prometheus document", () => {
    const now = new Date("2026-07-24T12:00:00.000Z");
    const snapshot = operationalMetricsSnapshot(emptyData(), "org_empty", now);
    expect(snapshot).toMatchObject({
      organizationId: "org_empty",
      capturedAt: now.toISOString(),
      connectedAgents: 0,
      queueDepth: 0,
      triageQueueDepth: 0,
      commandQueueDepth: 0,
      commandLatency: {
        samples: 0,
        averageSeconds: 0,
        p95Seconds: 0,
        maximumSeconds: 0,
      },
      retention: {
        sweeps: 0,
        queuedArtifactDeletions: 0,
        detailedRecordsPruned: 0,
        highLevelRecordsDeleted: 0,
        failures: 0,
      },
    });
    const document = prometheusMetrics(snapshot);
    expect(document).toContain("faultline_connected_agents 0");
    expect(document).toContain("faultline_command_latency_seconds_p95 0");
    expect(document).not.toMatch(/NaN|Infinity|undefined/);
  });

  it("isolates tenant counts and emits only bounded outcome labels", () => {
    const data = emptyData();
    data.commands.push(
      command("org_alpha", "alpha", "rejected", "capability"),
      command("org_alpha", "alpha-failed", "failed", "provider"),
      command("org_beta", "beta", "rejected", "authorization"),
    );
    data.commandAttempts.push(CommandAttemptSchema.parse({
      organizationId: "org_alpha",
      commandId: "cmd_alpha-failed",
      attempt: 1,
      state: "leased",
      agentId: "dev_alpha",
      leaseExpiresAt: "2026-07-24T12:01:00.000Z",
      updatedAt: "2026-07-24T11:59:45.000Z",
    }));
    data.audits.push(
      audit("org_alpha", "alpha-retention", "retention.sweep", {
        queuedArtifactDeletions: 2,
        detailedRecordsPruned: 4,
        highLevelRecordsDeleted: 1,
      }),
      audit(
        "org_alpha",
        "alpha-retention-failed",
        "retention.sweep",
        undefined,
        "failed",
      ),
      audit("org_beta", "beta-retention", "retention.sweep", {
        queuedArtifactDeletions: 99,
      }),
    );

    const snapshot = operationalMetricsSnapshot(
      data,
      "org_alpha",
      new Date("2026-07-24T12:00:00.000Z"),
    );
    expect(snapshot).toMatchObject({
      commandRejections: 1,
      commandFailures: 1,
      rejectionReasons: [{ code: "capability", count: 1 }],
      failureReasons: [{ code: "provider", count: 1 }],
      retention: {
        sweeps: 1,
        queuedArtifactDeletions: 2,
        detailedRecordsPruned: 4,
        highLevelRecordsDeleted: 1,
        failures: 1,
      },
    });
    const document = prometheusMetrics(snapshot);
    expect(document).toContain(
      'faultline_command_rejections_by_reason_total{reason="capability"} 1',
    );
    expect(document).not.toContain("org_alpha");
    expect(document).not.toContain("org_beta");
    expect(document).not.toContain("secret provider failure");
  });

  it("projects bounded tenant audit pages with stable filters", () => {
    const data = emptyData();
    data.audits.push(
      audit("org_alpha", "older", "command.create", undefined, "succeeded",
        "2026-07-24T11:00:00.000Z"),
      audit("org_alpha", "newer", "command.rejected", undefined, "rejected",
        "2026-07-24T12:00:00.000Z"),
      audit("org_beta", "foreign", "command.rejected", undefined, "rejected",
        "2026-07-24T13:00:00.000Z"),
    );
    const query = AuditPageQuerySchema.parse({
      page: "1",
      pageSize: "1",
      outcome: "rejected",
      actionPrefix: "command.",
    });
    expect(auditPage(data, "org_alpha", query)).toMatchObject({
      page: 1,
      pageSize: 1,
      total: 1,
      items: [{ id: "aud_newer", organizationId: "org_alpha" }],
    });
  });

  it("filters incident audit history before pagination without including unrelated tenants or targets", async () => {
    const store = await temporaryStore();
    const event = {
      organizationId: "org_alpha", source: "manual" as const, service: "synthetic-history",
      environment: "staging", severity: "error" as const, message: "Synthetic incident history",
      occurredAt: new Date().toISOString(), repository: { slug: "example/history" }, attributes: {},
    };
    const { incident } = await store.recordError(event);
    const job = await store.createJob(incident.id, "org_alpha");
    await store.recordAudit({ organizationId: "org_alpha", actor: "test", action: "history.direct",
      targetType: "incident", targetId: incident.id, outcome: "succeeded" });
    await store.recordAudit({ organizationId: "org_alpha", actor: "test", action: "history.run",
      targetType: "job", targetId: job!.id, outcome: "succeeded" });
    await store.recordAudit({ organizationId: "org_alpha", actor: "test", action: "history.unrelated",
      targetType: "incident", targetId: "inc_unrelated", outcome: "succeeded" });
    await store.recordAudit({ organizationId: "org_beta", actor: "test", action: "history.foreign",
      targetType: "incident", targetId: incident.id, outcome: "succeeded" });
    const query = AuditPageQuerySchema.parse({ incidentId: incident.id, actionPrefix: "history.", pageSize: 1 });
    const page = await store.listAuditPage("org_alpha", query);
    const second = await store.listAuditPage("org_alpha", { ...query, page: 2 });
    expect(page.total).toBe(2);
    expect([...page.items, ...second.items].map((item) => item.action).sort())
      .toEqual(["history.direct", "history.run"]);
  });

  it("uses broker receipt time rather than a skewed agent clock", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-07-24T12:00:00.000Z"));
    const store = await temporaryStore();
    const agent = await activeAgent(store);
    await store.updateObservedState(agent, AgentObservedStateSchema.parse({
      organizationId: agent.organizationId,
      agentId: agent.id,
      observedAt: "2046-07-24T12:00:00.000Z",
      activeCommands: [],
    }));
    expect((await store.listAgents(agent.organizationId))[0]?.lastHeartbeatAt)
      .toBe("2026-07-24T12:00:00.000Z");
    expect(await store.metricsSnapshot(agent.organizationId)).toMatchObject({
      connectedAgents: 1,
      disconnectedAgents: 0,
      maximumHeartbeatAgeSeconds: 0,
      agentStates: {
        connectivity: [{ state: "connected", count: 1 }],
        health: [{ state: "unknown", count: 1 }],
        readiness: [{ state: "not_ready", count: 1 }],
        configuration: [{ state: "drifted", count: 1 }],
      },
    });
  });

  it("correlates command terminal audits with their broker envelope", async () => {
    const store = await temporaryStore();
    const agent = await activeAgent(store);
    await store.createCommand({
      schemaVersion: CONTRACT_VERSION,
      commandId: "cmd_observability-audit",
      organizationId: agent.organizationId,
      target: {
        kind: "pool",
        agentType: "developer",
        requiredCapabilities: ["developer.status"],
      },
      type: "developer.status.refresh",
      payload: { type: "developer.status.refresh", data: {} },
      requestedBy: "oidc:test",
      requestedAt: new Date().toISOString(),
      idempotencyKey: "observability-audit-command",
      correlationId: "cor_observability-audit",
      traceId: "trace_observability-audit",
      approvalIds: [],
    });
    await store.leaseNextCommand(agent);
    await store.updateCommand(agent, "cmd_observability-audit", "acknowledged");
    await store.updateCommand(agent, "cmd_observability-audit", "running");
    await store.updateCommand(
      agent,
      "cmd_observability-audit",
      "succeeded",
      "Status reported.",
    );

    expect((await store.listAudits(agent.organizationId)).find(
      (audit) => audit.action === "command.succeeded",
    )).toMatchObject({
      actor: agent.id,
      targetId: "cmd_observability-audit",
      correlationId: "cor_observability-audit",
      traceId: "trace_observability-audit",
      outcome: "succeeded",
    });
  });

  it("does not expire or count another tenant's command queue", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-07-24T12:00:00.000Z"));
    const store = await temporaryStore();
    const alpha = await activeAgent(store, "org_alpha-observability");
    const beta = await activeAgent(store, "org_beta-observability");
    await store.createCommand({
      schemaVersion: CONTRACT_VERSION,
      commandId: "cmd_beta-expiring",
      organizationId: beta.organizationId,
      target: { kind: "agent", agentId: beta.id },
      type: "developer.status.refresh",
      payload: { type: "developer.status.refresh", data: {} },
      requestedBy: "oidc:beta",
      requestedAt: "2026-07-24T12:00:00.000Z",
      expiresAt: "2026-07-24T12:00:01.000Z",
      idempotencyKey: "beta-expiring-command",
      correlationId: "cor_beta-expiring",
      traceId: "trace_beta-expiring",
      approvalIds: [],
    });
    vi.advanceTimersByTime(2_000);

    await store.leaseNextCommand(alpha);
    expect((await store.listCommands(beta.organizationId))[0]?.state)
      .toBe("queued");
    expect(await store.metricsSnapshot(alpha.organizationId)).toMatchObject({
      commandQueueDepth: 0,
      commandExpirations: 0,
    });

    await store.leaseNextCommand(beta);
    expect((await store.listCommands(beta.organizationId))[0]?.state)
      .toBe("expired");
    expect(await store.metricsSnapshot(beta.organizationId)).toMatchObject({
      commandQueueDepth: 0,
      commandExpirations: 1,
      failureReasons: [{ code: "expired", count: 1 }],
    });
  });
});

function command(
  organizationId: string,
  suffix: string,
  state: "failed" | "rejected",
  outcomeCode: CommandOutcomeCode,
) {
  return CommandRecordSchema.parse({
    organizationId,
    envelope: {
      schemaVersion: CONTRACT_VERSION,
      commandId: `cmd_${suffix}`,
      organizationId,
      target: { kind: "agent", agentId: `dev_${suffix}` },
      type: "developer.configuration.apply",
      payload: {
        type: "developer.configuration.apply",
        data: { revisionId: `rev_${suffix}` },
      },
      requestedBy: "oidc:test",
      requestedAt: "2026-07-24T11:59:00.000Z",
      idempotencyKey: `idempotency-${suffix}`,
      correlationId: `cor_${suffix}`,
      traceId: `trace_${suffix}`,
      approvalIds: [],
    },
    state,
    attempts: 1,
    updatedAt: "2026-07-24T12:00:00.000Z",
    outcomeCode,
    message: "secret provider failure",
  });
}

function audit(
  organizationId: string,
  suffix: string,
  action: string,
  counts?: {
    queuedArtifactDeletions?: number;
    detailedRecordsPruned?: number;
    highLevelRecordsDeleted?: number;
  },
  outcome: "succeeded" | "failed" | "rejected" = "succeeded",
  at = "2026-07-24T12:00:00.000Z",
) {
  return AuditEventSchema.parse({
    id: `aud_${suffix}`,
    organizationId,
    actor: "system:test",
    action,
    targetType: "organization",
    targetId: organizationId,
    outcome,
    at,
    counts,
  });
}

async function temporaryStore(): Promise<BrokerStore> {
  const directory = await mkdtemp(join(tmpdir(), "faultline-observability-"));
  temporaryDirectories.push(directory);
  const store = new BrokerStore(join(directory, "store.json"));
  await store.initialize();
  return store;
}

async function activeAgent(
  store: BrokerStore,
  organizationId = "org_receipt",
): Promise<AgentInventory> {
  const enrollment = await store.createEnrollmentToken({
    organizationId,
    agentType: "developer",
    actor: "oidc:test",
  });
  const { publicKey } = generateKeyPairSync("ed25519");
  const enrolled = await store.enrollAgent({
    enrollmentToken: enrollment.token,
    displayName: "Receipt time station",
    publicKeyJwk: publicKey.export({ format: "jwk" }) as Record<string, unknown>,
    platform: { os: "linux", architecture: "x64", version: "test" },
    capabilities: [{ id: "developer.status", version: 1 }],
    supportedContractVersions: [CONTRACT_VERSION],
  });
  return (await store.setAgentStatus(
    enrolled.organizationId,
    enrolled.id,
    "active",
    "oidc:test",
  ))!;
}
