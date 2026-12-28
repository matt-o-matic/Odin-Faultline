import { createHash, randomUUID } from "node:crypto";
import {
  DEFAULT_ORGANIZATION_ID,
  type EmailAttachmentRecord,
} from "@faultline/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  observedError,
  OTHER_ORGANIZATION_ID,
  pngBytes,
  portalHeaders,
  portalRouteHarness,
} from "../portal-route-test-fixtures.js";
import { registerIncidentAttachmentRoutes } from "./incident-attachment-routes.js";
import { registerIncidentIntakeRoutes } from "./incident-intake-routes.js";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(cleanups.splice(0).map((cleanup) => cleanup()));
});

async function harness() {
  const result = await portalRouteHarness((context) => {
    registerIncidentIntakeRoutes(context, {
      scanner: {
        readiness: async () => ({ state: "clean" }),
        scan: async () => ({ state: "clean" }),
      },
    });
    registerIncidentAttachmentRoutes(context);
  });
  cleanups.push(result.close);
  return result;
}

describe("incident attachments", () => {
  it("lists operator uploads and run artifacts and serves bytes with the proven type", async () => {
    const { app, store, artifactStorage } = await harness();
    const incident = (await store.recordError(observedError())).incident;
    const image = pngBytes(128);
    const uploaded = await app.inject({
      method: "POST",
      url: `/api/incidents/${incident.id}/attachments`,
      headers: portalHeaders("operator", { "idempotency-key": `key-${randomUUID()}` }),
      payload: { filename: "screen.png", contentBase64: image.toString("base64") },
    });
    expect(uploaded.statusCode).toBe(201);
    const job = await store.createJob(incident.id, DEFAULT_ORGANIZATION_ID);
    const log = Buffer.from("TypeError: settlement\n");
    const stored = await artifactStorage.put(DEFAULT_ORGANIZATION_ID, log, "text/plain");
    const runArtifact = await store.createArtifact({
      organizationId: DEFAULT_ORGANIZATION_ID,
      actor: "dev_test",
      category: "raw-log",
      objectKey: stored.objectKey,
      contentType: "text/plain",
      byteLength: stored.byteLength,
      sha256: stored.sha256,
      jobId: job!.id,
      incidentId: incident.id,
      expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
    });

    // Viewers may list but not download.
    const listed = await app.inject({
      method: "GET",
      url: `/api/incidents/${incident.id}/attachments`,
      headers: portalHeaders("viewer"),
    });
    expect(listed.statusCode).toBe(200);
    const attachments = listed.json().attachments as Array<Record<string, unknown>>;
    expect(attachments).toEqual(expect.arrayContaining([
      expect.objectContaining({
        id: `operator:${uploaded.json().attachment.id}`,
        source: "operator",
        filename: "screen.png",
        mediaType: "image/png",
        size: 128,
        uploadedBy: "oidc:test:operator",
        available: true,
      }),
      expect.objectContaining({
        id: `run:${runArtifact.id}`,
        source: "run",
        jobId: job!.id,
        category: "raw-log",
      }),
    ]));
    expect(attachments).toHaveLength(2);

    const imageUrl = attachments.find((item) => item.source === "operator")!.contentUrl as string;
    expect((await app.inject({ method: "GET", url: imageUrl, headers: portalHeaders("viewer") })).statusCode)
      .toBe(403);
    const content = await app.inject({ method: "GET", url: imageUrl, headers: portalHeaders("operator") });
    expect(content.statusCode).toBe(200);
    expect(content.headers["content-type"]).toBe("image/png");
    expect(content.headers["x-content-type-options"]).toBe("nosniff");
    expect(content.rawPayload).toEqual(image);

    const logContent = await app.inject({
      method: "GET",
      url: `/api/incidents/${incident.id}/attachments/run:${runArtifact.id}/content`,
      headers: portalHeaders("operator"),
    });
    expect(logContent.statusCode).toBe(200);
    expect(logContent.headers["content-type"]).toBe("text/plain; charset=utf-8");
    expect(logContent.headers["content-disposition"]).toMatch(/^attachment;/u);
    expect(logContent.rawPayload).toEqual(log);

    // Proven text keeps an allowlisted declared type and is still a download;
    // a renderable declared type is never echoed, and binary stays opaque.
    const served = async (bytes: Buffer, contentType: string) => {
      const object = await artifactStorage.put(DEFAULT_ORGANIZATION_ID, bytes, contentType);
      const artifact = await store.createArtifact({
        organizationId: DEFAULT_ORGANIZATION_ID,
        actor: "dev_test",
        category: "patch",
        objectKey: object.objectKey,
        contentType,
        byteLength: object.byteLength,
        sha256: object.sha256,
        jobId: job!.id,
        incidentId: incident.id,
        expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
      });
      const response = await app.inject({
        method: "GET",
        url: `/api/incidents/${incident.id}/attachments/run:${artifact.id}/content`,
        headers: portalHeaders("operator"),
      });
      expect(response.statusCode).toBe(200);
      expect(response.headers["content-disposition"]).toMatch(/^attachment;/u);
      expect(response.headers["content-security-policy"]).toBe("sandbox; default-src 'none'");
      return response.headers["content-type"];
    };
    expect(await served(Buffer.from("--- a/x\n+++ b/x\n"), "text/x-diff")).toBe("text/x-diff; charset=utf-8");
    expect(await served(Buffer.from('{"files":[]}'), "application/json")).toBe("application/json; charset=utf-8");
    expect(await served(Buffer.from("<script>alert(1)</script>"), "text/html")).toBe("text/plain; charset=utf-8");
    expect(await served(Buffer.from([0x68, 0x69, 0x00]), "text/plain")).toBe("application/octet-stream");
    expect(await served(Buffer.from([0xc3, 0x28]), "text/x-diff")).toBe("application/octet-stream");

    // Another tenant never sees the incident or its files.
    const otherTenant = portalHeaders("tenant-admin", { "x-test-organization": OTHER_ORGANIZATION_ID });
    expect((await app.inject({ method: "GET", url: `/api/incidents/${incident.id}/attachments`, headers: otherTenant })).statusCode)
      .toBe(404);
    expect((await app.inject({ method: "GET", url: imageUrl, headers: otherTenant })).statusCode).toBe(404);
    // An attachment is only served under the incident that owns it.
    const sibling = (await store.recordError(observedError({ message: "Another failure" }))).incident;
    expect((await app.inject({
      method: "GET",
      url: imageUrl.replace(incident.id, sibling.id),
      headers: portalHeaders("operator"),
    })).statusCode).toBe(404);
  });

  it("serves only clean email attachments, as the intake routes do", async () => {
    const { app, store, artifactStorage } = await harness();
    const incident = (await store.recordError(observedError())).incident;
    const clean = pngBytes(96);
    const stored = await artifactStorage.put(DEFAULT_ORGANIZATION_ID, clean, "image/png");
    const sha256 = createHash("sha256").update(clean).digest("hex");
    const attachmentId = "email_attachment_clean01";
    const artifact = await store.createArtifact({
      organizationId: DEFAULT_ORGANIZATION_ID,
      actor: "email-ingestion-worker",
      category: "email-attachment",
      operationKey: `email-attachment:${attachmentId}`,
      objectKey: stored.objectKey,
      contentType: "image/png",
      byteLength: clean.byteLength,
      sha256,
      expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
    });
    const record = (overrides: Partial<EmailAttachmentRecord>) => ({
      id: attachmentId,
      organizationId: DEFAULT_ORGANIZATION_ID,
      filename: "photo.png",
      sizeBytes: clean.byteLength,
      sha256,
      scanState: "clean",
      artifactId: artifact.id,
      createdAt: new Date().toISOString(),
      ...overrides,
    }) as EmailAttachmentRecord;
    const evidence = vi.spyOn(store, "getIncidentEmailEvidenceAttachments");
    const url = `/api/incidents/${incident.id}/attachments/email:${attachmentId}/content`;

    for (const scanState of ["quarantined", "scanning", "infected", "failed"] as const) {
      evidence.mockResolvedValue([record({ scanState })]);
      const listed = await app.inject({ method: "GET", url: `/api/incidents/${incident.id}/attachments`, headers: portalHeaders("operator") });
      expect(listed.json().attachments).toEqual([
        expect.objectContaining({ id: `email:${attachmentId}`, scanState, available: false }),
      ]);
      expect((await app.inject({ method: "GET", url, headers: portalHeaders("operator") })).statusCode).toBe(404);
    }

    evidence.mockResolvedValue([record({})]);
    const served = await app.inject({ method: "GET", url, headers: portalHeaders("operator") });
    expect(served.statusCode).toBe(200);
    expect(served.headers["content-type"]).toBe("image/png");
    expect(served.rawPayload).toEqual(clean);
  });

  it("lists and serves Bug Reporter files from the report bundle", async () => {
    const { app, store, artifactStorage } = await harness();
    const mapping = {
      label: "Payments",
      odinTenantId: randomUUID(),
      odinProjectId: randomUUID(),
      repositorySlug: "acme/payments",
      reporterOrigin: "https://bugs.example.com",
      enabled: true,
    };
    const created = await store.odin.save(DEFAULT_ORGANIZATION_ID, "test:admin", mapping);
    const source = (await store.odin.authenticate(DEFAULT_ORGANIZATION_ID, created.source.id, created.token!))!;
    const image = pngBytes(80);
    const bundle = Buffer.from(JSON.stringify({
      evidence: {
        attachments: [{
          filename: "repro.png",
          mediaType: "image/png",
          size: image.byteLength,
          sha256: createHash("sha256").update(image).digest("hex"),
          data: image.toString("base64"),
        }],
      },
    }));
    const stored = await artifactStorage.put(DEFAULT_ORGANIZATION_ID, bundle, "application/json");
    const ingested = await store.odin.ingest(source, {
      odinTenantId: mapping.odinTenantId,
      odinProjectId: mapping.odinProjectId,
      reportId: "report-1",
      description: "Checkout spinner never stops",
      reportUrl: "https://bugs.example.com/?reportId=report-1",
      capturedAt: new Date().toISOString(),
      priority: "Normal",
      evidence: {},
    }, {
      id: `art_${randomUUID()}`,
      organizationId: DEFAULT_ORGANIZATION_ID,
      category: "normalized-event",
      objectKey: stored.objectKey,
      byteLength: stored.byteLength,
      sha256: stored.sha256,
      contentType: "application/json",
      createdAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
    });
    const incidentId = ingested.receipt.incidentId;
    const listed = await app.inject({ method: "GET", url: `/api/incidents/${incidentId}/attachments`, headers: portalHeaders("viewer") });
    expect(listed.json().attachments).toEqual([
      expect.objectContaining({
        id: `odin:${ingested.receipt.artifactId}:0`,
        source: "odin",
        filename: "repro.png",
        mediaType: "image/png",
        available: true,
      }),
    ]);
    const served = await app.inject({
      method: "GET",
      url: listed.json().attachments[0].contentUrl,
      headers: portalHeaders("operator"),
    });
    expect(served.statusCode).toBe(200);
    expect(served.headers["content-type"]).toBe("image/png");
    expect(served.rawPayload).toEqual(image);
    expect((await app.inject({
      method: "GET",
      url: `/api/incidents/${incidentId}/attachments/odin:${ingested.receipt.artifactId}:1/content`,
      headers: portalHeaders("operator"),
    })).statusCode).toBe(404);
  });
});
