import {
  generateKeyPairSync,
  sign,
  type KeyObject,
} from "node:crypto";
import {
  mkdtemp,
  rm,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import websocket from "@fastify/websocket";
import {
  AGENT_TRANSPORT_VERSION,
  CONTRACT_VERSION,
  DEFAULT_ORGANIZATION_ID,
  deviceEnrollmentProofPayload,
} from "@faultline/contracts";
import Fastify, {
  type FastifyReply,
  type FastifyRequest,
} from "fastify";
import {
  afterEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { authenticateAgentRequest } from "../agent-request-auth.js";
import { AgentTokenService } from "../agent-token-service.js";
import { BrokerStore } from "../store.js";
import { registerAgentRoutes } from "./agent-routes.js";
import { firstHeader } from "./route-utils.js";
import type { BrokerRouteContext } from "./route-context.js";
import { registerWorkRoutes } from "./work-routes.js";

const applications: Array<ReturnType<typeof Fastify>> = [];
const directories: string[] = [];
const displaySecret = "test-only-pairing-display-secret-with-32-characters";

afterEach(async () => {
  await Promise.all(applications.splice(0).map((app) => app.close()));
  await Promise.all(directories.splice(0).map((directory) =>
    rm(directory, { recursive: true, force: true })));
});

describe("setup-scoped authorization boundary", () => {
  it("rejects every operational capability before finalization", async () => {
    const harness = await setupHarness();
    const authenticateAgent = vi.spyOn(
      harness.store,
      "authenticateAgent",
    );
    const headers = {
      authorization: `Bearer ${harness.setupToken}`,
      "x-faultline-contract-version": String(CONTRACT_VERSION),
      "x-faultline-agent-transport-version": String(
        AGENT_TRANSPORT_VERSION,
      ),
    };
    const attempts = [
      {
        capability: "desired-state access",
        method: "GET",
        url: "/api/agent/desired-state/repositories",
      },
      {
        capability: "job claim",
        method: "POST",
        url: "/api/agent/jobs/job_setup-scope/claim",
      },
      {
        capability: "telemetry ingestion",
        method: "POST",
        url: "/api/agent/events/errors",
        payload: {},
      },
      {
        capability: "investigation execution",
        method: "POST",
        url: "/api/agent/triage/tri_setup-scope/claim",
      },
      {
        capability: "provider publication approval",
        method: "POST",
        url: "/api/agent/jobs/job_setup/approvals/apr_setup/consume",
      },
    ] as const;

    for (const attempt of attempts) {
      const response = await harness.app.inject({
        method: attempt.method,
        url: attempt.url,
        headers,
        payload: "payload" in attempt ? attempt.payload : undefined,
      });
      expect(
        response.statusCode,
        `${attempt.capability} must reject setup scope`,
      ).toBe(401);
    }
    expect(authenticateAgent).not.toHaveBeenCalled();

    const mint = await harness.app.inject({
      method: "POST",
      url: "/api/agent-tokens",
      headers,
      payload: {
        agentId: "dev_unfinalized",
        transportVersion: AGENT_TRANSPORT_VERSION,
        timestamp: new Date().toISOString(),
        nonce: "setup-token-mint-attempt",
        signature: harness.setupToken,
        algorithm: "ES256",
      },
    });
    expect(mint.statusCode).toBe(401);
    expect(await harness.store.listAgents(DEFAULT_ORGANIZATION_ID))
      .toEqual([]);
  });
});

async function setupHarness() {
  const directory = await mkdtemp(join(tmpdir(), "faultline-setup-scope-"));
  directories.push(directory);
  const store = new BrokerStore(join(directory, "store.json"), {
    pairingDisplaySecret: displaySecret,
  });
  await store.initialize();
  const setupToken = await reserveSetupIdentity(store);
  const agentTokens = await AgentTokenService.create(
    join(directory, "agent-token-keys.json"),
  );
  const app = Fastify({ logger: false });
  applications.push(app);
  await app.register(websocket);

  const authenticatedAgent = (request: FastifyRequest) =>
    authenticateAgentRequest({
      authorization: firstHeader(request.headers.authorization),
      contractVersion: firstHeader(
        request.headers["x-faultline-contract-version"],
      ),
      transportVersion: firstHeader(
        request.headers["x-faultline-agent-transport-version"],
      ),
      store,
      agentTokens,
    });
  const authenticatedDeveloper = async (
    request: FastifyRequest,
    reply: FastifyReply,
  ) => {
    const agent = await authenticatedAgent(request);
    if (!agent) {
      await reply.code(401).send({
        error: "A valid agent access token is required",
      });
      return undefined;
    }
    if (agent.type !== "developer") {
      await reply.code(403).send({
        error: "Only developer stations may access investigation work",
      });
      return undefined;
    }
    return agent;
  };
  const context = {
    app,
    store,
    agentTokens,
    artifactStorage: {},
    websocketAgents: new WeakMap(),
    activeAgentSockets: new Map(),
    admission: {
      completeRequest: () => undefined,
      acquireConnection: () => undefined,
    },
    brokerInstanceId: "broker_setup_test",
    tenantLimits: {
      pendingCommands: 100,
      openInvestigations: 100,
      artifacts: 100,
      pendingTriage: 100,
    },
    commandLeaseSeconds: 30,
    compatibilityMode: false,
    compatibilityMonitorAgentId: "mon_local",
    broadcast: () => undefined,
    authenticatedAgent,
    authenticateWebSocketAgent: async (
      request: FastifyRequest,
      reply: FastifyReply,
    ) => {
      if (!await authenticatedAgent(request)) {
        await reply.code(401).send({
          error: "A valid agent access token is required",
        });
      }
    },
    authenticatedDeveloper,
    requirePortalPermission: () => async (
      _request: FastifyRequest,
      reply: FastifyReply,
    ) => reply.code(401).send({ error: "Authentication required" }),
    requirePortalMutation: () => async (
      _request: FastifyRequest,
      reply: FastifyReply,
    ) => reply.code(401).send({ error: "Authentication required" }),
    requireCompatibilityInternal: async (
      _request: FastifyRequest,
      reply: FastifyReply,
    ) => reply.code(404).send({ error: "Compatibility endpoint disabled" }),
    portalAuthor: () => "oidc:test",
    portalOrganization: () => DEFAULT_ORGANIZATION_ID,
    requestCorrelation: () => "cor_setup_test",
    safeError: (error: unknown, fallback: string) =>
      error instanceof Error ? error.message : fallback,
    monitorTargets: async () => [],
    revisionSummary: () => ({}),
    synchronizeDesiredState: async () => undefined,
    aggregateHealth: async () => ({}),
    internalFetch: async () => new Response(null, { status: 503 }),
    repositoryCatalogForPortal: async () => ({}),
  } as unknown as BrokerRouteContext;
  registerAgentRoutes(context);
  registerWorkRoutes(context);
  await app.ready();
  return { app, store, setupToken };
}

async function reserveSetupIdentity(store: BrokerStore): Promise<string> {
  const binding = p256Key();
  const pairing = await store.createPairingKey(
    DEFAULT_ORGANIZATION_ID,
    { roles: ["developer"] },
    "oidc:tenant-admin",
  );
  const reserved = await store.beginEnrollment({
    pairingKey: pairing.secret,
    requestedRoles: ["developer"],
    bindingKey: binding.publicKey,
    platform: {
      os: "linux",
      architecture: "x64",
      version: "test",
    },
    hostname: "setup-test-host",
    friendlyName: "setup-test-host",
    machineCommitment: "a".repeat(64),
    assuranceLevel: "hardware_bound",
    assuranceEvidence: {
      provider: "linux_tpm",
      hardwareBacked: true,
    },
    reducedAssuranceAcknowledged: false,
    installerVersion: "0.1.0",
    idempotencyKey: "setup-scope-test-install",
  });
  const setup = await store.proveEnrollment(
    reserved.enrollmentTransactionId,
    {
      nonce: reserved.proofNonce,
      signature: signature(
        binding.privateKey,
        deviceEnrollmentProofPayload(
          reserved.enrollmentTransactionId,
          reserved.proofNonce,
        ),
      ),
    },
  );
  return setup.setupToken;
}

function p256Key() {
  const pair = generateKeyPairSync("ec", { namedCurve: "P-256" });
  return {
    privateKey: pair.privateKey,
    publicKey: {
      algorithm: "ES256" as const,
      publicJwk: pair.publicKey.export({ format: "jwk" }) as JsonWebKey
        & Record<string, unknown>
        & {
          kty: "EC";
          crv: "P-256";
          x: string;
          y: string;
        },
    },
  };
}

function signature(privateKey: KeyObject, payload: string): string {
  return sign(
    "sha256",
    Buffer.from(payload, "utf8"),
    privateKey,
  ).toString("base64url");
}
