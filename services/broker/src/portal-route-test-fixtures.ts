import { createHash, generateKeyPairSync, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CONTRACT_VERSION,
  DEFAULT_ORGANIZATION_ID,
  portalRolesAllow,
  type AgentInventory,
  type ObservedError,
  type PortalPermission,
} from "@faultline/contracts";
import Fastify, { type FastifyReply, type FastifyRequest } from "fastify";
import { vi } from "vitest";
import type { ArtifactStorage } from "./artifact-storage.js";
import type { BrokerRouteContext } from "./routes/route-context.js";
import { BrokerStore } from "./store.js";

export const OTHER_ORGANIZATION_ID = "org_other_tenant";

/** In-memory object storage with the production interface. */
export function memoryArtifactStorage(): ArtifactStorage & { objects: Map<string, Uint8Array> } {
  const objects = new Map<string, Uint8Array>();
  return {
    objects,
    async put(organizationId, content) {
      const objectKey = `${organizationId}/${randomUUID()}`;
      objects.set(objectKey, new Uint8Array(content));
      return {
        objectKey,
        byteLength: content.byteLength,
        sha256: createHash("sha256").update(content).digest("hex"),
      };
    },
    async get(objectKey) {
      const value = objects.get(objectKey);
      if (!value) throw new Error("Object not found");
      return value;
    },
    async delete(objectKey) {
      objects.delete(objectKey);
    },
  };
}

/**
 * A route harness whose permission and mutation preHandlers follow the
 * broker's: role permissions, Idempotency-Key reservation and replay through
 * the store's receipt ledger, and tenant scope from the session. Tests select
 * the session with x-test-role, x-test-organization and x-test-user headers.
 */
export async function portalRouteHarness(
  register: (context: BrokerRouteContext) => void,
  options: { configureRepository?: boolean } = {},
) {
  const directory = await mkdtemp(join(tmpdir(), "faultline-portal-routes-"));
  const tenantLimits = {
    pendingCommands: 100,
    openInvestigations: 100,
    artifacts: 100,
    pendingTriage: 100,
  };
  const store = new BrokerStore(join(directory, "store.json"), { tenantLimits });
  await store.initialize();
  if (options.configureRepository !== false) {
    const provider = await store.saveProviderRegistration({ adapterId: "github", label: "GitHub", baseUrl: "https://github.com", enabled: true }, "operator", DEFAULT_ORGANIZATION_ID);
    const registrationId = provider.configuration.providerRegistrations[0]!.id;
    await store.saveRepositoryPolicy({ slug: "acme/payments", defaultBranch: "main", testCommands: [],
      scm: { adapterId: "github", registrationId }, tracker: { adapterId: "github", registrationId },
      associations: { services: ["payments"], processes: [], logPaths: [] },
    }, "operator", DEFAULT_ORGANIZATION_ID);
  }
  const artifactStorage = memoryArtifactStorage();
  const app = Fastify({ logger: false });
  const session = (request: FastifyRequest) => ({
    role: String(request.headers["x-test-role"] ?? "operator"),
    organizationId: String(request.headers["x-test-organization"] ?? DEFAULT_ORGANIZATION_ID),
    userId: String(request.headers["x-test-user"] ?? "oidc:test:operator"),
  });
  const portalOrganization = (request: FastifyRequest) => session(request).organizationId;
  const portalAuthor = (request: FastifyRequest) => session(request).userId;
  const mutationContexts = new WeakMap<FastifyRequest, { organizationId: string; key: string }>();
  const requirePortalPermission = (...allowed: PortalPermission[]) =>
    async (request: FastifyRequest, reply: FastifyReply) => {
      if (!portalRolesAllow([session(request).role], allowed)) {
        return reply.code(403).send({ error: "Your tenant permissions do not allow this action" });
      }
    };
  const requirePortalMutation = (...allowed: PortalPermission[]) => {
    const authorize = requirePortalPermission(...allowed);
    return async (request: FastifyRequest, reply: FastifyReply) => {
      await authorize(request, reply);
      if (reply.sent) return;
      const key = request.headers["idempotency-key"];
      if (typeof key !== "string" || key.length < 8) {
        return reply.code(400).send({ error: "Idempotency-Key header is required for mutations" });
      }
      const organizationId = portalOrganization(request);
      const reservation = await store.reserveMutation({
        organizationId,
        key,
        operation: `${request.method}:${request.routeOptions.url}`,
        requestHash: createHash("sha256").update(JSON.stringify(request.body ?? null)).digest("base64url"),
        actor: portalAuthor(request),
      });
      if (reservation.state === "conflict") return reply.code(409).send({ error: "Idempotency key was already used for a different mutation" });
      if (reservation.state === "in-progress") return reply.code(409).send({ error: "In progress" });
      if (reservation.state === "complete") {
        if (reservation.contentType) reply.type(reservation.contentType);
        return reply.code(reservation.statusCode).send(reservation.payload || undefined);
      }
      mutationContexts.set(request, { organizationId, key });
    };
  };
  app.addHook("onSend", async (request, reply, payload) => {
    const context = mutationContexts.get(request);
    if (!context || reply.statusCode >= 500) return payload;
    await store.completeMutation(context.organizationId, context.key, {
      statusCode: reply.statusCode,
      contentType: reply.getHeader("content-type")?.toString(),
      payload: typeof payload === "string" ? payload : JSON.stringify(payload ?? ""),
    });
    return payload;
  });
  const broadcast = vi.fn();
  register({
    app,
    store,
    artifactStorage,
    tenantLimits,
    compatibilityMode: false,
    compatibilityMonitorAgentId: "mon_test",
    broadcast,
    authenticatedDeveloper: async () => undefined,
    requirePortalPermission,
    requirePortalMutation,
    requireCompatibilityInternal: async () => undefined,
    portalAuthor,
    portalOrganization,
    safeError: (error: unknown, fallback: string) =>
      error instanceof Error ? error.message : fallback,
    aggregateHealth: async () => ({}),
    internalFetch: async () => new Response(null, { status: 503 }),
    repositoryCatalogForPortal: async () => ({}),
  } as unknown as BrokerRouteContext);
  await app.ready();
  return {
    app,
    store,
    artifactStorage,
    broadcast,
    close: async () => {
      await app.close();
      await rm(directory, { recursive: true, force: true });
    },
  };
}

export function portalHeaders(
  role: "viewer" | "operator" | "approver" | "tenant-admin" = "operator",
  extra: Record<string, string> = {},
): Record<string, string> {
  return { "x-test-role": role, ...extra };
}

export function observedError(overrides: Partial<ObservedError> = {}): ObservedError {
  return {
    organizationId: DEFAULT_ORGANIZATION_ID,
    source: "flat-file",
    service: "payments",
    environment: "production",
    severity: "error",
    message: "Settlement timed out",
    occurredAt: "2026-07-24T18:00:00.000Z",
    repository: { slug: "acme/payments" },
    attributes: {},
    ...overrides,
  };
}

export async function activeDeveloperStation(store: BrokerStore): Promise<AgentInventory> {
  const enrollment = await store.createEnrollmentToken({
    organizationId: DEFAULT_ORGANIZATION_ID,
    agentType: "developer",
    actor: "oidc:test:admin",
  });
  const { publicKey } = generateKeyPairSync("ed25519");
  const agent = await store.enrollAgent({
    enrollmentToken: enrollment.token,
    displayName: "Insight station",
    publicKeyJwk: publicKey.export({ format: "jwk" }) as Record<string, unknown>,
    platform: { os: "linux", architecture: "x64", version: "test" },
    capabilities: [
      { id: "developer.status", version: 1 },
      { id: "developer.investigation.revalidate", version: 1 },
      { id: "engine.codex", version: 1 },
    ],
    supportedContractVersions: [CONTRACT_VERSION],
  });
  return (await store.setAgentStatus(
    DEFAULT_ORGANIZATION_ID,
    agent.id,
    "active",
    "oidc:test:admin",
  ))!;
}

/** A minimal valid PNG header followed by filler bytes. */
export function pngBytes(size = 64): Buffer {
  const bytes = Buffer.alloc(size, 7);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(bytes);
  return bytes;
}
