import Fastify from "fastify";
import { createHash } from "node:crypto";
import { afterEach, expect, it, vi } from "vitest";
import { registerOdinIngestionRoutes } from "./odin-ingestion-routes.js";
import type { BrokerRouteContext } from "./route-context.js";

const apps: Array<ReturnType<typeof Fastify>> = [];
afterEach(async () => { await Promise.all(apps.splice(0).map((app) => app.close())); });
function setup(overrides: { job?: object; artifact?: object; receipts?: object[]; agent?: boolean; bytes?: Buffer } = {}) {
  const bytes = Buffer.from(JSON.stringify({ reportId: "report_one", evidence: { screenshot: "image bytes" } }));
  const get = vi.fn(async () => overrides.bytes ?? bytes);
  const app = Fastify();
  apps.push(app);
  registerOdinIngestionRoutes({
    app,
    store: {
      getJob: async () => ({ id: "job_one", organizationId: "org_one", incidentId: "inc_one", claimedBy: "dev_one", leaseExpiresAt: "2099-01-01T00:00:00Z", state: "investigating", ...overrides.job }),
      getIncident: async () => ({ error: { attributes: { ingestion: "odin", evidenceArtifactId: "art_one" } } }),
      getArtifact: async () => ({ id: "art_one", organizationId: "org_one", incidentId: "inc_one", category: "normalized-event", contentType: "application/json", objectKey: "org_one/evidence", byteLength: bytes.byteLength, expiresAt: "2099-01-01T00:00:00Z", sha256: createHash("sha256").update(bytes).digest("hex"), ...overrides.artifact }),
      odin: { reports: async () => overrides.receipts ?? [{ artifactId: "art_one" }] },
    },
    artifactStorage: { get },
    authenticatedDeveloper: async (_request: unknown, reply: import("fastify").FastifyReply) => {
      if (overrides.agent === false) { reply.code(401).send({ error: "Unauthorized" }); return undefined; }
      return { id: "dev_one", organizationId: "org_one" };
    },
    requirePortalPermission: () => async () => {},
    requirePortalMutation: () => async () => {},
  } as unknown as BrokerRouteContext);
  return { app, get, bytes };
}

it("serves the exact retained bytes and digest to their leased Developer", async () => {
  const { app, bytes } = setup();
  const response = await app.inject("/api/agent/jobs/job_one/odin-evidence");
  expect(response.statusCode).toBe(200);
  expect(response.body).toBe(bytes.toString());
  expect(response.headers["x-faultline-evidence-sha256"]).toBe(createHash("sha256").update(bytes).digest("hex"));
  expect(response.headers["cache-control"]).toBe("private, no-store");
});

it("leaves attached files out of the Developer's evidence, which gets them from the attachments route", async () => {
  const bytes = Buffer.from(JSON.stringify({ reportId: "report_one", evidence: { screenshot: "image bytes", logs: [], attachments: [{ filename: "forms.pdf", data: "QQ==" }] } }));
  const { app } = setup({ bytes, artifact: { byteLength: bytes.byteLength, sha256: createHash("sha256").update(bytes).digest("hex") } });
  const response = await app.inject("/api/agent/jobs/job_one/odin-evidence");
  expect(response.statusCode).toBe(200);
  expect(response.json()).toEqual({ reportId: "report_one", evidence: { screenshot: "image bytes", logs: [] } });
  expect(response.headers["x-faultline-evidence-sha256"]).toBe(createHash("sha256").update(response.rawPayload).digest("hex"));
});

it.each([
  { agent: false }, { job: { claimedBy: "other" } }, { job: { organizationId: "other" } },
  { job: { leaseExpiresAt: "2020-01-01T00:00:00Z" } }, { job: { state: "complete" } },
  { artifact: { organizationId: "other" } }, { artifact: { incidentId: "other" } },
  { artifact: { expiresAt: "invalid" } }, { artifact: { expiresAt: "2020-01-01T00:00:00Z" } },
  { receipts: [] }, { artifact: { category: "patch" } },
])("rejects unauthorized or expired evidence before reading storage: %j", async (overrides) => {
  const { app, get } = setup(overrides);
  expect((await app.inject("/api/agent/jobs/job_one/odin-evidence")).statusCode).toBe(overrides.agent === false ? 401 : 404);
  expect(get).not.toHaveBeenCalled();
});

it("rejects changed storage bytes", async () => {
  const { app } = setup({ bytes: Buffer.from("tampered") });
  expect((await app.inject("/api/agent/jobs/job_one/odin-evidence")).statusCode).toBe(409);
});

it("serves reopening images ahead of the original screenshot with a digest of the composed evidence", async () => {
  const original = Buffer.from(JSON.stringify({ reportId: "report_one", evidence: { screenshot: Buffer.from("89504e470d0a1a0a6f6c64", "hex").toString("base64") } }));
  const png = Buffer.from("89504e470d0a1a0a6e6577", "hex");
  const reopened = Buffer.from(JSON.stringify({ reportId: "report_one", evidence: { attachments: [{
    filename: "new.png", mediaType: "image/png", size: png.byteLength,
    sha256: createHash("sha256").update(png).digest("hex"), data: png.toString("base64"),
  }] } }));
  const objects: Record<string, Buffer> = { "org_one/original": original, "org_one/reopened": reopened, "org_one/expired": reopened };
  const artifact = (id: string, key: string, expiresAt = "2099-01-01T00:00:00Z") => ({
    id, organizationId: "org_one", incidentId: "inc_one", category: "normalized-event", contentType: "application/json",
    objectKey: key, byteLength: objects[key]!.byteLength, expiresAt, sha256: createHash("sha256").update(objects[key]!).digest("hex"),
  });
  const artifacts: Record<string, object> = {
    art_one: artifact("art_one", "org_one/original"),
    art_new: artifact("art_new", "org_one/reopened"),
    art_expired: artifact("art_expired", "org_one/expired", "2020-01-01T00:00:00Z"),
  };
  const app = Fastify();
  apps.push(app);
  registerOdinIngestionRoutes({
    app,
    store: {
      getJob: async () => ({ id: "job_one", organizationId: "org_one", incidentId: "inc_one", claimedBy: "dev_one", leaseExpiresAt: "2099-01-01T00:00:00Z", state: "investigating" }),
      getIncident: async () => ({ error: { attributes: { ingestion: "odin", reportId: "report_one", evidenceArtifactId: "art_one" } },
        odinReopenings: [{ reportId: "report_one", artifactId: "art_expired" }, { reportId: "report_one", artifactId: "art_new" }] }),
      getArtifact: async (_organizationId: string, id: string) => artifacts[id],
      odin: { reports: async () => [{ artifactId: "art_one", reportId: "report_one" }] },
    },
    artifactStorage: { get: async (key: string) => objects[key] },
    authenticatedDeveloper: async () => ({ id: "dev_one", organizationId: "org_one" }),
    requirePortalPermission: () => async () => {},
    requirePortalMutation: () => async () => {},
  } as unknown as BrokerRouteContext);
  const response = await app.inject("/api/agent/jobs/job_one/odin-evidence");
  expect(response.statusCode).toBe(200);
  expect(response.headers["x-faultline-evidence-sha256"]).toBe(createHash("sha256").update(response.rawPayload).digest("hex"));
  const body = response.json();
  expect(body.reportId).toBe("report_one");
  expect(Buffer.from(body.evidence.screenshot, "base64").subarray(8).toString()).toBe("new");
  expect(body.evidence.screenshots.map((value: string) => Buffer.from(value, "base64").subarray(8).toString())).toEqual(["old"]);
  objects["org_one/reopened"] = Buffer.from("tampered");
  expect((await app.inject("/api/agent/jobs/job_one/odin-evidence")).statusCode).toBe(409);
});
