import { createHash } from "node:crypto";
import type { EmailAttachmentRecord } from "@faultline/contracts";
import type { FastifyReply } from "fastify";
import type { BrokerData } from "../store-data.js";
import { emailSourceLinks } from "../email-source-links.js";
import type { BrokerRouteContext } from "./route-context.js";

export function registerEmailIncidentAttachmentRoutes(
  context: BrokerRouteContext,
): void {
  const {
    app,
    store,
    requirePortalPermission,
    portalOrganization,
    artifactStorage,
  } = context;

  const sendContent = async (
    organizationId: string,
    attachment: EmailAttachmentRecord,
    preview: boolean,
    reply: FastifyReply,
  ) => {
    if (attachment.scanState !== "clean" || !attachment.artifactId)
      return reply.code(404).send({ error: "Clean email attachment not found" });
    const artifact = await store.getArtifact(organizationId, attachment.artifactId);
    if (
      !artifact
      || artifact.category !== "email-attachment"
      || artifact.operationKey !== `email-attachment:${attachment.id}`
      || artifact.sha256 !== attachment.sha256
      || Date.parse(artifact.expiresAt) <= Date.now()
    ) return reply.code(404).send({ error: "Email attachment artifact is unavailable" });
    const bytes = await artifactStorage.get(artifact.objectKey);
    if (createHash("sha256").update(bytes).digest("hex") !== attachment.sha256)
      return reply.code(409).send({ error: "Email attachment integrity check failed" });
    if (!preview) {
      return reply
        .type(artifact.contentType)
        .header("content-disposition", `attachment; filename="${safeDownloadName(attachment.filename)}"`)
        .header("x-content-type-options", "nosniff")
        .header("content-security-policy", "sandbox")
        .header("cache-control", "private, no-store")
        .send(Buffer.from(bytes));
    }
    const mime = attachment.detectedMime ?? attachment.declaredMime ?? artifact.contentType;
    const safeInline = /^(?:image\/(?:png|jpeg|gif|webp)|application\/pdf|text\/(?:plain|markdown|csv)|application\/json)$/iu.test(mime);
    if (safeInline) {
      return reply
        .type(mime)
        .header("content-disposition", `inline; filename="${safeDownloadName(attachment.filename)}"`)
        .header("x-content-type-options", "nosniff")
        .header("content-security-policy", "sandbox; default-src 'none'; img-src 'self' data:")
        .header("cache-control", "private, no-store")
        .send(Buffer.from(bytes));
    }
    if (attachment.decodedArtifactId) {
      const decoded = await store.getArtifact(organizationId, attachment.decodedArtifactId);
      if (
        decoded
        && decoded.category === "email-decoded-evidence"
        && decoded.operationKey === `email-decoded:${attachment.id}`
        && Date.parse(decoded.expiresAt) > Date.now()
      ) {
        return reply
          .type("text/plain; charset=utf-8")
          .header("content-disposition", `inline; filename="${safeDownloadName(attachment.filename)}.txt"`)
          .header("x-content-type-options", "nosniff")
          .header("content-security-policy", "sandbox; default-src 'none'")
          .header("cache-control", "private, no-store")
          .send(Buffer.from(await artifactStorage.get(decoded.objectKey)));
      }
    }
    return reply.code(415).send({ error: "This attachment does not have a safe preview" });
  };

  app.get<{ Params: { id: string } }>(
    "/api/email-ingestion/attachments/:id",
    { preHandler: requirePortalPermission("email-intake:manage") },
    async (request, reply) => {
      const organizationId = portalOrganization(request);
      const data = (await store.backend.read({
        organizationId,
        collections: ["emailAttachments", "emailIntakes"],
      })) as BrokerData;
      const attachment = data.emailAttachments.find((candidate) =>
        candidate.organizationId === organizationId
        && candidate.id === request.params.id);
      if (!attachment || attachment.scanState !== "clean" || !attachment.artifactId)
        return reply.code(404).send({ error: "Clean email attachment not found" });
      const intake = data.emailIntakes.find((candidate) =>
        candidate.organizationId === organizationId
        && candidate.attachmentIds.includes(attachment.id));
      if (!intake)
        return reply.code(404).send({ error: "Email attachment ownership could not be verified" });
      return sendContent(
        organizationId,
        attachment,
        (request.query as { preview?: string }).preview === "1",
        reply,
      );
    },
  );

  // The message an email incident came from, for the Evidence tab. Same
  // ownership checks as attachments; no mailbox credentials or body.
  app.get<{ Params: { incidentId: string } }>(
    "/api/email-ingestion/incidents/:incidentId/email",
    { preHandler: requirePortalPermission("incidents:view") },
    async (request, reply) => {
      const source = await store.getIncidentEmailSource(
        portalOrganization(request),
        request.params.incidentId,
      );
      if (!source)
        return reply.code(404).send({ error: "Email incident evidence not found" });
      return {
        ...source,
        links: emailSourceLinks({
          intakeId: source.intakeId,
          adapterId: source.adapterId,
          providerMessageId: source.providerMessageId,
        }),
      };
    },
  );

  app.get<{ Params: { incidentId: string } }>(
    "/api/email-ingestion/incidents/:incidentId/attachments",
    { preHandler: requirePortalPermission("incidents:view") },
    async (request, reply) => {
      const organizationId = portalOrganization(request);
      const attachments = await store.getIncidentEmailEvidenceAttachments(
        organizationId,
        request.params.incidentId,
      );
      if (!attachments)
        return reply.code(404).send({ error: "Email incident evidence not found" });
      return {
        attachments: await Promise.all(attachments.map(async (attachment) => {
          const artifact = attachment.artifactId
            ? await store.getArtifact(organizationId, attachment.artifactId)
            : undefined;
          const available = Boolean(
            artifact
            && artifact.category === "email-attachment"
            && artifact.operationKey === `email-attachment:${attachment.id}`
            && artifact.sha256 === attachment.sha256
            && Date.parse(artifact.expiresAt) > Date.now(),
          );
          const mime = attachment.detectedMime
            ?? attachment.declaredMime
            ?? artifact?.contentType
            ?? "application/octet-stream";
          return {
            id: attachment.id,
            filename: attachment.filename,
            declaredMime: attachment.declaredMime,
            detectedMime: attachment.detectedMime,
            sizeBytes: attachment.sizeBytes,
            scanState: attachment.scanState,
            decodeState: attachment.decodeState,
            relevance: attachment.operatorRelevance ?? attachment.relevance,
            previewAvailable: available && Boolean(
              attachment.decodedArtifactId
              || /^(?:image\/(?:png|jpeg|gif|webp)|application\/pdf|text\/(?:plain|markdown|csv)|application\/json)$/iu.test(mime),
            ),
            downloadAvailable: available,
          };
        })),
      };
    },
  );

  app.get<{ Params: { incidentId: string; attachmentId: string } }>(
    "/api/email-ingestion/incidents/:incidentId/attachments/:attachmentId",
    { preHandler: requirePortalPermission("artifacts:download") },
    async (request, reply) => {
      const organizationId = portalOrganization(request);
      const attachments = await store.getIncidentEmailEvidenceAttachments(
        organizationId,
        request.params.incidentId,
      );
      const attachment = attachments?.find((candidate) =>
        candidate.id === request.params.attachmentId);
      if (!attachment)
        return reply.code(404).send({ error: "Email incident attachment not found" });
      return sendContent(
        organizationId,
        attachment,
        (request.query as { preview?: string }).preview === "1",
        reply,
      );
    },
  );
}

function safeDownloadName(value: string): string {
  return value.replace(/[\r\n"\\]/gu, "_").slice(0, 240) || "attachment";
}
