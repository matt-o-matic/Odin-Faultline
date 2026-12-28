import { createHash } from "node:crypto";
import { z } from "zod";
import {
  ObservedErrorSchema,
  OPERATOR_ATTACHMENT_ARTIFACT_CATEGORY,
  SeveritySchema,
  type ArtifactRecord,
} from "@faultline/contracts";
import { createScannerFromEnvironment } from "../email-intake/worker-support.js";
import {
  decodeCanonicalBase64,
  detectAttachmentMediaType,
  OPERATOR_ATTACHMENT_MAX_BYTES,
  operatorAttachmentFilename,
  OperatorAttachmentScanGate,
  type AttachmentScanner,
} from "../operator-attachments.js";
import { ArtifactMetadataError } from "../state-backend-artifacts.js";
import { artifactRetentionDays } from "../t3-retention.js";
import { isTenantQuotaExceededError } from "../tenant-limits.js";
import type { BrokerRouteContext } from "./route-context.js";

// A portal report is one more error source. It names a repository the tenant
// already configured and never carries a path, command, or station choice.
const IncidentCreationRequestSchema = z.object({
  repositorySlug: z.string().regex(/^[\w.-]+\/[\w.-]+$/),
  title: z.string().trim().min(1).max(200)
    .refine((value) => !/[\r\n]/u.test(value), "A title is a single line.")
    .optional(),
  description: z.string().trim().min(1).max(19_000),
  service: z.string().trim().min(1).max(120).optional(),
  severity: SeveritySchema.optional(),
  environment: z.string().trim().min(1).max(80).optional(),
}).strict();

export function operatorAttachmentView(artifact: ArtifactRecord) {
  return {
    id: artifact.id,
    incidentId: artifact.incidentId,
    filename: artifact.filename ?? `${artifact.id}`,
    mediaType: artifact.contentType,
    sha256: artifact.sha256,
    size: artifact.byteLength,
    uploadedBy: artifact.uploadedBy,
    createdAt: artifact.createdAt,
  };
}

/**
 * Portal routes that add operator-reported evidence: a new incident through
 * the normal intake path, and scanned image or PDF attachments. Neither
 * starts an investigation; that remains a separate operator action.
 */
export function registerIncidentIntakeRoutes(
  context: BrokerRouteContext,
  options: { scanner?: AttachmentScanner } = {},
): void {
  const {
    app,
    store,
    artifactStorage,
    broadcast,
    requirePortalMutation,
    portalAuthor,
    portalOrganization,
    safeError,
  } = context;
  const scanGate = new OperatorAttachmentScanGate(
    "scanner" in options ? options.scanner : createScannerFromEnvironment(),
  );

  app.post("/api/incidents", {
    preHandler: requirePortalMutation("incidents:acknowledge"),
  }, async (request, reply) => {
    const parsed = IncidentCreationRequestSchema.safeParse(request.body ?? {});
    if (!parsed.success) {
      return reply.code(400).send({
        error: "Invalid incident report",
        issues: parsed.error.issues,
      });
    }
    const organizationId = portalOrganization(request);
    const actor = portalAuthor(request);
    const repository = (await store.getRepositoryDesiredState(organizationId))
      .configuration.repositories.find((candidate) =>
        candidate.slug === parsed.data.repositorySlug);
    if (!repository) {
      return reply.code(400).send({
        error: `Repository ${parsed.data.repositorySlug} is not configured.`,
        code: "repository-not-configured",
      });
    }
    const { title, description } = parsed.data;
    // recordError applies fingerprint grouping, suppression, triage and the
    // pending-triage quota exactly as for monitored errors.
    const result = await store.recordError(ObservedErrorSchema.parse({
      organizationId,
      source: "manual",
      service: parsed.data.service
        ?? repository.associations.services[0]
        ?? repository.slug.split("/")[1],
      // An operator reports live problems; production keeps triage and
      // manual investigation eligible unless the report says otherwise.
      environment: parsed.data.environment ?? "production",
      severity: parsed.data.severity ?? "error",
      message: title ? `${title}\n\n${description}` : description,
      occurredAt: new Date().toISOString(),
      repository: {
        slug: repository.slug,
        ...(repository.defaultBranch ? { defaultBranch: repository.defaultBranch } : {}),
      },
      attributes: { ingestion: "portal", reportedBy: actor },
    }));
    await store.recordAudit({
      organizationId,
      actor,
      action: "incident.report",
      targetType: "incident",
      targetId: result.incident.id,
      reason: result.created
        ? "Incident reported from the portal."
        : "Portal report grouped into an existing incident.",
      outcome: "succeeded",
      correlationId: result.incident.correlationId,
    });
    broadcast(result.created ? "incident.created" : "incident.updated", result.incident);
    return reply.code(result.created ? 201 : 200).send({
      incident: result.incident,
      created: result.created,
      groupedIntoExisting: !result.created,
      suppressed: Boolean(result.suppressedBy),
      triageQueued: Boolean(result.triageTask),
    });
  });

  app.post<{ Params: { id: string } }>("/api/incidents/:id/attachments", {
    // 20 MiB of canonical base64 plus the JSON envelope.
    bodyLimit: 28 * 1024 * 1024,
    preHandler: requirePortalMutation("incidents:acknowledge"),
  }, async (request, reply) => {
    const body = request.body;
    if (!body || typeof body !== "object" || Array.isArray(body)
      || Object.keys(body).some((key) => key !== "filename" && key !== "contentBase64")) {
      return reply.code(400).send({ error: "filename and contentBase64 are required" });
    }
    const input = body as { filename?: unknown; contentBase64?: unknown };
    const filename = operatorAttachmentFilename(input.filename);
    if (!filename) {
      return reply.code(400).send({
        error: "A filename up to 240 characters without path separators is required",
      });
    }
    if (typeof input.contentBase64 === "string"
      && input.contentBase64.length > Math.ceil(OPERATOR_ATTACHMENT_MAX_BYTES / 3) * 4) {
      return reply.code(413).send({ error: "Attachments are limited to 20 MiB" });
    }
    const bytes = decodeCanonicalBase64(input.contentBase64);
    if (!bytes?.byteLength) {
      return reply.code(400).send({ error: "contentBase64 must be non-empty canonical base64" });
    }
    if (bytes.byteLength > OPERATOR_ATTACHMENT_MAX_BYTES) {
      return reply.code(413).send({ error: "Attachments are limited to 20 MiB" });
    }
    const organizationId = portalOrganization(request);
    const actor = portalAuthor(request);
    const incident = await store.getIncident(request.params.id, organizationId);
    if (!incident) return reply.code(404).send({ error: "Incident not found" });
    const mediaType = detectAttachmentMediaType(bytes);
    if (!mediaType) {
      return reply.code(415).send({
        error: "Only PNG, JPEG, GIF, WebP images and PDF documents can be attached",
      });
    }
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    // The same file attached twice to one incident is one attachment.
    const operationKey = `operator-attachment:${incident.id}:${sha256}`;
    const existing = await store.getArtifactByOperationKey(organizationId, operationKey);
    if (existing?.category === OPERATOR_ATTACHMENT_ARTIFACT_CATEGORY
      && existing.incidentId === incident.id) {
      return reply.code(200).send({
        attachment: operatorAttachmentView(existing),
        duplicate: true,
      });
    }
    const scan = await scanGate.scan(bytes);
    if (scan.state === "unavailable") {
      request.log.warn({ organizationId, reason: scan.reason }, "Operator attachment blocked: scanner unavailable");
      return reply.header("retry-after", "60").code(503).send({
        error: "Malware scanning is unavailable, so the attachment was not accepted. Try again later.",
        code: "attachment-scanner-unavailable",
      });
    }
    if (scan.state === "infected") {
      await store.recordAudit({
        organizationId,
        actor,
        action: "incident.attachment.add",
        targetType: "incident",
        targetId: incident.id,
        reason: `Rejected ${mediaType} attachment: malware scanner reported ${scan.signature.slice(0, 200)}.`,
        outcome: "rejected",
      });
      return reply.code(422).send({
        error: "The malware scanner rejected this file",
        code: "attachment-infected",
      });
    }
    let stored: { objectKey: string } | undefined;
    try {
      const desiredState = await store.getRepositoryDesiredState(organizationId);
      const expiresAt = new Date(Date.now() + artifactRetentionDays(
        OPERATOR_ATTACHMENT_ARTIFACT_CATEGORY,
        desiredState.configuration.retention.detailedDays,
      ) * 86_400_000).toISOString();
      stored = await artifactStorage.put(organizationId, bytes, mediaType);
      const artifact = await store.createArtifact({
        organizationId,
        actor,
        category: OPERATOR_ATTACHMENT_ARTIFACT_CATEGORY,
        operationKey,
        objectKey: stored.objectKey,
        contentType: mediaType,
        byteLength: bytes.byteLength,
        sha256,
        incidentId: incident.id,
        expiresAt,
        filename,
        uploadedBy: actor,
      });
      if (artifact.objectKey !== stored.objectKey) {
        await artifactStorage.delete(stored.objectKey).catch(() => undefined);
      }
      await store.recordAudit({
        organizationId,
        actor,
        action: "incident.attachment.add",
        targetType: "incident",
        targetId: incident.id,
        reason: `Attached ${mediaType} (${bytes.byteLength} bytes) as ${artifact.id}.`,
        outcome: "succeeded",
      });
      return reply.code(201).send({
        attachment: operatorAttachmentView(artifact),
        duplicate: artifact.objectKey !== stored.objectKey,
      });
    } catch (error) {
      if (stored) await artifactStorage.delete(stored.objectKey).catch(() => undefined);
      if (isTenantQuotaExceededError(error)) throw error;
      if (error instanceof ArtifactMetadataError) {
        return reply.code(error.statusCode).send({
          error: safeError(error, "Attachment metadata was rejected"),
        });
      }
      throw error;
    }
  });
}
