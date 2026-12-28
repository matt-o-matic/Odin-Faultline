import { randomBytes } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Fastify from "fastify";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  attachCapabilityClaimsForTest,
  InternalAuth,
  type InternalCapabilityClaims,
} from "../internal-auth.js";
import type { BrokerStore } from "../store.js";
import { registerRoutingAnalysisRoutes } from "./routing-analysis-routes.js";

const applications: Array<ReturnType<typeof Fastify>> = [];
const capabilityDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(applications.splice(0).map((app) => app.close()));
  await Promise.all(capabilityDirectories.splice(0).map((directory) =>
    rm(directory, { recursive: true, force: true })));
});

describe("internal routing-analysis raw access", () => {
  it("enforces the real capability-file bearer boundary with a non-PostgreSQL store", async () => {
    const claims = capabilityClaims();
    const capability = await createCapability(claims);
    const listArtifactPage = vi.fn(async () => ({ items: [] }));
    const recordAudit = vi.fn(async (audit: Record<string, unknown>) => audit);
    const app = Fastify({ logger: false });
    applications.push(app);
    registerRoutingAnalysisRoutes({
      app,
      store: { listArtifactPage, recordAudit } as unknown as BrokerStore,
      artifactStorage: { get: vi.fn() } as never,
      requireRoutingAnalysis: capability.auth.requireCapability,
    });

    const missing = await app.inject({
      method: "POST",
      url: "/api/internal/routing-analysis/raw",
      payload: { purpose: "Verify the capability boundary" },
    });
    expect(missing.statusCode).toBe(401);
    const invalid = await app.inject({
      method: "POST",
      url: "/api/internal/routing-analysis/raw",
      headers: { authorization: "Bearer invalid-capability" },
      payload: { purpose: "Verify the capability boundary" },
    });
    expect(invalid.statusCode).toBe(401);

    const expired = await createCapability({
      ...claims,
      expiresAt: new Date(Date.now() - 1).toISOString(),
    });
    const expiredApp = Fastify({ logger: false });
    applications.push(expiredApp);
    registerRoutingAnalysisRoutes({
      app: expiredApp,
      store: { listArtifactPage: vi.fn(), recordAudit: vi.fn() } as unknown as BrokerStore,
      artifactStorage: { get: vi.fn() } as never,
      requireRoutingAnalysis: expired.auth.requireCapability,
    });
    const expiredResponse = await expiredApp.inject({
      method: "POST",
      url: "/api/internal/routing-analysis/raw",
      headers: { authorization: expired.authorization },
      payload: { purpose: "Verify the capability boundary" },
    });
    expect(expiredResponse.statusCode).toBe(403);

    const valid = await app.inject({
      method: "POST",
      url: "/api/internal/routing-analysis/raw",
      headers: { authorization: capability.authorization },
      payload: { purpose: "Verify the capability boundary", limit: 1 },
    });
    expect(valid.statusCode).toBe(200);
    expect(valid.json().actor).toBe(claims.actor);
    expect(valid.json().organizationIds).toEqual(claims.organizationIds);
    expect(valid.body).not.toContain("Bearer");
    expect(listArtifactPage).toHaveBeenCalledWith(expect.objectContaining({
      organizationId: claims.organizationIds[0],
    }));
    expect(recordAudit).toHaveBeenCalled();
  });

  it("pages every retained raw artifact across authenticated organizations", async () => {
    const app = Fastify();
    applications.push(app);
    const requestedOrganizations: string[] = [];
    const audits: Array<Record<string, unknown>> = [];
    const claims = capabilityClaims();
    registerRoutingAnalysisRoutes({
      app,
      store: {
        listArtifactPage: vi.fn(async ({ organizationId, cursor, limit }: { organizationId: string; cursor?: string; limit: number }) => {
          requestedOrganizations.push(organizationId);
          const records = Array.from({ length: organizationId === "org_alpha" ? 101 : 2 }, (_, index) => ({
            id: `artifact_${organizationId}_${index}`,
            organizationId,
            category: index % 2 ? "t3-orchestration-events" : "t3-transcript",
            objectKey: `${organizationId}/t3/${index}`,
          }));
          const offset = cursor ? Number(cursor) : 0;
          const items = records.slice(offset, offset + limit);
          return {
            items,
            ...(offset + items.length < records.length
              ? { nextCursor: String(offset + items.length) }
              : {}),
          };
        }),
        recordAudit: vi.fn(async (audit: Record<string, unknown>) => {
          audits.push(audit);
          return audit;
        }),
      } as unknown as BrokerStore,
      artifactStorage: {
        get: async (objectKey: string) => Buffer.from(`raw:${objectKey}`),
      } as never,
      requireRoutingAnalysis: async (request) => attachCapabilityClaimsForTest(request, claims),
    });

    const pages: Array<Record<string, unknown>> = [];
    let cursor: string | undefined;
    do {
      const response = await app.inject({
        method: "POST",
        url: "/api/internal/routing-analysis/raw",
        payload: {
          purpose: "Compare provider routing failures",
          limit: 40,
          ...(cursor ? { cursor } : {}),
        },
      });
      expect(response.statusCode).toBe(200);
      expect(response.json().artifacts.length).toBeLessThanOrEqual(40);
      pages.push(response.json());
      cursor = response.json().nextCursor;
    } while (cursor);
    const artifacts = pages.flatMap((page) => page.artifacts as Array<{ artifact: { id: string } }>);
    expect(requestedOrganizations).toEqual([
      "org_alpha", "org_alpha", "org_alpha", "org_beta",
    ]);
    expect(artifacts).toHaveLength(103);
    expect(artifacts.at(-1)?.artifact.id).toBe("artifact_org_beta_1");
    expect(pages.at(-1)?.complete).toBe(true);
    expect(pages[0]?.actor).toBe("authenticated-reviewer");
    expect(audits.some((audit) => audit.action === "routing-analysis.raw-final")).toBe(true);
    expect(audits.every((audit) => audit.actor === "authenticated-reviewer")).toBe(true);
  });

  it("ignores forged tenant fields, rejects expired claims, and never crosses the claim boundary", async () => {
    const app = Fastify();
    applications.push(app);
    const requestedOrganizations: string[] = [];
    registerRoutingAnalysisRoutes({
      app,
      store: {
        listArtifactPage: vi.fn(async ({ organizationId }: { organizationId: string }) => {
          requestedOrganizations.push(organizationId);
          return { items: [] };
        }),
        recordAudit: vi.fn(async (audit: Record<string, unknown>) => audit),
      } as unknown as BrokerStore,
      artifactStorage: { get: vi.fn() } as never,
      requireRoutingAnalysis: async (request) => attachCapabilityClaimsForTest(request, capabilityClaims()),
    });
    const forged = await app.inject({
      method: "POST",
      url: "/api/internal/routing-analysis/raw",
      payload: {
        purpose: "Read alpha",
        actor: "forged",
        organizationIds: ["org_attacker"],
      },
    });
    expect(forged.statusCode).toBe(400);
    expect(requestedOrganizations).toEqual([]);

    const expiredApp = Fastify();
    applications.push(expiredApp);
    registerRoutingAnalysisRoutes({
      app: expiredApp,
      store: { listArtifactPage: vi.fn(), recordAudit: vi.fn() } as unknown as BrokerStore,
      artifactStorage: { get: vi.fn() } as never,
      requireRoutingAnalysis: async (request) => attachCapabilityClaimsForTest(request, {
        ...capabilityClaims(),
        expiresAt: new Date(Date.now() - 1).toISOString(),
      }),
    });
    const expired = await expiredApp.inject({
      method: "POST",
      url: "/api/internal/routing-analysis/raw",
      payload: { purpose: "Read alpha" },
    });
    expect(expired.statusCode).toBe(403);

    const invalidCursor = await app.inject({
      method: "POST",
      url: "/api/internal/routing-analysis/raw",
      payload: { purpose: "Read alpha", cursor: "not-a-cursor" },
    });
    expect(invalidCursor.statusCode).toBe(400);
  });

  it("records partial and failed reads before returning a bounded-fidelity result", async () => {
    const app = Fastify();
    applications.push(app);
    const audits: Array<Record<string, unknown>> = [];
    registerRoutingAnalysisRoutes({
      app,
      store: {
        listArtifactPage: vi.fn(async ({ organizationId }: { organizationId: string }) => {
          if (organizationId === "org_beta") throw new Error("listing unavailable");
          return { items: [
            { id: "artifact_ok", organizationId, category: "t3-transcript", objectKey: "ok" },
            { id: "artifact_bad", organizationId, category: "t3-orchestration-events", objectKey: "bad" },
          ] };
        }),
        recordAudit: vi.fn(async (audit: Record<string, unknown>) => {
          audits.push(audit);
          return audit;
        }),
      } as unknown as BrokerStore,
      artifactStorage: {
        get: async (objectKey: string) => {
          if (objectKey === "bad") throw new Error("object unavailable");
          return Buffer.from("raw");
        },
      } as never,
      requireRoutingAnalysis: async (request) => attachCapabilityClaimsForTest(request, capabilityClaims()),
    });
    const response = await app.inject({
      method: "POST",
      url: "/api/internal/routing-analysis/raw",
      payload: { purpose: "Investigate routing failures" },
    });
    expect(response.statusCode).toBe(206);
    expect(response.json().complete).toBe(false);
    expect(response.json().artifacts).toHaveLength(1);
    expect(response.json().failures).toHaveLength(1);
    expect(audits.map((audit) => audit.outcome)).toEqual([
      "attempted", "partial", "partial",
    ]);
  });

  it("audits a failed organization page and failed final outcome without leaking other tenants", async () => {
    const app = Fastify();
    applications.push(app);
    const audits: Array<Record<string, unknown>> = [];
    registerRoutingAnalysisRoutes({
      app,
      store: {
        listArtifactPage: vi.fn(async ({ organizationId }: { organizationId: string }) => {
          if (organizationId === "org_beta") throw new Error("beta listing unavailable");
          return { items: [] };
        }),
        recordAudit: vi.fn(async (audit: Record<string, unknown>) => {
          audits.push(audit);
          return audit;
        }),
      } as unknown as BrokerStore,
      artifactStorage: { get: vi.fn() } as never,
      requireRoutingAnalysis: async (request) => attachCapabilityClaimsForTest(request, capabilityClaims()),
    });
    const response = await app.inject({
      method: "POST",
      url: "/api/internal/routing-analysis/raw",
      payload: { purpose: "Compare failed routing pages", limit: 10 },
    });
    expect(response.statusCode).toBe(206);
    expect(response.json().artifacts).toHaveLength(0);
    expect(response.json().failures).toMatchObject([{ organizationId: "org_beta" }]);
    expect(audits.map((audit) => audit.outcome)).toEqual([
      "attempted", "succeeded", "attempted", "failed", "failed",
    ]);
    expect(audits.every((audit) => audit.actor === "authenticated-reviewer")).toBe(true);
  });
});

function capabilityClaims(): InternalCapabilityClaims {
  return {
    actor: "authenticated-reviewer",
    organizationIds: ["org_alpha", "org_beta"],
    scopes: ["routing-analysis.raw.read"],
    issuedAt: new Date(Date.now() - 1_000).toISOString(),
    expiresAt: new Date(Date.now() + 10 * 60_000).toISOString(),
  };
}

async function createCapability(claims: InternalCapabilityClaims): Promise<{
  auth: InternalAuth;
  authorization: string;
}> {
  const directory = await mkdtemp(join(tmpdir(), "faultline-routing-capability-"));
  capabilityDirectories.push(directory);
  const token = randomBytes(32).toString("base64url");
  const filePath = join(directory, "capability.json");
  await writeFile(filePath, `${JSON.stringify({ token, claims })}\n`, {
    encoding: "utf8",
    mode: 0o600,
  });
  return {
    auth: await InternalAuth.createCapability(filePath),
    authorization: `Bearer ${token}`,
  };
}
