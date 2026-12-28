import { isUtf8 } from "node:buffer";
import { createHash } from "node:crypto";
import {
  OPERATOR_ATTACHMENT_ARTIFACT_CATEGORY,
  type ArtifactCategory,
  type ArtifactRecord,
  type EmailAttachmentRecord,
} from "@faultline/contracts";
import type { FastifyReply } from "fastify";
import { LONE_SURROGATE, OdinAttachments } from "../odin-ingestion-data.js";
import { detectAttachmentMediaType } from "../operator-attachments.js";
import type { BrokerRouteContext } from "./route-context.js";
import { operatorAttachmentView } from "./incident-intake-routes.js";

type AttachmentSource = "operator" | "email" | "odin" | "run";

interface IncidentAttachmentItem {
  id: string;
  source: AttachmentSource;
  filename: string;
  mediaType: string;
  size: number;
  sha256?: string;
  createdAt?: string;
  uploadedBy?: string;
  jobId?: string;
  category?: ArtifactCategory;
  scanState?: EmailAttachmentRecord["scanState"];
  available: boolean;
  contentUrl?: string;
}

// Email evidence and operator uploads have their own sources; the run list
// carries everything else a station uploaded for the incident's runs.
const NON_RUN_CATEGORIES = new Set<ArtifactCategory>([
  "email-attachment",
  "email-decoded-evidence",
  OPERATOR_ATTACHMENT_ARTIFACT_CATEGORY,
]);
const MAX_OPERATOR_ATTACHMENTS = 500;
const MAX_RUN_ARTIFACTS = 200;
const MAX_RUNS = 50;

/**
 * One listing of every file attached to an incident, whatever its source,
 * with a single content route. Email attachments keep the intake rules:
 * only clean, scanned files are ever served.
 */
export function registerIncidentAttachmentRoutes(
  context: BrokerRouteContext,
): void {
  const {
    app,
    store,
    artifactStorage,
    requirePortalPermission,
    portalOrganization,
  } = context;

  const live = (artifact: ArtifactRecord | undefined): artifact is ArtifactRecord =>
    Boolean(artifact && Date.parse(artifact.expiresAt) > Date.now());

  async function emailAttachmentArtifact(organizationId: string, attachment: EmailAttachmentRecord) {
    if (attachment.scanState !== "clean" || !attachment.artifactId) return undefined;
    const artifact = await store.getArtifact(organizationId, attachment.artifactId);
    return live(artifact)
      && artifact.category === "email-attachment"
      && artifact.operationKey === `email-attachment:${attachment.id}`
      && artifact.sha256 === attachment.sha256
      ? artifact
      : undefined;
  }

  // Bundles the incident's Odin receipts (and their reopenings) own, with
  // the same ownership and integrity checks as the per-report routes.
  async function odinBundles(organizationId: string, incidentId: string) {
    const incident = await store.getIncident(incidentId, organizationId);
    if (!incident) return [];
    const receipts = await store.odin.reports(organizationId, incidentId);
    const artifactIds = [
      ...receipts.map((receipt) => receipt.artifactId),
      ...(incident.odinReopenings ?? [])
        .filter((reopening) => receipts.some((receipt) => receipt.reportId === reopening.reportId))
        .map((reopening) => reopening.artifactId),
    ];
    const bundles: Array<{ artifact: ArtifactRecord; attachments: NonNullable<ReturnType<typeof OdinAttachments.safeParse>["data"]> }> = [];
    for (const artifactId of [...new Set(artifactIds)]) {
      const artifact = await store.getArtifact(organizationId, artifactId);
      if (!live(artifact) || artifact.incidentId !== incidentId
        || artifact.category !== "normalized-event"
        || artifact.contentType !== "application/json") continue;
      const bytes = await artifactStorage.get(artifact.objectKey);
      if (createHash("sha256").update(bytes).digest("hex") !== artifact.sha256) continue;
      let value: unknown;
      try {
        value = (JSON.parse(Buffer.from(bytes).toString("utf8")) as { evidence?: { attachments?: unknown } })
          .evidence?.attachments;
      } catch {
        continue;
      }
      bundles.push({ artifact, attachments: OdinAttachments.safeParse(value ?? []).data ?? [] });
    }
    return bundles;
  }

  async function incidentJobIds(organizationId: string, incidentId: string) {
    const page = await store.listJobs({
      organizationId,
      incidentId,
      page: 1,
      pageSize: MAX_RUNS,
      archived: "include",
      includeUnstarted: true,
      sort: "newest",
    });
    return (page.items as Array<{ id: string }>).map((job) => job.id);
  }

  async function artifactPages(
    organizationId: string,
    filter: { jobId?: string; incidentId?: string; categories?: ArtifactCategory[] },
    maximum: number,
  ) {
    const items: ArtifactRecord[] = [];
    let cursor: string | undefined;
    do {
      const page = await store.listArtifactPage({ organizationId, ...filter, cursor, limit: 100 });
      items.push(...page.items);
      cursor = page.nextCursor;
    } while (cursor && items.length < maximum);
    return { items: items.slice(0, maximum), truncated: Boolean(cursor) || items.length > maximum };
  }

  app.get<{ Params: { id: string } }>("/api/incidents/:id/attachments", {
    preHandler: requirePortalPermission("incidents:view"),
  }, async (request, reply) => {
    const organizationId = portalOrganization(request);
    const incidentId = request.params.id;
    if (!(await store.getIncident(incidentId, organizationId))) {
      return reply.code(404).send({ error: "Incident not found" });
    }
    const contentUrl = (id: string) =>
      `/api/incidents/${encodeURIComponent(incidentId)}/attachments/${encodeURIComponent(id)}/content`;
    const attachments: IncidentAttachmentItem[] = [];

    const operator = await artifactPages(organizationId, {
      incidentId,
      categories: [OPERATOR_ATTACHMENT_ARTIFACT_CATEGORY],
    }, MAX_OPERATOR_ATTACHMENTS);
    for (const artifact of operator.items.filter(live)) {
      const view = operatorAttachmentView(artifact);
      attachments.push({
        id: `operator:${artifact.id}`,
        source: "operator",
        filename: view.filename,
        mediaType: view.mediaType,
        size: view.size,
        sha256: view.sha256,
        createdAt: view.createdAt,
        uploadedBy: view.uploadedBy,
        available: true,
        contentUrl: contentUrl(`operator:${artifact.id}`),
      });
    }

    for (const attachment of await store.getIncidentEmailEvidenceAttachments(organizationId, incidentId) ?? []) {
      const available = Boolean(await emailAttachmentArtifact(organizationId, attachment));
      attachments.push({
        id: `email:${attachment.id}`,
        source: "email",
        filename: attachment.filename,
        mediaType: attachment.detectedMime ?? attachment.declaredMime ?? "application/octet-stream",
        size: attachment.sizeBytes,
        sha256: attachment.sha256,
        createdAt: attachment.createdAt,
        scanState: attachment.scanState,
        available,
        ...(available ? { contentUrl: contentUrl(`email:${attachment.id}`) } : {}),
      });
    }

    for (const bundle of await odinBundles(organizationId, incidentId)) {
      bundle.attachments.forEach((file, index) => {
        const id = `odin:${bundle.artifact.id}:${index}`;
        attachments.push({
          id,
          source: "odin",
          filename: file.filename,
          mediaType: file.mediaType,
          size: file.size,
          sha256: file.sha256,
          createdAt: bundle.artifact.createdAt,
          available: true,
          contentUrl: contentUrl(id),
        });
      });
    }

    let runArtifactsTruncated = false;
    let remaining = MAX_RUN_ARTIFACTS;
    for (const jobId of await incidentJobIds(organizationId, incidentId)) {
      if (remaining <= 0) {
        runArtifactsTruncated = true;
        break;
      }
      const page = await artifactPages(organizationId, { jobId }, remaining);
      const runArtifacts = page.items.filter((artifact) =>
        live(artifact) && !NON_RUN_CATEGORIES.has(artifact.category));
      runArtifactsTruncated ||= page.truncated;
      remaining -= page.items.length;
      for (const artifact of runArtifacts) {
        attachments.push({
          id: `run:${artifact.id}`,
          source: "run",
          filename: `${artifact.category}-${artifact.id}`,
          mediaType: artifact.contentType,
          size: artifact.byteLength,
          sha256: artifact.sha256,
          createdAt: artifact.createdAt,
          jobId: artifact.jobId,
          category: artifact.category,
          available: true,
          contentUrl: contentUrl(`run:${artifact.id}`),
        });
      }
    }

    reply.header("cache-control", "private, no-store");
    return {
      incidentId,
      attachments,
      truncated: {
        operatorAttachments: operator.truncated,
        runArtifacts: runArtifactsTruncated,
      },
    };
  });

  app.get<{ Params: { id: string; attachmentId: string } }>(
    "/api/incidents/:id/attachments/:attachmentId/content",
    { preHandler: requirePortalPermission("artifacts:download") },
    async (request, reply) => {
      const organizationId = portalOrganization(request);
      const incidentId = request.params.id;
      const [source, first, second, ...rest] = request.params.attachmentId.split(":");
      const notFound = () => reply.code(404).send({ error: "Incident attachment not found" });
      if (!first || rest.length) return notFound();

      if (source === "operator" && second === undefined) {
        const artifact = await store.getArtifact(organizationId, first);
        if (!live(artifact)
          || artifact.category !== OPERATOR_ATTACHMENT_ARTIFACT_CATEGORY
          || artifact.incidentId !== incidentId) return notFound();
        const bytes = Buffer.from(await artifactStorage.get(artifact.objectKey));
        if (createHash("sha256").update(bytes).digest("hex") !== artifact.sha256
          || detectAttachmentMediaType(bytes) !== artifact.contentType) {
          return reply.code(409).send({ error: "Attachment integrity check failed" });
        }
        return sendBytes(reply, bytes, artifact.filename ?? artifact.id);
      }

      if (source === "email" && second === undefined) {
        const attachment = (await store.getIncidentEmailEvidenceAttachments(organizationId, incidentId))
          ?.find((candidate) => candidate.id === first);
        if (!attachment) return notFound();
        // Unscanned, infected, or failed scans are never served.
        const artifact = await emailAttachmentArtifact(organizationId, attachment);
        if (!artifact) return reply.code(404).send({ error: "Clean email attachment not found" });
        const bytes = Buffer.from(await artifactStorage.get(artifact.objectKey));
        if (createHash("sha256").update(bytes).digest("hex") !== attachment.sha256) {
          return reply.code(409).send({ error: "Email attachment integrity check failed" });
        }
        return sendBytes(reply, bytes, attachment.filename, attachment.detectedMime ?? attachment.declaredMime);
      }

      if (source === "odin" && second !== undefined && /^\d{1,2}$/u.test(second)) {
        const bundle = (await odinBundles(organizationId, incidentId))
          .find((candidate) => candidate.artifact.id === first);
        const file = bundle?.attachments[Number(second)];
        if (!file) return notFound();
        const bytes = Buffer.from(file.data, "base64");
        if (bytes.byteLength !== file.size
          || createHash("sha256").update(bytes).digest("hex") !== file.sha256) {
          return reply.code(409).send({ error: "Attachment integrity changed." });
        }
        return sendBytes(reply, bytes, file.filename, file.mediaType);
      }

      if (source === "run" && second === undefined) {
        const artifact = await store.getArtifact(organizationId, first);
        if (!live(artifact) || !artifact.jobId || NON_RUN_CATEGORIES.has(artifact.category)) {
          return notFound();
        }
        const job = await store.getJob(artifact.jobId, organizationId);
        if (!job || job.incidentId !== incidentId) return notFound();
        const bytes = Buffer.from(await artifactStorage.get(artifact.objectKey));
        if (createHash("sha256").update(bytes).digest("hex") !== artifact.sha256) {
          return reply.code(409).send({ error: "Artifact integrity check failed" });
        }
        return sendBytes(reply, bytes, `${artifact.category}-${artifact.id}`, artifact.contentType);
      }

      return notFound();
    },
  );
}

// Inert text types a declared label may select once the bytes prove to be
// text; anything else (HTML, SVG, XML) is labelled text/plain.
const TEXT_MEDIA_TYPES = new Set([
  "text/plain",
  "text/x-diff",
  "text/x-patch",
  "text/markdown",
  "text/csv",
  "application/json",
  "application/x-ndjson",
]);

/** UTF-8 without NUL or other C0 controls beyond tab, newline, CR, FF, and ESC. */
function isText(bytes: Buffer): boolean {
  if (!isUtf8(bytes)) return false;
  for (const byte of bytes) {
    if (byte < 0x20 && byte !== 0x09 && byte !== 0x0a && byte !== 0x0d && byte !== 0x0c && byte !== 0x1b) return false;
    if (byte === 0x7f) return false;
  }
  return true;
}

function textMediaType(bytes: Buffer, declared: string | undefined): string | undefined {
  if (!isText(bytes)) return undefined;
  const label = declared?.split(";")[0]?.trim().toLowerCase();
  return `${label && TEXT_MEDIA_TYPES.has(label) ? label : "text/plain"}; charset=utf-8`;
}

/**
 * Images and PDFs are served inline with the type their bytes prove. Bytes
 * that prove to be UTF-8 text keep an inert text type (the declared one when
 * it is on the allowlist) but are still a download; every other file is an
 * opaque download.
 */
function sendBytes(reply: FastifyReply, bytes: Buffer, filename: string, declared?: string) {
  const mediaType = detectAttachmentMediaType(bytes);
  const safeName = filename.replace(LONE_SURROGATE, "\uFFFD");
  return reply
    .type(mediaType ?? textMediaType(bytes, declared) ?? "application/octet-stream")
    .header(
      "content-disposition",
      `${mediaType ? "inline" : "attachment"}; filename="${safeName.replace(/[^\x20-\x7e]|["\\]/gu, "_").slice(0, 240)}"; filename*=UTF-8''${encodeURIComponent(safeName)}`,
    )
    .header("x-content-type-options", "nosniff")
    .header("content-security-policy", "sandbox; default-src 'none'")
    .header("cache-control", "private, no-store")
    .header("content-length", String(bytes.byteLength))
    .send(bytes);
}
