import { randomBytes } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Fastify from "fastify";
import { afterEach, afterAll, beforeAll, describe, expect, it } from "vitest";
import { ArtifactRecordSchema, type ArtifactCategory, type ArtifactRecord } from "@faultline/contracts";
import {
  InternalAuth,
  type InternalCapabilityClaims,
} from "./internal-auth.js";
import { reconstructT3Archive } from "./routes/artifact-routes.js";
import { registerRoutingAnalysisRoutes } from "./routes/routing-analysis-routes.js";
import { PostgresStateBackend } from "./state-backend.js";
import { BrokerStore } from "./store.js";

const databaseUrl = process.env.FAULTLINE_TEST_DATABASE_URL;
const integration = describe.runIf(Boolean(databaseUrl));
const applications: Array<ReturnType<typeof Fastify>> = [];
const capabilityDirectories: string[] = [];
const createdAt = "2026-08-04T16:00:00.000Z";

let backend: PostgresStateBackend;
let store: BrokerStore;

afterEach(async () => {
  await Promise.all(applications.splice(0).map((app) => app.close()));
  await Promise.all(capabilityDirectories.splice(0).map((directory) =>
    rm(directory, { recursive: true, force: true })));
});

integration("PostgreSQL artifact pagination and routing-analysis integration", () => {
  beforeAll(async () => {
    backend = new PostgresStateBackend(databaseUrl!);
    store = new BrokerStore(backend);
    await store.initialize();
  });

  afterAll(async () => backend?.close());

  it("uses a category-filtered limit-plus-one keyset across equal timestamps and mutations", async () => {
    const alpha = `org_page_alpha_${Date.now()}`;
    const beta = `org_page_beta_${Date.now()}`;
    await seed(alpha, [
      ...Array.from({ length: 102 }, (_, index) => artifact(
        alpha,
        `art_alpha_${String(index).padStart(3, "0")}`,
        "t3-transcript",
      )),
      artifact(alpha, "art_event_alpha_000", "t3-orchestration-events"),
      artifact(alpha, "art_event_alpha_001", "t3-orchestration-events"),
      artifact(alpha, "art_patch_alpha_000", "patch"),
    ]);
    await seed(beta, [
      artifact(beta, "art_beta_000", "t3-transcript"),
    ]);

    const first = await store.listArtifactPage({
      organizationId: alpha,
      categories: ["t3-transcript"],
      limit: 100,
    });
    expect(first.items).toHaveLength(100);
    expect(first.items.at(-1)?.id).toBe("art_alpha_099");
    expect(first.nextCursor).toBeDefined();
    expect(first.nextCursor).not.toContain("art_alpha_099");
    expect(first.items.every((item) => item.category === "t3-transcript")).toBe(true);

    await mutateArtifacts(alpha, (artifacts) => {
      artifacts.splice(
        artifacts.findIndex((item) => item.id === "art_alpha_100"),
        1,
      );
      artifacts.push(
        artifact(alpha, "art_alpha_050-before", "t3-transcript"),
        artifact(alpha, "art_alpha_zz-after", "t3-transcript"),
      );
    });

    const second = await store.listArtifactPage({
      organizationId: alpha,
      categories: ["t3-transcript"],
      cursor: first.nextCursor,
      limit: 100,
    });
    expect(second.items.map((item) => item.id)).toEqual([
      "art_alpha_101",
      "art_alpha_zz-after",
    ]);
    expect(second.nextCursor).toBeUndefined();
    expect(second.items).not.toContainEqual(expect.objectContaining({
      id: "art_alpha_050-before",
    }));
    expect((await store.listArtifactPage({
      organizationId: alpha,
      categories: ["t3-orchestration-events"],
      limit: 100,
    })).items).toHaveLength(2);
    expect((await store.listArtifactPage({
      organizationId: beta,
      categories: ["t3-transcript"],
      limit: 100,
    })).items.map((item) => item.organizationId)).toEqual([beta]);

    const orderOrganization = `org_order_${Date.now()}`;
    const orderObjects = new Map<string, string>();
    const orderArtifacts: ArtifactRecord[] = [];
    for (const category of [
      "t3-transcript",
      "t3-orchestration-events",
      "t3-session-rollup",
    ] as const) {
      const contentType = category === "t3-session-rollup"
        ? "application/json"
        : "application/x-ndjson";
      for (const [suffix, endSequence] of [
        ["a-stale", 3],
        ["b-greatest", 5],
        ["c-equal", 7],
        ["d-equal-tie-winner", 7],
      ] as const) {
        const id = `art_order_${category}_${suffix}`;
        const objectKey = `${orderOrganization}/${id}`;
        orderArtifacts.push({
          ...artifact(orderOrganization, id, category),
          objectKey,
          contentType,
        });
        orderObjects.set(objectKey, `${JSON.stringify({
          _faultlineT3Chunk: 1,
          threadId: "thread_postgres_order",
          sessionId: "session_postgres_order",
          captureGeneration: "generation_postgres_order",
          chunkIndex: endSequence === 7 ? 1 : 0,
          startSequence: endSequence === 7 ? 10 : 1,
          endSequence,
        })}\n${JSON.stringify({ suffix, endSequence })}\n`);
      }
    }
    await seed(orderOrganization, orderArtifacts);
    const orderedPage = await store.listArtifactPage({
      organizationId: orderOrganization,
      categories: [
        "t3-transcript",
        "t3-orchestration-events",
        "t3-session-rollup",
      ],
      limit: 100,
    });
    const orderedArchive = await reconstructT3Archive(
      orderedPage.items.map((item) => ({
        category: item.category,
        objectKey: item.objectKey,
        contentType: item.contentType,
        createdAt: item.createdAt,
      })),
      async (objectKey) => Buffer.from(orderObjects.get(objectKey)!),
    );
    for (const category of [
      "t3-transcript",
      "t3-orchestration-events",
      "t3-session-rollup",
    ] as const) {
      const projection = orderedArchive[category]!;
      expect(projection.chunks).toBe(2);
      expect(projection.content).toContain("d-equal-tie-winner");
      expect(projection.content).toContain("b-greatest");
      expect(projection.content).not.toContain("a-stale");
      expect(projection.content).not.toContain("c-equal");
    }
  });

  it("pages the real cross-organization route and persists page/final audit outcomes", async () => {
    const alpha = `org_route_alpha_${Date.now()}`;
    const beta = `org_route_beta_${Date.now()}`;
    const alphaArtifacts = [
      ...Array.from({ length: 101 }, (_, index) => artifact(
        alpha,
        `art_route_alpha_${String(index).padStart(3, "0")}`,
        "t3-transcript",
      )),
      artifact(alpha, "art_event_route_alpha_000", "t3-orchestration-events"),
      artifact(alpha, "art_event_route_alpha_001", "t3-orchestration-events"),
    ];
    const betaArtifacts = [
      artifact(beta, "art_route_beta_000", "t3-transcript"),
      artifact(beta, "art_event_route_beta_000", "t3-orchestration-events"),
    ];
    await seed(alpha, alphaArtifacts);
    await seed(beta, betaArtifacts);

    const claims = capabilityClaims([alpha, beta]);
    const capability = await createCapability(claims);
    const app = registerRoute(store, capability.auth, async (objectKey) => Buffer.from(`raw:${objectKey}`));
    const pages: Array<{ artifacts: Array<{ organizationId: string }>; nextCursor?: string; complete: boolean }> = [];
    let cursor: string | undefined;
    do {
      const response = await app.inject({
        method: "POST",
        url: "/api/internal/routing-analysis/raw",
        payload: {
          purpose: "Compare PostgreSQL route pages",
          limit: 100,
          ...(cursor ? { cursor } : {}),
        },
        headers: { authorization: capability.authorization },
      });
      expect(response.statusCode).toBe(200);
      const page = response.json() as typeof pages[number];
      expect(page.artifacts.length).toBeLessThanOrEqual(100);
      pages.push(page);
      cursor = page.nextCursor;
    } while (cursor);

    const returned = pages.flatMap((page) => page.artifacts);
    expect(returned).toHaveLength(alphaArtifacts.length + betaArtifacts.length);
    expect(new Set(returned.map((item) => item.organizationId))).toEqual(new Set([alpha, beta]));
    expect(pages[0]?.nextCursor).toBeDefined();
    expect(pages.at(-1)?.complete).toBe(true);

    const audits = [
      ...(await store.listAudits(alpha)),
      ...(await store.listAudits(beta)),
    ].filter((audit) => audit.action.startsWith("routing-analysis.raw-"));
    expect(audits.some((audit) => audit.outcome === "attempted")).toBe(true);
    expect(audits.some((audit) => audit.outcome === "succeeded")).toBe(true);
    expect(audits.every((audit) => audit.actor === claims.actor)).toBe(true);

    const partialApp = registerRoute(
      store,
      capability.auth,
      async (objectKey) => {
        if (objectKey.endsWith("art_route_alpha_000")) {
          throw new Error("object store outage");
        }
        return Buffer.from(`raw:${objectKey}`);
      },
    );
    const partial = await partialApp.inject({
      method: "POST",
      url: "/api/internal/routing-analysis/raw",
      payload: { purpose: "Record a partial PostgreSQL page", limit: 10 },
      headers: { authorization: capability.authorization },
    });
    expect(partial.statusCode).toBe(206);
    expect((await store.listAudits(alpha)).some((audit) => audit.outcome === "partial")).toBe(true);

    const failedApp = registerRouteWithFailingPage(store, capability.auth);
    const failed = await failedApp.inject({
      method: "POST",
      url: "/api/internal/routing-analysis/raw",
      payload: { purpose: "Record a failed PostgreSQL page", limit: 10 },
      headers: { authorization: capability.authorization },
    });
    expect(failed.statusCode).toBe(206);
    expect((await store.listAudits(alpha)).some((audit) => audit.outcome === "failed")).toBe(true);
  });
});

async function seed(organizationId: string, artifacts: ArtifactRecord[]): Promise<void> {
  await backend.transaction((document) => {
    const data = document as { artifacts: ArtifactRecord[] };
    data.artifacts.push(...artifacts);
    return { document: data, result: undefined };
  }, {
    organizationId,
    collections: ["artifacts"],
    locks: [{ collection: "artifacts" }],
  });
}

async function mutateArtifacts(
  organizationId: string,
  mutate: (artifacts: ArtifactRecord[]) => void,
): Promise<void> {
  await backend.transaction((document) => {
    const data = document as { artifacts: ArtifactRecord[] };
    mutate(data.artifacts);
    return { document: data, result: undefined };
  }, {
    organizationId,
    collections: ["artifacts"],
    locks: [{ collection: "artifacts" }],
  });
}

function artifact(
  organizationId: string,
  id: string,
  category: ArtifactCategory,
): ArtifactRecord {
  return ArtifactRecordSchema.parse({
    id,
    organizationId,
    category,
    objectKey: `${organizationId}/${id}`,
    contentType: category === "patch" ? "text/plain" : "application/x-ndjson",
    byteLength: 1,
    sha256: "a".repeat(64),
    createdAt,
    expiresAt: "2099-01-01T00:00:00.000Z",
  });
}

function registerRoute(
  realStore: BrokerStore,
  auth: InternalAuth,
  get: (objectKey: string) => Promise<Buffer>,
) {
  const app = Fastify({ logger: false });
  applications.push(app);
  registerRoutingAnalysisRoutes({
    app,
    store: realStore,
    artifactStorage: { get } as never,
    requireRoutingAnalysis: auth.requireCapability,
  });
  return app;
}

function registerRouteWithFailingPage(
  realStore: BrokerStore,
  auth: InternalAuth,
) {
  const app = Fastify({ logger: false });
  applications.push(app);
  registerRoutingAnalysisRoutes({
    app,
    store: {
      listArtifactPage: async () => { throw new Error("PostgreSQL page unavailable"); },
      recordAudit: realStore.recordAudit,
    } as unknown as BrokerStore,
    artifactStorage: { get: async () => Buffer.from("unreachable") } as never,
    requireRoutingAnalysis: auth.requireCapability,
  });
  return app;
}

async function createCapability(claims: InternalCapabilityClaims): Promise<{
  auth: InternalAuth;
  authorization: string;
}> {
  const directory = await mkdtemp(join(tmpdir(), "faultline-t3-capability-"));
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

function capabilityClaims(organizationIds: string[]): InternalCapabilityClaims {
  return {
    actor: "postgres-integration-reviewer",
    organizationIds,
    scopes: ["routing-analysis.raw.read"],
    issuedAt: new Date(Date.now() - 1_000).toISOString(),
    expiresAt: new Date(Date.now() + 10 * 60_000).toISOString(),
  };
}
