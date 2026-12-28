import { generateKeyPairSync } from "node:crypto";
import {
  mkdtemp,
  rm,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  afterEach,
  describe,
  expect,
  it,
} from "vitest";
import {
  CONTRACT_VERSION,
  DEFAULT_ORGANIZATION_ID,
  type AgentInventory,
  type CommandEnvelope,
} from "@faultline/contracts";
import {
  FileStateBackend,
  type StateBackend,
  type StateReadScope,
  type StateTransactionScope,
} from "./state-backend.js";
import { BrokerStore } from "./store.js";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map(
    (directory) => rm(directory, {
      recursive: true,
      force: true,
    }),
  ));
});

describe("SessionStore", () => {
  it("keeps session audit writes append-only and scoped off unrelated tenant state", async () => {
    const directory = await mkdtemp(join(
      tmpdir(),
      "faultline-session-scope-",
    ));
    temporaryDirectories.push(directory);
    const inner = new FileStateBackend(join(directory, "store.json"));
    const writes: Array<StateTransactionScope | undefined> = [];
    const backend: StateBackend = {
      initialize: (document) => inner.initialize(document),
      read: (scope?: StateReadScope) => inner.read(scope),
      write: (document, scope) => {
        writes.push(scope);
        return inner.write(document, scope);
      },
      heartbeatAgentSession: (input) => inner.heartbeatAgentSession(input),
      listOrganizationIds: () => inner.listOrganizationIds(),
      listArtifactDeletionOrganizationIds: (now) =>
        inner.listArtifactDeletionOrganizationIds(now),
    };
    const store = new BrokerStore(backend);
    await store.initialize();
    const agent = await activeTestAgent(store);
    writes.length = 0;
    const sessionId = `ses_${"z".repeat(24)}`;

    await store.openAgentSession(agent, {
      sessionId,
      transport: "websocket",
      brokerInstanceId: "broker_scope",
    });
    expect(writes.at(-1)).toMatchObject({
      organizationId: agent.organizationId,
      collections: [
        "agents",
        "agentSessions",
        "devices",
        "deviceEndpoints",
        "audits",
      ],
      appendOnlyCollections: ["audits"],
    });
    expect(writes.at(-1)?.locks).not.toContainEqual({
      collection: "audits",
    });

    await store.closeAgentSession(agent, sessionId, "client-close");
    expect(writes.at(-1)).toMatchObject({
      organizationId: agent.organizationId,
      collections: ["agentSessions", "audits"],
      appendOnlyCollections: ["audits"],
      locks: [{ collection: "agentSessions", ids: [sessionId] }],
    });
  });

  it("keeps one authoritative session and persists replacement state", async () => {
    const { store, path } = await temporaryStore();
    const agent = await activeTestAgent(store);
    const firstId = `ses_${"a".repeat(24)}`;
    const secondId = `ses_${"b".repeat(24)}`;

    const first = await store.openAgentSession(agent, {
      sessionId: firstId,
      transport: "websocket",
      brokerInstanceId: "broker_one",
    });
    expect(first.replacedSessionIds).toEqual([]);
    expect((await store.openAgentSession(agent, {
      sessionId: firstId,
      transport: "websocket",
      brokerInstanceId: "broker_one",
    })).session.state).toBe("active");

    const second = await store.openAgentSession(agent, {
      sessionId: secondId,
      transport: "websocket",
      brokerInstanceId: "broker_one",
    });
    expect(second.replacedSessionIds).toEqual([firstId]);
    expect(await store.heartbeatAgentSession(
      agent,
      firstId,
      { activeCommands: [] },
    )).toBeUndefined();
    await store.createCommand(commandFor(
      agent,
      "cmd_replaced-session",
    ));
    expect(await store.leaseNextCommand(
      agent,
      45,
      firstId,
    )).toBeUndefined();
    expect((await store.leaseNextCommand(
      agent,
      45,
      secondId,
    ))?.envelope.commandId).toBe("cmd_replaced-session");
    expect(await store.updateCommand(
      agent,
      "cmd_replaced-session",
      "acknowledged",
      undefined,
      undefined,
      undefined,
      firstId,
    )).toBeUndefined();
    expect(await store.heartbeatAgentSession(
      agent,
      secondId,
      { activeCommands: [] },
    )).toMatchObject({
      session: {
        sessionId: secondId,
        state: "active",
      },
    });

    const restarted = new BrokerStore(path);
    await restarted.initialize();
    expect(await restarted.listAgentSessions(
      DEFAULT_ORGANIZATION_ID,
    )).toEqual(expect.arrayContaining([
      expect.objectContaining({
        sessionId: firstId,
        state: "superseded",
        replacedBySessionId: secondId,
      }),
      expect.objectContaining({
        sessionId: secondId,
        state: "active",
      }),
    ]));
  });

  it("renews only exact commands leased to the authenticated agent", async () => {
    const { store } = await temporaryStore();
    const agent = await activeTestAgent(store);
    const other = await activeTestAgent(store);
    const sessionId = `ses_${"c".repeat(24)}`;
    await store.openAgentSession(agent, {
      sessionId,
      transport: "websocket",
      brokerInstanceId: "broker_one",
    });
    await store.createCommand(commandFor(
      agent,
      "cmd_session-owned",
    ));
    await store.createCommand(commandFor(
      other,
      "cmd_session-foreign",
    ));
    const owned = await store.leaseNextCommand(agent, 1);
    const foreign = await store.leaseNextCommand(other, 1);

    const heartbeat = await store.heartbeatAgentSession(
      agent,
      sessionId,
      {
        activeCommands: [
          owned!.envelope.commandId,
          foreign!.envelope.commandId,
        ],
      },
    );
    expect(heartbeat?.renewedCommandIds).toEqual([
      owned!.envelope.commandId,
    ]);
    const commands = await store.listCommands(
      DEFAULT_ORGANIZATION_ID,
    );
    const renewed = commands.find(
      (command) =>
        command.envelope.commandId === owned!.envelope.commandId,
    );
    const untouched = commands.find(
      (command) =>
        command.envelope.commandId === foreign!.envelope.commandId,
    );
    expect(Date.parse(renewed!.leaseExpiresAt!)).toBeGreaterThan(
      Date.parse(owned!.leaseExpiresAt!),
    );
    expect(untouched!.leaseExpiresAt).toBe(foreign!.leaseExpiresAt);
  });

  it("rejects stale and revoked session heartbeats", async () => {
    const { store } = await temporaryStore();
    const agent = await activeTestAgent(store);
    const staleId = `ses_${"d".repeat(24)}`;
    await store.openAgentSession(agent, {
      sessionId: staleId,
      transport: "websocket",
      brokerInstanceId: "broker_one",
    });
    expect(await store.expireStaleAgentSessions(
      new Date(Date.now() + 60_000),
      45_000,
    )).toBe(1);
    expect(await store.heartbeatAgentSession(
      agent,
      staleId,
      { activeCommands: [] },
    )).toBeUndefined();

    const revokedId = `ses_${"e".repeat(24)}`;
    await store.openAgentSession(agent, {
      sessionId: revokedId,
      transport: "websocket",
      brokerInstanceId: "broker_one",
    });
    await store.setAgentStatus(
      agent.organizationId,
      agent.id,
      "revoked",
      "oidc:test:admin",
    );
    expect(await store.heartbeatAgentSession(
      agent,
      revokedId,
      { activeCommands: [] },
    )).toBeUndefined();
    expect((await store.listAgentSessions(
      agent.organizationId,
    )).find(
      (session) => session.sessionId === revokedId,
    )).toMatchObject({
      state: "revoked",
      closeReason: "revoked",
    });
  });
});

async function temporaryStore(): Promise<{
  store: BrokerStore;
  path: string;
}> {
  const directory = await mkdtemp(join(
    tmpdir(),
    "faultline-session-store-",
  ));
  temporaryDirectories.push(directory);
  const path = join(directory, "store.json");
  const store = new BrokerStore(path);
  await store.initialize();
  return { store, path };
}

async function activeTestAgent(
  store: BrokerStore,
): Promise<AgentInventory> {
  const enrollment = await store.createEnrollmentToken({
    organizationId: DEFAULT_ORGANIZATION_ID,
    agentType: "developer",
    actor: "oidc:test:admin",
  });
  const { publicKey } = generateKeyPairSync("ed25519");
  const enrolled = await store.enrollAgent({
    enrollmentToken: enrollment.token,
    displayName: "Session test station",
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
    DEFAULT_ORGANIZATION_ID,
    enrolled.id,
    "active",
    "oidc:test:admin",
  ))!;
}

function commandFor(
  agent: AgentInventory,
  commandId: `cmd_${string}`,
): CommandEnvelope {
  return {
    schemaVersion: CONTRACT_VERSION,
    commandId,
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
    requestedBy: "oidc:test:admin",
    requestedAt: new Date().toISOString(),
    idempotencyKey: `session-test:${commandId}`,
    correlationId: `cor_${commandId}`,
    traceId: `trace_${commandId}`,
    approvalIds: [],
  };
}
