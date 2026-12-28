import Fastify from "fastify";
import { createHash } from "node:crypto";
import { afterEach, expect, it, vi } from "vitest";
import { registerOdinIngestionRoutes } from "./odin-ingestion-routes.js";
import type { BrokerRouteContext } from "./route-context.js";

const apps: Array<ReturnType<typeof Fastify>> = [];
afterEach(async () => { await Promise.all(apps.splice(0).map((app) => app.close())); });
const sha = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const png = (label: string) => Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), Buffer.from(label)]);
const file = (bytes: Buffer, filename: string, mediaType: string) => ({
  filename, mediaType, size: bytes.byteLength, sha256: sha(bytes), data: bytes.toString("base64"),
});
const dashboard = png("reporter dashboard");
const spec = Buffer.from("%PDF-1.7 acceptance spec");
const scan = Buffer.from("%PDF-1.7 operator scan");
const combinedNote = png("combined incident note");

function setup(overrides: {
  job?: object; agent?: boolean; objects?: Record<string, Buffer>; tamper?: Record<string, Buffer>;
} = {}) {
  const objects: Record<string, Buffer> = {
    "org_one/report": Buffer.from(JSON.stringify({ reportId: "report_one", evidence: {
      screenshot: png("page").toString("base64"),
      attachments: [file(dashboard, "Stepping Stone - Reporter Dashboard.png", "image/png"), file(spec, "spec.pdf", "application/pdf")],
    } })),
    "org_one/reopening": Buffer.from(JSON.stringify({ reportId: "report_one", evidence: {
      // The same dashboard again plus nothing new: it is sent once.
      attachments: [file(dashboard, "dashboard again.png", "image/png")],
    } })),
    "org_one/scan": scan,
    "org_one/combined": combinedNote,
    ...overrides.objects,
  };
  const bundle = (id: string, key: string) => ({
    id, organizationId: "org_one", incidentId: "inc_one", category: "normalized-event", contentType: "application/json",
    objectKey: key, byteLength: objects[key]!.byteLength, expiresAt: "2099-01-01T00:00:00Z", sha256: sha(objects[key]!),
  });
  const artifacts: Record<string, object> = {
    art_report: bundle("art_report", "org_one/report"),
    art_reopening: bundle("art_reopening", "org_one/reopening"),
  };
  const operator = [
    { id: "art_scan", organizationId: "org_one", incidentId: "inc_one", category: "operator-attachment", contentType: "application/pdf",
      objectKey: "org_one/scan", byteLength: scan.byteLength, sha256: sha(scan), filename: "signed scan.pdf", expiresAt: "2099-01-01T00:00:00Z" },
    { id: "art_combined", organizationId: "org_one", incidentId: "inc_two", category: "operator-attachment", contentType: "image/png",
      objectKey: "org_one/combined", byteLength: combinedNote.byteLength, sha256: sha(combinedNote), filename: "note.png", expiresAt: "2099-01-01T00:00:00Z" },
    { id: "art_other", organizationId: "org_one", incidentId: "inc_unrelated", category: "operator-attachment", contentType: "image/png",
      objectKey: "org_one/combined", byteLength: combinedNote.byteLength, sha256: sha(combinedNote), filename: "unrelated.png", expiresAt: "2099-01-01T00:00:00Z" },
  ];
  // Change stored bytes after their digests were recorded.
  Object.assign(objects, overrides.tamper);
  const get = vi.fn(async (key: string) => objects[key]!);
  const app = Fastify();
  apps.push(app);
  registerOdinIngestionRoutes({
    app,
    store: {
      getJob: async () => ({ id: "job_one", organizationId: "org_one", incidentId: "inc_one", combinedIncidentIds: ["inc_two"],
        claimedBy: "dev_one", leaseExpiresAt: "2099-01-01T00:00:00Z", state: "running-engine", ...overrides.job }),
      getIncident: async (id: string) => id === "inc_one"
        ? { id, error: { attributes: { ingestion: "odin", reportId: "report_one", evidenceArtifactId: "art_report" } },
          odinReopenings: [{ reportId: "report_one", artifactId: "art_reopening" }] }
        : { id, error: { attributes: {} } },
      getArtifact: async (_organizationId: string, id: string) => artifacts[id],
      listArtifactPage: async (input: { incidentId?: string; categories?: string[] }) => ({
        items: operator.filter((artifact) => artifact.incidentId === input.incidentId
          && input.categories?.includes(artifact.category)),
      }),
      odin: { reports: async () => [{ artifactId: "art_report", reportId: "report_one" }] },
    },
    artifactStorage: { get },
    authenticatedDeveloper: async (_request: unknown, reply: import("fastify").FastifyReply) => {
      if (overrides.agent === false) { reply.code(401).send({ error: "Unauthorized" }); return undefined; }
      return { id: "dev_one", organizationId: "org_one" };
    },
    requirePortalPermission: () => async () => {},
    requirePortalMutation: () => async () => {},
  } as unknown as BrokerRouteContext);
  return { app, get };
}

it("serves reporter, reopening, and operator attachments of the job's incidents to their leased Developer", async () => {
  const { app } = setup();
  const response = await app.inject("/api/agent/jobs/job_one/attachments");
  expect(response.statusCode).toBe(200);
  expect(response.headers["cache-control"]).toBe("private, no-store");
  expect(response.headers["x-faultline-evidence-sha256"]).toBe(sha(response.rawPayload));
  const body = response.json() as { jobId: string; attachments: Array<Record<string, unknown>>; omitted: unknown[] };
  expect(body.jobId).toBe("job_one");
  expect(body.attachments.map(({ origin, incidentId, filename, sha256 }) => ({ origin, incidentId, filename, sha256 }))).toEqual([
    { origin: "odin-reopening", incidentId: "inc_one", filename: "dashboard again.png", sha256: sha(dashboard) },
    { origin: "odin-report", incidentId: "inc_one", filename: "spec.pdf", sha256: sha(spec) },
    { origin: "operator", incidentId: "inc_one", filename: "signed scan.pdf", sha256: sha(scan) },
    { origin: "operator", incidentId: "inc_two", filename: "note.png", sha256: sha(combinedNote) },
  ]);
  expect(Buffer.from(String(body.attachments[2]!.data), "base64")).toEqual(scan);
  expect(body.omitted).toEqual([]);
});

it.each([
  { agent: false }, { job: { claimedBy: "dev_other" } }, { job: { organizationId: "org_other" } },
  { job: { leaseExpiresAt: "2020-01-01T00:00:00Z" } }, { job: { state: "complete" } }, { job: { state: "cancelled" } },
])("refuses another Developer, job, or expired lease before reading storage: %j", async (overrides) => {
  const { app, get } = setup(overrides);
  const response = await app.inject("/api/agent/jobs/job_one/attachments");
  expect(response.statusCode).toBe(overrides.agent === false ? 401 : 404);
  expect(response.body).not.toContain("Stepping Stone");
  expect(get).not.toHaveBeenCalled();
});

it.each(["org_one/scan", "org_one/report"])("rejects %s when its bytes no longer match the recorded SHA-256", async (key) => {
  const { app } = setup({ tamper: { [key]: Buffer.from("tampered") } });
  const response = await app.inject("/api/agent/jobs/job_one/attachments");
  expect(response.statusCode).toBe(409);
  expect(response.body).not.toContain("Stepping Stone");
});

it("names the files left out by the 20-file bound instead of sending them", async () => {
  const many = Array.from({ length: 22 }, (_, index) => file(Buffer.from(`log ${index}`), `log-${index}.txt`, "text/plain"));
  // A bundle carries at most 20 files, so the reopening and report share the bound.
  const { app } = setup({ objects: {
    "org_one/reopening": Buffer.from(JSON.stringify({ reportId: "report_one", evidence: { attachments: many.slice(0, 12) } })),
    "org_one/report": Buffer.from(JSON.stringify({ reportId: "report_one", evidence: { attachments: many.slice(12) } })),
  } });
  const body = (await app.inject("/api/agent/jobs/job_one/attachments")).json() as {
    attachments: Array<{ filename: string }>; omitted: Array<{ filename: string; size: number }>;
  };
  expect(body.attachments.map((item) => item.filename)).toEqual(many.slice(0, 20).map((item) => item.filename));
  expect(body.omitted.map((item) => item.filename)).toEqual(["log-20.txt", "log-21.txt", "signed scan.pdf", "note.png"]);
  expect(body.omitted[0]).not.toHaveProperty("data");
});

it("names the files left out by the 10 MiB bound instead of sending them", async () => {
  const large = Buffer.alloc(10 * 1024 * 1024 - 10, 1);
  const { app } = setup({ objects: {
    "org_one/reopening": Buffer.from(JSON.stringify({ reportId: "report_one", evidence: {
      attachments: [file(large, "huge.bin", "application/octet-stream")],
    } })),
  } });
  const body = (await app.inject("/api/agent/jobs/job_one/attachments")).json() as {
    attachments: Array<{ filename: string }>; omitted: Array<{ filename: string }>;
  };
  expect(body.attachments.map((item) => item.filename)).toEqual(["huge.bin"]);
  expect(body.omitted.map((item) => item.filename))
    .toEqual(["Stepping Stone - Reporter Dashboard.png", "spec.pdf", "signed scan.pdf", "note.png"]);
});
