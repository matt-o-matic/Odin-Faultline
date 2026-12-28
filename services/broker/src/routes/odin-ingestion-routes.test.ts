import { createHash } from "node:crypto";
import Fastify from "fastify";
import { mkdtemp, rm, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, expect, it, vi } from "vitest";
import { fingerprintError, RepositoryPolicySchema } from "@faultline/contracts";
import { BrokerStore } from "../store.js";
import { LocalArtifactStorage } from "../artifact-storage.js";
import { registerOdinIngestionRoutes } from "./odin-ingestion-routes.js";
import type { BrokerRouteContext } from "./route-context.js";

const cleanup: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn();
});
const source = {
  label: "Sample app",
  odinTenantId: "00000000-0000-4000-8000-000000000001",
  odinProjectId: "00000000-0000-4000-8000-000000000002",
  repositorySlug: "acme/website",
  reporterOrigin: "https://bugs.example.com",
  enabled: true,
};
const report = {
  odinTenantId: source.odinTenantId,
  odinProjectId: source.odinProjectId,
  reportId: "report-one",
  description: "Checkout button fails",
  reportUrl: "https://bugs.example.com/?reportId=report-one",
  capturedAt: "2026-09-18T12:00:00Z",
  priority: "Normal",
  evidence: {
    logs: [{ args: ["token=keep-debug-details"] }],
    screenshot: "original-bytes",
  },
};
async function setup(semanticClustering = false) {
  const dir = await mkdtemp(join(tmpdir(), "faultline-odin-"));
  cleanup.push(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "state.json"),
    store = new BrokerStore(path);
  await store.initialize();
  const desired = await store.saveProviderRegistration(
    {
      adapterId: "github",
      label: "GitHub",
      baseUrl: "https://github.com",
      enabled: true,
    },
    "test:admin",
    "org_test",
  );
  const binding = {
    adapterId: "github",
    registrationId: desired.configuration.providerRegistrations[0]!.id,
  };
  await store.publishRepositoryConfiguration(
    {
      expectedRevisionId: desired.revisionId,
      auditReason: "Test project mapping",
      configuration: {
        ...desired.configuration,
        triage: { ...desired.configuration.triage, semanticClustering },
        repositories: [
          RepositoryPolicySchema.parse({
            slug: source.repositorySlug,
            scm: binding,
            tracker: binding,
          }),
        ],
      },
    },
    "test:admin",
    "org_test",
  );
  const app = Fastify();
  cleanup.push(() => app.close());
  const gate =
    () =>
    async (
      req: import("fastify").FastifyRequest,
      reply: import("fastify").FastifyReply,
    ) => {
      if (req.headers["x-test-admin"] !== "yes")
        return reply.code(403).send({ error: "Denied" });
    };
  registerOdinIngestionRoutes({
    app,
    store,
    artifactStorage: new LocalArtifactStorage(join(dir, "artifacts")),
    requirePortalPermission: gate,
    requirePortalMutation: gate,
    portalAuthor: () => "test:admin",
    portalOrganization: () => "org_test",
    safeError: (e: unknown) => (e instanceof Error ? e.message : "Failure"),
    broadcast: () => {},
  } as unknown as BrokerRouteContext);
  const response = await app.inject({
    method: "POST",
    url: "/api/odin-ingestion/sources",
    headers: { "x-test-admin": "yes" },
    payload: source,
  });
  expect(response.statusCode).toBe(200);
  const created = response.json();
  const url = `/api/ingestion/odin/org_test/${created.source.id}`;
  const headers = { authorization: `Bearer ${created.token}` };
  return { app, store, path, created, url, headers };
}

it("authenticates a source, rejects foreign projects and untrusted repository overrides", async () => {
  const { app, url, headers, created } = await setup();
  expect((await app.inject({ url: "/api/odin-ingestion" })).statusCode).toBe(
    403,
  );
  expect(
    (
      await app.inject({
        method: "POST",
        url: `${url}/reports`,
        payload: report,
      })
    ).statusCode,
  ).toBe(401);
  expect(
    (
      await app.inject({
        method: "POST",
        url: `${url}/reports`,
        headers,
        payload: {
          ...report,
          odinProjectId: "00000000-0000-4000-8000-000000000003",
        },
      })
    ).statusCode,
  ).toBe(403);
  expect(
    (
      await app.inject({
        method: "POST",
        url: `${url}/reports`,
        headers,
        payload: { ...report, repositorySlug: "attacker/repo" },
      })
    ).statusCode,
  ).toBe(400);
  expect(
    (await app.inject({ url: url.replace("org_test", "org_other"), headers }))
      .statusCode,
  ).toBe(401);
  const summary = (
    await app.inject({
      url: "/api/odin-ingestion",
      headers: { "x-test-admin": "yes" },
    })
  ).body;
  expect(summary).not.toContain(created.token);
  expect(summary).not.toContain("tokenHash");
});

it("converges concurrent sends and restart retries without another occurrence, preserving evidence", async () => {
  const { app, store, path, url, headers, created } = await setup();
  const responses = await Promise.all(
    Array.from({ length: 4 }, () =>
      app.inject({
        method: "POST",
        url: `${url}/reports`,
        headers,
        payload: report,
      }),
    ),
  );
  expect(responses.map((response) => response.statusCode).sort()).toEqual([
    200, 200, 200, 201,
  ]);
  const incidentId = responses[0]!.json().incidentId;
  expect(
    new Set(responses.map((response) => response.json().incidentId)).size,
  ).toBe(1);
  const incident = await store.getIncident(incidentId, "org_test");
  expect(incident).toMatchObject({
    occurrences: 1,
    error: { repository: { slug: source.repositorySlug } },
  });
  const receipt = (await store.odin.reports("org_test", incidentId))[0]!;
  const artifact = await store.getArtifact("org_test", receipt.artifactId);
  expect(artifact).toMatchObject({
    incidentId,
    contentType: "application/json",
  });
  const persisted = JSON.parse(await readFile(path, "utf8"));
  expect(persisted.jobs).toHaveLength(0);
  expect(persisted.artifacts).toHaveLength(1);
  expect(persisted.odinReceipts).toHaveLength(1);
  const restarted = new BrokerStore(path);
  await restarted.initialize();
  expect(
    await restarted.odin.authenticate(
      "org_test",
      created.source.id,
      created.token,
    ),
  ).toBeTruthy();
  expect(await restarted.odin.reports("org_test", incidentId)).toHaveLength(1);
  expect(await restarted.odin.reports("org_other", incidentId)).toHaveLength(0);
});

it("revokes old credentials on rotation and stops accepting disabled sources", async () => {
  const { app, url, headers, created } = await setup();
  const rotated = await app.inject({
    method: "PUT",
    url: `/api/odin-ingestion/sources/${created.source.id}`,
    headers: { "x-test-admin": "yes" },
    payload: { source, rotate: true },
  });
  expect(rotated.statusCode).toBe(200);
  expect((await app.inject({ url, headers })).statusCode).toBe(401);
  const next = { authorization: `Bearer ${rotated.json().token}` };
  expect((await app.inject({ url, headers: next })).statusCode).toBe(200);
  await app.inject({
    method: "PUT",
    url: `/api/odin-ingestion/sources/${created.source.id}`,
    headers: { "x-test-admin": "yes" },
    payload: { source: { ...source, enabled: false } },
  });
  expect((await app.inject({ url, headers: next })).statusCode).toBe(401);
});

it.each([false, true])("keeps identical reports separate across restart and replays existing receipts (legacy: %s)", async (legacy) => {
  const { app, path, url, headers, created } = await setup(true);
  const responses = await Promise.all([report, { ...report, reportId: "report-two" }]
    .map((payload) => app.inject({ method: "POST", url: `${url}/reports`, headers, payload })));
  expect(responses.map((response) => response.statusCode)).toEqual([201, 201]);
  const ids = responses.map((response) => response.json().incidentId);
  expect(new Set(ids).size).toBe(2);
  const persisted = JSON.parse(await readFile(path, "utf8"));
  expect(persisted.triageTasks).toHaveLength(2);
  expect(persisted.triageTasks.every((task: { duplicateCandidates?: unknown }) =>
    task.duplicateCandidates === undefined)).toBe(true);
  if (legacy) {
    const first = persisted.incidents.find((incident: { id: string }) => incident.id === ids[0]);
    first.fingerprint = fingerprintError(first.error);
    await writeFile(path, JSON.stringify(persisted));
  }
  const restarted = new BrokerStore(path);
  await restarted.initialize();
  const authenticated = (await restarted.odin.authenticate("org_test", created.source.id, created.token))!;
  const receipt = (await restarted.odin.reports("org_test", ids[0]))[0]!;
  const artifact = (await restarted.getArtifact("org_test", receipt.artifactId))!;
  const replay = await restarted.odin.ingest(authenticated, {
    ...report, priority: "Normal", description: "Edited after sending",
  }, artifact);
  expect(replay.replayed).toBe(true);
  expect(replay.receipt.incidentId).toBe(ids[0]);
  const third = await restarted.odin.ingest(authenticated, {
    ...report, priority: "Normal", reportId: "report-three",
  }, { ...artifact, id: "art_third" });
  expect(third.replayed).toBe(false);
  expect(ids).not.toContain(third.receipt.incidentId);
  for (const id of [...ids, third.receipt.incidentId]) {
    const incident = await restarted.getIncident(id, "org_test");
    expect(incident?.occurrences).toBe(1);
    expect(incident?.duplicateOfIncidentId).toBeUndefined();
  }
  const ordinaryError = {
    ...third.incident!.error, attributes: {},
    ...(legacy ? { message: "Independent telemetry" } : {}),
  };
  const ordinary = await restarted.recordError(ordinaryError);
  expect([...ids, third.receipt.incidentId]).not.toContain(ordinary.incident.id);
  expect(ordinary.triageTask?.duplicateCandidates?.some((candidate) =>
    [ids[1], third.receipt.incidentId].includes(candidate.incidentId))).not.toBe(true);
  const repeated = await restarted.recordError(ordinaryError);
  expect(repeated.incident.id).toBe(ordinary.incident.id);
  expect(repeated.incident.occurrences).toBe(2);
  const final = JSON.parse(await readFile(path, "utf8"));
  expect(final.jobs).toHaveLength(0);
  expect(final.odinReceipts).toHaveLength(3);
  expect(final.artifacts).toHaveLength(3);
});

it("scopes resolution to the receipt source and rejects revoked credentials", async () => {
  const { app, store, url, headers, created } = await setup();
  const endpoint = `${url}/reports/${report.reportId}/resolution`;
  expect((await app.inject({ url: endpoint, headers })).statusCode).toBe(404);
  const submitted = await app.inject({ method: "POST", url: `${url}/reports`, headers, payload: report });
  const incidentId = submitted.json().incidentId;
  const pending = await app.inject({ url: endpoint, headers });
  expect(pending.json()).toEqual({ reportId: report.reportId, incidentId, merged: false });
  expect(pending.headers["cache-control"]).toBe("no-store");
  expect((await app.inject({ url: endpoint })).statusCode).toBe(401);
  expect((await app.inject({ url: endpoint.replace("org_test", "org_other"), headers })).statusCode).toBe(401);
  const other = await store.odin.save("org_test", "test:admin", {
    ...source, odinProjectId: "00000000-0000-4000-8000-000000000003",
  });
  expect((await app.inject({
    url: endpoint.replace(created.source.id, other.source.id),
    headers: { authorization: `Bearer ${other.token}` },
  })).statusCode).toBe(404);
  const job = await store.createJob(incidentId, "org_test");
  const pr = { organizationId: "org_test", adapterId: "github" as const,
    kind: "pull-request" as const, externalId: "8", url: "https://github.com/acme/website/pull/8", status: "MERGED" };
  await store.updateJob(job!.id, { state: "complete", providerReferences: [pr], engineSummary: "Checkout now submits once." });
  expect((await app.inject({ url: endpoint, headers })).json()).toEqual({
    reportId: report.reportId, incidentId, merged: true, mergeId: pr.url,
    pullRequest: { url: pr.url }, fixSummary: "Checkout now submits once.",
  });
  const rotated = await store.odin.save("org_test", "test:admin", source, created.source.id, true);
  expect((await app.inject({ url: endpoint, headers })).statusCode).toBe(401);
  await store.odin.save("org_test", "test:admin", { ...source, enabled: false }, created.source.id);
  expect((await app.inject({ url: endpoint, headers: { authorization: `Bearer ${rotated.token}` } })).statusCode).toBe(401);
});

it("lists and serves Bug Reporter attachments from the stored evidence", async () => {
  const { app, store, url, headers } = await setup();
  const pdf = Buffer.from("%PDF-1.4\n%%EOF\n");
  const attachment = {
    filename: 'steps "one".pdf',
    mediaType: "application/pdf",
    size: pdf.byteLength,
    sha256: createHash("sha256").update(pdf).digest("hex"),
    data: pdf.toString("base64"),
  };
  const bad = await app.inject({ method: "POST", url: `${url}/reports`, headers, payload: { ...report, reportId: "bad-files", evidence: { attachments: [{ ...attachment, sha256: "nope" }] } } });
  expect(bad.statusCode).toBe(400);
  const wrongSize = await app.inject({ method: "POST", url: `${url}/reports`, headers, payload: { ...report, reportId: "wrong-size", evidence: { attachments: [{ ...attachment, size: 1 }] } } });
  expect(wrongSize.statusCode).toBe(400);
  const wrongHash = await app.inject({ method: "POST", url: `${url}/reports`, headers, payload: { ...report, reportId: "wrong-hash", evidence: { attachments: [{ ...attachment, sha256: "0".repeat(64) }] } } });
  expect(wrongHash.statusCode).toBe(400);
  const nonCanonical = await app.inject({ method: "POST", url: `${url}/reports`, headers, payload: { ...report, reportId: "non-canonical", evidence: { attachments: [{ ...attachment, data: "YQ=", size: 1, sha256: createHash("sha256").update("a").digest("hex") }] } } });
  expect(nonCanonical.statusCode).toBe(400);
  const created = await app.inject({ method: "POST", url: `${url}/reports`, headers, payload: { ...report, evidence: { ...report.evidence, attachments: [attachment] } } });
  expect(created.statusCode).toBe(201);
  const incidentId = created.json().incidentId;
  const receipt = (await store.odin.reports("org_test", incidentId))[0]!;
  const base = `/api/incidents/${incidentId}/odin-reports/${receipt.artifactId}/attachments`;
  expect((await app.inject({ method: "GET", url: base })).statusCode).toBe(403);
  const listed = await app.inject({ method: "GET", url: base, headers: { "x-test-admin": "yes" } });
  expect(listed.json()).toEqual({ attachments: [{ index: 0, filename: 'steps "one".pdf', mediaType: "application/pdf", size: pdf.byteLength }] });
  const download = await app.inject({ method: "GET", url: `${base}/0`, headers: { "x-test-admin": "yes" } });
  expect(download.statusCode).toBe(200);
  expect(download.rawPayload.equals(pdf)).toBe(true);
  expect(download.headers["content-disposition"]).toContain('filename="steps _one_.pdf"');
  expect(download.headers["content-security-policy"]).toContain("sandbox");
  expect((await app.inject({ method: "GET", url: `${base}/1`, headers: { "x-test-admin": "yes" } })).statusCode).toBe(404);
  expect((await app.inject({ method: "GET", url: base.replace(receipt.artifactId, report.reportId), headers: { "x-test-admin": "yes" } })).statusCode).toBe(404);
  // Retention can delete an incident while its receipt and bundle remain.
  const deleted = vi.spyOn(store, "getIncident").mockResolvedValue(undefined);
  expect((await app.inject({ method: "GET", url: base, headers: { "x-test-admin": "yes" } })).statusCode).toBe(404);
  expect((await app.inject({ method: "GET", url: `${base}/0`, headers: { "x-test-admin": "yes" } })).statusCode).toBe(404);
  deleted.mockRestore();
  const loneSurrogate = await app.inject({ method: "POST", url: `${url}/reports`, headers, payload: { ...report, reportId: "lone-surrogate", evidence: { attachments: [{ ...attachment, filename: "bad\ud800.pdf" }] } } });
  expect(loneSurrogate.statusCode).toBe(400);
});

it("accepts and serves Bug Reporter files under 25 MiB in all, for reports and reopenings", async () => {
  const { app, store, url, headers } = await setup();
  const MiB = 1024 * 1024;
  const pdf = (size: number, fill: number) => {
    const bytes = Buffer.alloc(size, fill);
    bytes.write("%PDF-1.4\n");
    return bytes;
  };
  const file = (bytes: Buffer, filename: string) => ({
    filename, mediaType: "application/pdf", size: bytes.byteLength,
    sha256: createHash("sha256").update(bytes).digest("hex"), data: bytes.toString("base64"),
  });
  const large = pdf(14 * MiB, 1), second = pdf(11 * MiB - 1, 2);
  const tooMuch = await app.inject({ method: "POST", url: `${url}/reports`, headers,
    payload: { ...report, reportId: "too-much", evidence: { attachments: [file(large, "a.pdf"), file(pdf(11 * MiB, 3), "b.pdf")] } } });
  expect(tooMuch.statusCode).toBe(400);
  const created = await app.inject({ method: "POST", url: `${url}/reports`, headers,
    payload: { ...report, evidence: { ...report.evidence, attachments: [file(large, "forms.pdf"), file(second, "more.pdf")] } } });
  expect(created.statusCode).toBe(201);
  const incidentId = created.json().incidentId;
  const receipt = (await store.odin.reports("org_test", incidentId))[0]!;
  const download = await app.inject({ method: "GET", url: `/api/incidents/${incidentId}/odin-reports/${receipt.artifactId}/attachments/0`, headers: { "x-test-admin": "yes" } });
  expect(download.statusCode).toBe(200);
  expect(download.rawPayload.equals(large)).toBe(true);

  const pr = { organizationId: "org_test", adapterId: "github" as const, kind: "pull-request" as const,
    externalId: "9", url: "https://github.com/acme/website/pull/9", status: "MERGED" };
  const job = await store.createJob(incidentId, "org_test");
  await store.updateJob(job!.id, { state: "complete", providerReferences: [pr] });
  await store.closeIncident("org_test", incidentId, { code: "already-addressed" }, "test:admin");
  const reopening = { reopeningId: "00000000-0000-4000-8000-000000000004", reason: "Still wrong.", reopenedAt: "2026-11-16T12:00:00Z" };
  const endpoint = `${url}/reports/${report.reportId}/reopenings`;
  const reopened = await app.inject({ method: "POST", url: endpoint, headers,
    payload: { ...reopening, evidence: { attachments: [file(large, "forms.pdf"), file(second, "more.pdf")] } } });
  expect(reopened.statusCode).toBe(201);
  const artifactId = (await store.getIncident(incidentId, "org_test"))!.odinReopenings![0]!.artifactId;
  const listed = await app.inject({ method: "GET", url: `/api/incidents/${incidentId}/odin-reports/${artifactId}/attachments`, headers: { "x-test-admin": "yes" } });
  expect(listed.json().attachments.map((item: { size: number }) => item.size)).toEqual([large.byteLength, second.byteLength]);
});

it("adds reopening evidence to a closed incident and resolves only after a later investigation", async () => {
  const { app, store, url, headers } = await setup();
  const file = (bytes: Buffer, filename: string, mediaType: string) => ({
    filename, mediaType, size: bytes.byteLength,
    sha256: createHash("sha256").update(bytes).digest("hex"), data: bytes.toString("base64"),
  });
  const png = Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), Buffer.from("after the fix")]);
  const pdf = Buffer.from("%PDF-1.4\n%%EOF\n");
  const reopening = {
    reopeningId: "00000000-0000-4000-8000-000000000005",
    reason: "Still fails after the fix.\n1. Open the cart\n2. Click checkout twice",
    reopenedAt: "2026-10-01T12:00:00Z",
    reopenedBy: "Tess Tester",
    evidence: { attachments: [file(png, "after-fix.png", "image/png"), file(pdf, "steps.pdf", "application/pdf")] },
  };
  const endpoint = `${url}/reports/${report.reportId}/reopenings`;
  expect((await app.inject({ method: "POST", url: endpoint, headers, payload: reopening })).statusCode).toBe(404);
  const incidentId = (await app.inject({ method: "POST", url: `${url}/reports`, headers, payload: report })).json().incidentId;
  const resolution = `${url}/reports/${report.reportId}/resolution`;
  const pr = { organizationId: "org_test", adapterId: "github" as const, kind: "pull-request" as const,
    externalId: "8", url: "https://github.com/acme/website/pull/8", status: "MERGED" };
  const first = await store.createJob(incidentId, "org_test");
  await store.updateJob(first!.id, { state: "complete", providerReferences: [pr] });
  await store.closeIncident("org_test", incidentId, { code: "already-addressed" }, "test:admin");
  expect((await app.inject({ url: resolution, headers })).json().merged).toBe(true);

  expect((await app.inject({ method: "POST", url: endpoint, payload: reopening })).statusCode).toBe(401);
  expect((await app.inject({ method: "POST", url: endpoint, headers, payload: { ...reopening, reason: " " } })).statusCode).toBe(400);
  expect((await app.inject({ method: "POST", url: endpoint, headers, payload: { ...reopening, command: "rm -rf" } })).statusCode).toBe(400);
  const created = await app.inject({ method: "POST", url: endpoint, headers, payload: reopening });
  expect(created.statusCode).toBe(201);
  expect(created.json()).toEqual({ incidentId, reopeningId: reopening.reopeningId, replayed: false });
  const replay = await app.inject({ method: "POST", url: endpoint, headers, payload: reopening });
  expect(replay.statusCode).toBe(200);
  expect(replay.json().replayed).toBe(true);

  const incident = (await store.getIncident(incidentId, "org_test"))!;
  expect(incident.state).toBe("open");
  expect(incident.closure).toBeUndefined();
  expect(incident.timeline[0]!.label).toBe("Bug Reporter report reopened");
  expect(incident.odinReopenings).toHaveLength(1);
  expect(incident.lastSeenAt).toBe(incident.odinReopenings![0]!.receivedAt);
  expect(incident.odinReopenings![0]).toMatchObject({ reportId: report.reportId, reason: reopening.reason, reopenedBy: "Tess Tester", attachmentCount: 2 });
  expect((await store.getIncidentDetail(incidentId, "org_test"))!.manualStart.allowed).toBe(true);
  // The merge from the earlier investigation no longer resolves the reopened report.
  expect((await app.inject({ url: resolution, headers })).json().merged).toBe(false);

  const reopenedArtifact = incident.odinReopenings![0]!.artifactId;
  const files = `/api/incidents/${incidentId}/odin-reports/${reopenedArtifact}/attachments`;
  const listed = await app.inject({ url: files, headers: { "x-test-admin": "yes" } });
  expect(listed.json().attachments.map((item: { filename: string }) => item.filename)).toEqual(["after-fix.png", "steps.pdf"]);
  expect((await app.inject({ url: `${files}/1`, headers: { "x-test-admin": "yes" } })).rawPayload.equals(pdf)).toBe(true);

  await new Promise((resolve) => setTimeout(resolve, 5));
  const second = await store.createJob(incidentId, "org_test");
  expect(second!.id).not.toBe(first!.id);
  await store.updateJob(second!.id, { state: "complete", providerReferences: [{ ...pr, externalId: "9", url: "https://github.com/acme/website/pull/9" }] });
  expect((await app.inject({ url: resolution, headers })).json()).toMatchObject({ merged: true, mergeId: "https://github.com/acme/website/pull/9" });
});
