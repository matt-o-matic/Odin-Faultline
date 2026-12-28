import { generateKeyPairSync } from "node:crypto";
import {
  CONTRACT_VERSION,
  type AgentInventory,
  type CommandEnvelope,
} from "@faultline/contracts";
import {
  afterAll,
  beforeAll,
  describe,
  expect,
  it,
} from "vitest";
import { BrokerStore } from "./store.js";
import { PostgresStateBackend } from "./state-backend.js";
import {
  observedError,
  POSTGRES_TEST_DISPLAY_SECRET,
} from "./state-backend-test-fixtures.js";
import {
  TenantQuotaExceededError,
  type TenantQuotaResource,
  type TenantResourceLimits,
} from "./tenant-limits.js";

const databaseUrl = process.env.FAULTLINE_TEST_DATABASE_URL;
const integration = describe.runIf(Boolean(databaseUrl));
const runId = `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
const limits: TenantResourceLimits = {
  pendingCommands: 1,
  openInvestigations: 1,
  artifacts: 1,
  pendingTriage: 2,
};
let firstBackend: PostgresStateBackend;
let secondBackend: PostgresStateBackend;
let first: BrokerStore;
let second: BrokerStore;

integration("atomic tenant resource limits", () => {
  beforeAll(async () => {
    firstBackend = new PostgresStateBackend(databaseUrl!);
    secondBackend = new PostgresStateBackend(databaseUrl!);
    first = limitedStore(firstBackend);
    second = limitedStore(secondBackend);
    await first.initialize();
    await second.initialize();
  });

  afterAll(async () => {
    await firstBackend?.close();
    await secondBackend?.close();
  });

  it("admits one competing command and preserves idempotent replay", async () => {
    const organizationId = organization("command");
    const agent = await activeTestAgent(first, organizationId);
    const left = command(agent, "left");
    const right = command(agent, "right");
    const results = await Promise.allSettled([
      first.createCommand(left),
      second.createCommand(right),
    ]);
    expectQuotaRace(results, "pendingCommands", 1);

    const accepted = results.find(
      (result) => result.status === "fulfilled",
    );
    expect(accepted?.status).toBe("fulfilled");
    if (accepted?.status !== "fulfilled") return;
    const replay = await second.createCommand({
      ...accepted.value.envelope,
      commandId: `cmd_replay_${runId}`,
    });
    expect(replay.envelope.commandId).toBe(
      accepted.value.envelope.commandId,
    );
    expect((await first.quotaSnapshot(organizationId)).pendingCommands)
      .toBe(1);
  });

  it("admits one competing artifact metadata write", async () => {
    const organizationId = organization("artifact");
    const results = await Promise.allSettled([
      first.createArtifact(artifact(organizationId, "left")),
      second.createArtifact(artifact(organizationId, "right")),
    ]);
    expectQuotaRace(results, "artifacts", 1);
    expect((await first.quotaSnapshot(organizationId)).artifacts).toBe(1);
  });

  it("admits only the configured number of competing triage tasks", async () => {
    const organizationId = organization("triage");
    const results = await Promise.allSettled([
      first.recordError(observedError(organizationId, "quota-triage-a")),
      second.recordError(observedError(organizationId, "quota-triage-b")),
      first.recordError(observedError(organizationId, "quota-triage-c")),
    ]);
    expectQuotaRace(results, "pendingTriage", 2);
    const snapshot = await first.quotaSnapshot(organizationId);
    expect(snapshot.pendingTriage).toBe(2);
    expect((await first.listIncidents({
      organizationId,
      page: 1,
      pageSize: 10,
      sort: "newest",
    })).total).toBe(2);
  });

  it("admits one competing investigation promotion", async () => {
    const organizationId = organization("investigation");
    const firstIncident = await first.recordError(
      observedError(organizationId, "quota-job-a"),
    );
    const secondIncident = await second.recordError(
      observedError(organizationId, "quota-job-b"),
    );
    const results = await Promise.allSettled([
      first.createJob(firstIncident.incident.id, organizationId),
      second.createJob(secondIncident.incident.id, organizationId),
    ]);
    expectQuotaRace(results, "openInvestigations", 1);
    expect((await first.quotaSnapshot(organizationId)).openInvestigations)
      .toBe(1);
  });
});

function limitedStore(backend: PostgresStateBackend): BrokerStore {
  return new BrokerStore(backend, {
    pairingDisplaySecret: POSTGRES_TEST_DISPLAY_SECRET,
    tenantLimits: limits,
  });
}

function expectQuotaRace<T>(
  results: PromiseSettledResult<T>[],
  resource: TenantQuotaResource,
  acceptedCount: number,
): void {
  expect(results.filter((result) => result.status === "fulfilled"))
    .toHaveLength(acceptedCount);
  const rejected = results.filter(
    (result): result is PromiseRejectedResult =>
      result.status === "rejected",
  );
  expect(rejected).toHaveLength(results.length - acceptedCount);
  for (const result of rejected) {
    expect(result.reason).toBeInstanceOf(TenantQuotaExceededError);
    expect(result.reason).toMatchObject({
      code: "FAULTLINE_TENANT_QUOTA",
      limit: limits[resource],
      resource,
      statusCode: 429,
    });
  }
}

function organization(label: string): string {
  return `org_quota_${label}_${runId}`;
}

async function activeTestAgent(
  store: BrokerStore,
  organizationId: string,
): Promise<AgentInventory> {
  const enrollment = await store.createEnrollmentToken({
    organizationId,
    agentType: "developer",
    actor: "oidc:quota-admin",
  });
  const { publicKey } = generateKeyPairSync("ed25519");
  const enrolled = await store.enrollAgent({
    enrollmentToken: enrollment.token,
    displayName: "Quota test station",
    publicKeyJwk: publicKey.export({
      format: "jwk",
    }) as Record<string, unknown>,
    platform: {
      os: "linux",
      architecture: "x64",
      version: "test",
    },
    capabilities: [{
      id: "developer.status",
      version: 1,
    }],
    supportedContractVersions: [CONTRACT_VERSION],
  });
  return (await store.setAgentStatus(
    organizationId,
    enrolled.id,
    "active",
    "oidc:quota-admin",
  ))!;
}

function command(
  agent: AgentInventory,
  label: string,
): CommandEnvelope {
  return {
    schemaVersion: CONTRACT_VERSION,
    commandId: `cmd_quota_${label}_${runId}`,
    organizationId: agent.organizationId,
    target: {
      kind: "agent",
      agentId: agent.id,
    },
    type: "developer.status.refresh",
    payload: {
      type: "developer.status.refresh",
      data: {},
    },
    requestedBy: "oidc:quota-admin",
    requestedAt: new Date().toISOString(),
    idempotencyKey: `quota:${label}:${runId}`,
    correlationId: `cor_quota_${label}_${runId}`,
    traceId: `trace_quota_${label}_${runId}`,
    approvalIds: [],
  };
}

function artifact(
  organizationId: string,
  label: string,
) {
  return {
    organizationId,
    actor: "oidc:quota-admin",
    category: "patch" as const,
    operationKey: `quota:${label}:${runId}`,
    objectKey: `${organizationId}/${label}`,
    contentType: "text/plain",
    byteLength: 1,
    sha256: label === "left" ? "a".repeat(64) : "b".repeat(64),
    expiresAt: "2027-07-24T00:00:00.000Z",
  };
}
