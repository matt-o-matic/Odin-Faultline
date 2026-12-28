import { createHash } from "node:crypto";
import { DEFAULT_ORGANIZATION_ID } from "@faultline/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AttachmentScanner } from "../operator-attachments.js";
import {
  observedError,
  OTHER_ORGANIZATION_ID,
  pngBytes,
  portalHeaders,
  portalRouteHarness,
} from "../portal-route-test-fixtures.js";
import { registerIncidentIntakeRoutes } from "./incident-intake-routes.js";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  await Promise.all(cleanups.splice(0).map((cleanup) => cleanup()));
});

function cleanScanner(): AttachmentScanner & { scan: ReturnType<typeof vi.fn> } {
  return {
    readiness: vi.fn(async () => ({ state: "clean" as const, signature: "ClamAV test" })),
    scan: vi.fn(async () => ({ state: "clean" as const })),
  };
}

async function harness(...scanner: [AttachmentScanner | undefined] | []) {
  const result = await portalRouteHarness((context) =>
    registerIncidentIntakeRoutes(context, { scanner: scanner.length ? scanner[0] : cleanScanner() }));
  cleanups.push(result.close);
  return result;
}

let keyCounter = 0;
const key = () => `test-key-${++keyCounter}-${Date.now()}`;

describe("POST /api/incidents", () => {
  it("refuses viewers and unconfigured repositories, and validates the body", async () => {
    const { app, store } = await harness();
    const viewer = await app.inject({
      method: "POST",
      url: "/api/incidents",
      headers: portalHeaders("viewer", { "idempotency-key": key() }),
      payload: { repositorySlug: "acme/payments", description: "Checkout is down" },
    });
    expect(viewer.statusCode).toBe(403);

    const unknown = await app.inject({
      method: "POST",
      url: "/api/incidents",
      headers: portalHeaders("operator", { "idempotency-key": key() }),
      payload: { repositorySlug: "acme/unknown", description: "Checkout is down" },
    });
    expect(unknown.statusCode).toBe(400);
    expect(unknown.json()).toMatchObject({ code: "repository-not-configured" });

    for (const payload of [
      { repositorySlug: "acme/payments" },
      { repositorySlug: "acme/payments", description: "x", command: ["npm", "test"] },
      { repositorySlug: "/tmp/repo", description: "Checkout is down" },
      { repositorySlug: "acme/payments", description: "x", title: "two\nlines" },
      { repositorySlug: "acme/payments", description: "x", severity: "fatal" },
    ]) {
      const invalid = await app.inject({
        method: "POST",
        url: "/api/incidents",
        headers: portalHeaders("operator", { "idempotency-key": key() }),
        payload,
      });
      expect(invalid.statusCode, JSON.stringify(payload)).toBe(400);
    }

    const missingKey = await app.inject({
      method: "POST",
      url: "/api/incidents",
      headers: portalHeaders("operator"),
      payload: { repositorySlug: "acme/payments", description: "Checkout is down" },
    });
    expect(missingKey.statusCode).toBe(400);
    expect((await store.listAudits(DEFAULT_ORGANIZATION_ID))
      .filter((audit) => audit.action === "incident.report")).toHaveLength(0);
  });

  it("records through the normal intake path, dedupes, audits, and replays idempotently", async () => {
    const { app, store, broadcast } = await harness();
    // An error already observed by a monitor for the same service.
    const monitored = await store.recordError(observedError({ message: "Settlement timed out" }));

    const idempotencyKey = key();
    const request = {
      method: "POST" as const,
      url: "/api/incidents",
      headers: portalHeaders("operator", { "idempotency-key": idempotencyKey, "x-test-user": "oidc:matt" }),
      payload: { repositorySlug: "acme/payments", description: "Settlement timed out" },
    };
    const grouped = await app.inject(request);
    expect(grouped.statusCode).toBe(200);
    expect(grouped.json()).toMatchObject({
      created: false,
      groupedIntoExisting: true,
      incident: { id: monitored.incident.id, occurrences: 2 },
    });

    const replay = await app.inject(request);
    expect(replay.statusCode).toBe(200);
    expect(replay.json()).toEqual(grouped.json());
    expect((await store.getIncident(monitored.incident.id, DEFAULT_ORGANIZATION_ID))?.occurrences).toBe(2);

    const conflicting = await app.inject({
      ...request,
      payload: { ...request.payload, description: "A different report" },
    });
    expect(conflicting.statusCode).toBe(409);

    const created = await app.inject({
      method: "POST",
      url: "/api/incidents",
      headers: portalHeaders("operator", { "idempotency-key": key(), "x-test-user": "oidc:matt" }),
      payload: {
        repositorySlug: "acme/payments",
        title: "Refund button does nothing",
        description: "Clicking refund on an order shows no error and no refund.",
        severity: "critical",
      },
    });
    expect(created.statusCode).toBe(201);
    const body = created.json();
    expect(body).toMatchObject({
      created: true,
      groupedIntoExisting: false,
      triageQueued: true,
      incident: {
        title: "Refund button does nothing",
        severity: "critical",
        error: {
          source: "manual",
          service: "payments",
          environment: "production",
          repository: { slug: "acme/payments", defaultBranch: "main" },
          attributes: { ingestion: "portal", reportedBy: "oidc:matt" },
        },
      },
    });
    expect((await store.getIncidentDetail(body.incident.id, DEFAULT_ORGANIZATION_ID))?.investigation)
      .toBeUndefined();
    expect(broadcast).toHaveBeenCalledWith("incident.created", expect.objectContaining({ id: body.incident.id }));

    const audits = (await store.listAudits(DEFAULT_ORGANIZATION_ID))
      .filter((audit) => audit.action === "incident.report");
    expect(audits).toHaveLength(2);
    expect(audits.every((audit) => audit.actor === "oidc:matt")).toBe(true);
  });
});

describe("POST /api/incidents/:id/attachments", () => {
  async function incident(store: Awaited<ReturnType<typeof harness>>["store"]) {
    return (await store.recordError(observedError())).incident;
  }

  it("stores a scanned image as an operator attachment and replays idempotently", async () => {
    const scanner = cleanScanner();
    const { app, store, artifactStorage } = await harness(scanner);
    const target = await incident(store);
    const bytes = pngBytes(256);
    const idempotencyKey = key();
    const request = {
      method: "POST" as const,
      url: `/api/incidents/${target.id}/attachments`,
      headers: portalHeaders("operator", { "idempotency-key": idempotencyKey, "x-test-user": "oidc:matt" }),
      payload: { filename: "checkout screenshot.png", contentBase64: bytes.toString("base64") },
    };
    const response = await app.inject(request);
    expect(response.statusCode).toBe(201);
    const attachment = response.json().attachment;
    expect(attachment).toMatchObject({
      incidentId: target.id,
      filename: "checkout screenshot.png",
      mediaType: "image/png",
      size: 256,
      sha256: createHash("sha256").update(bytes).digest("hex"),
      uploadedBy: "oidc:matt",
    });
    const artifact = await store.getArtifact(DEFAULT_ORGANIZATION_ID, attachment.id);
    expect(artifact).toMatchObject({
      category: "operator-attachment",
      incidentId: target.id,
      filename: "checkout screenshot.png",
      uploadedBy: "oidc:matt",
      contentType: "image/png",
    });
    expect(Buffer.from(await artifactStorage.get(artifact!.objectKey))).toEqual(bytes);
    expect((await store.listAudits(DEFAULT_ORGANIZATION_ID)).some((audit) =>
      audit.action === "incident.attachment.add" && audit.actor === "oidc:matt" && audit.outcome === "succeeded"))
      .toBe(true);

    const replay = await app.inject(request);
    expect(replay.statusCode).toBe(201);
    expect(replay.json()).toEqual(response.json());
    expect(scanner.scan).toHaveBeenCalledTimes(1);

    // The same bytes under a new key add nothing new.
    const again = await app.inject({
      ...request,
      headers: portalHeaders("operator", { "idempotency-key": key() }),
    });
    expect(again.statusCode).toBe(200);
    expect(again.json()).toMatchObject({ duplicate: true, attachment: { id: attachment.id } });
    expect(artifactStorage.objects.size).toBe(1);
  });

  it("rejects viewers, other tenants, wrong types, oversize files and unsafe names", async () => {
    const { app, store, artifactStorage } = await harness();
    const target = await incident(store);
    const send = (payload: unknown, role: "viewer" | "operator" = "operator", extra: Record<string, string> = {}) =>
      app.inject({
        method: "POST",
        url: `/api/incidents/${target.id}/attachments`,
        headers: portalHeaders(role, { "idempotency-key": key(), ...extra }),
        payload: payload as Record<string, unknown>,
      });
    const png = pngBytes().toString("base64");
    expect((await send({ filename: "a.png", contentBase64: png }, "viewer")).statusCode).toBe(403);
    expect((await send({ filename: "a.png", contentBase64: png }, "operator", {
      "x-test-organization": OTHER_ORGANIZATION_ID,
    })).statusCode).toBe(404);
    expect((await send({ filename: "notes.png", contentBase64: Buffer.from("plain text, not an image").toString("base64") })).statusCode).toBe(415);
    expect((await send({ filename: "page.html", contentBase64: Buffer.from("<html><script>").toString("base64") })).statusCode).toBe(415);
    expect((await send({ filename: "../etc/passwd.png", contentBase64: png })).statusCode).toBe(400);
    expect((await send({ filename: "a.png", contentBase64: "not base64!" })).statusCode).toBe(400);
    expect((await send({ filename: "a.png", contentBase64: png, path: "/tmp/a.png" })).statusCode).toBe(400);
    const oversize = pngBytes(20 * 1024 * 1024 + 1).toString("base64");
    expect((await send({ filename: "big.png", contentBase64: oversize })).statusCode).toBe(413);
    const pdf = Buffer.concat([Buffer.from("%PDF-1.7\n"), Buffer.alloc(32, 1)]);
    expect((await send({ filename: "report.pdf", contentBase64: pdf.toString("base64") })).statusCode).toBe(201);
    expect(artifactStorage.objects.size).toBe(1);
  });

  it("blocks the upload when the scanner is missing, not ready, or finds malware", async () => {
    const upload = async (scanner: AttachmentScanner | undefined) => {
      const { app, store, artifactStorage } = await harness(scanner);
      const target = await incident(store);
      const response = await app.inject({
        method: "POST",
        url: `/api/incidents/${target.id}/attachments`,
        headers: portalHeaders("operator", { "idempotency-key": key() }),
        payload: { filename: "a.png", contentBase64: pngBytes().toString("base64") },
      });
      return { response, store, artifactStorage };
    };
    const missing = await upload(undefined);
    expect(missing.response.statusCode).toBe(503);
    expect(missing.response.json()).toMatchObject({ code: "attachment-scanner-unavailable" });
    expect(missing.artifactStorage.objects.size).toBe(0);

    const stale = await upload({
      readiness: async () => ({ state: "failed", reason: "signatures-stale" }),
      scan: async () => ({ state: "clean" }),
    });
    expect(stale.response.statusCode).toBe(503);

    const down = await upload({
      readiness: async () => ({ state: "clean" }),
      scan: async () => ({ state: "failed", reason: "daemon-unavailable" }),
    });
    expect(down.response.statusCode).toBe(503);
    expect(down.artifactStorage.objects.size).toBe(0);

    const infected = await upload({
      readiness: async () => ({ state: "clean" }),
      scan: async () => ({ state: "infected", signature: "Eicar-Test-Signature" }),
    });
    expect(infected.response.statusCode).toBe(422);
    expect(infected.artifactStorage.objects.size).toBe(0);
    expect((await infected.store.listAudits(DEFAULT_ORGANIZATION_ID)).some((audit) =>
      audit.action === "incident.attachment.add" && audit.outcome === "rejected")).toBe(true);
  });
});
