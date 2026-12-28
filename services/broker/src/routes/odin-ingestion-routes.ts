import { createHash, randomUUID } from "node:crypto";
import { OrganizationIdSchema } from "@faultline/contracts";
import { LONE_SURROGATE, OdinAttachments, OdinReopeningInput, OdinReportInput } from "../odin-ingestion-data.js";
import { prioritizedOdinEvidence } from "../odin-reopening.js";
import { publicOdinSource } from "../store-odin-ingestion.js";
import { leasedDeveloperJob, loadOdinBundle, ODIN_REPORT_BYTES, registerAgentAttachmentRoutes } from "./agent-attachment-routes.js";
import type { BrokerRouteContext } from "./route-context.js";

// The bundle without its attached files, or undefined when it has none.
function withoutAttachments(bytes: Buffer) {
  let report: { evidence?: Record<string, unknown> };
  try {
    report = JSON.parse(bytes.toString("utf8"));
  } catch {
    return undefined;
  }
  if (!report?.evidence || typeof report.evidence !== "object" || !("attachments" in report.evidence)) return undefined;
  const { attachments: _attachments, ...evidence } = report.evidence;
  return Buffer.from(JSON.stringify({ ...report, evidence }));
}

export function registerOdinIngestionRoutes(context: BrokerRouteContext) {
  const {
    app,
    store,
    portalOrganization,
    portalAuthor,
    requirePortalPermission,
    requirePortalMutation,
    artifactStorage,
    broadcast,
    authenticatedDeveloper,
  } = context;
  // Reporter and operator attachments reach the Developer through their own job-bound route.
  registerAgentAttachmentRoutes(context);
  app.get<{ Params: { jobId: string } }>(
    "/api/agent/jobs/:jobId/odin-evidence",
    async (request, reply) => {
      const agent = await authenticatedDeveloper(request, reply);
      if (!agent) return;
      const job = await leasedDeveloperJob(store, agent, request.params.jobId);
      if (!job) return reply.code(404).send({ error: "Authorized Odin evidence is unavailable." });
      const incident = await store.getIncident(job.incidentId, agent.organizationId);
      const artifactId = incident?.error.attributes?.evidenceArtifactId;
      const receipts = await store.odin.reports(agent.organizationId, job.incidentId);
      if (incident?.error.attributes?.ingestion !== "odin"
        || typeof artifactId !== "string"
        || !receipts.some((receipt) => receipt.artifactId === artifactId)) {
        return reply.code(404).send({ error: "Authorized Odin evidence is unavailable." });
      }
      const load = (id: string) =>
        loadOdinBundle(store, artifactStorage, agent.organizationId, job.incidentId, id);
      const failures = {
        404: "Authorized Odin evidence is unavailable.",
        409: "Odin evidence integrity changed.",
        413: "Odin evidence exceeds the worker bound.",
      };
      const original = await load(artifactId);
      if (original.status !== 200) return reply.code(original.status).send({ error: failures[original.status] });
      const reopenings = (incident.odinReopenings ?? []).filter((item) =>
        item.reportId === incident.error.attributes.reportId).reverse();
      let bytes = original.bytes, sha256 = original.sha256;
      if (reopenings.length) {
        const bundles = [];
        for (const reopening of reopenings) {
          const loaded = await load(reopening.artifactId);
          // Retention may have removed an older bundle; its text remains on the incident.
          if (loaded.status === 404) continue;
          if (loaded.status !== 200) return reply.code(loaded.status).send({ error: failures[loaded.status] });
          bundles.push(JSON.parse(loaded.bytes.toString("utf8")));
        }
        bytes = prioritizedOdinEvidence(JSON.parse(original.bytes.toString("utf8")), bundles);
        sha256 = createHash("sha256").update(bytes).digest("hex");
      } else {
        // The Developer ignores attached files here and gets them from the attachments route.
        // Leaving them out keeps a report with 25 MiB of files inside the Developer's 80 MiB bound.
        const stripped = withoutAttachments(original.bytes);
        if (stripped) {
          bytes = stripped;
          sha256 = createHash("sha256").update(bytes).digest("hex");
        }
      }
      return reply.header("cache-control", "private, no-store")
        .header("x-faultline-evidence-sha256", sha256)
        .type("application/json").send(bytes);
    },
  );
  app.get<{ Params: { id: string } }>(
    "/api/incidents/:id/odin-reports",
    { preHandler: requirePortalPermission("incidents:view") },
    async (request, reply) => {
      const organizationId = portalOrganization(request);
      if (!(await store.getIncident(request.params.id, organizationId)))
        return reply.code(404).send({ error: "Incident not found." });
      return {
        reports: await store.odin.reports(organizationId, request.params.id),
      };
    },
  );
  // Bug Reporter attachments travel inside the evidence bundle. These routes list
  // them and serve one file at a time so operators need not decode the JSON.
  // Report IDs are unique only per Odin source, so the evidence artifact identifies the report.
  async function odinAttachments(organizationId: string, incidentId: string, artifactId: string) {
    // Receipts outlive deleted incidents, so require the incident as the report list route does.
    const incident = await store.getIncident(incidentId, organizationId);
    if (!incident) return undefined;
    // A reopening has its own bundle, listed on the incident that received its report.
    const receipts = await store.odin.reports(organizationId, incidentId);
    if (!receipts.some((candidate) => candidate.artifactId === artifactId)
      && !incident.odinReopenings?.some((candidate) => candidate.artifactId === artifactId
        && receipts.some((receipt) => receipt.reportId === candidate.reportId))) return undefined;
    const artifact = await store.getArtifact(organizationId, artifactId);
    // Retention removes the bundle but keeps the receipt; that report simply has no files left.
    if (!artifact || artifact.incidentId !== incidentId
      || artifact.category !== "normalized-event"
      || artifact.contentType !== "application/json"
      || !(Date.parse(artifact.expiresAt) > Date.now())) return [];
    const bytes = await artifactStorage.get(artifact.objectKey);
    if (createHash("sha256").update(bytes).digest("hex") !== artifact.sha256) return undefined;
    const value = (JSON.parse(Buffer.from(bytes).toString("utf8")) as { evidence?: { attachments?: unknown } })
      .evidence?.attachments;
    return OdinAttachments.safeParse(value ?? []).data ?? [];
  }
  app.get<{ Params: { id: string; artifactId: string } }>(
    "/api/incidents/:id/odin-reports/:artifactId/attachments",
    { preHandler: requirePortalPermission("incidents:view") },
    async (request, reply) => {
      const attachments = await odinAttachments(portalOrganization(request), request.params.id, request.params.artifactId);
      if (!attachments) return reply.code(404).send({ error: "Bug report evidence is unavailable." });
      reply.header("cache-control", "private, no-store");
      return {
        attachments: attachments.map(({ filename, mediaType, size }, index) => ({ index, filename, mediaType, size })),
      };
    },
  );
  app.get<{ Params: { id: string; artifactId: string; index: string } }>(
    "/api/incidents/:id/odin-reports/:artifactId/attachments/:index",
    { preHandler: requirePortalPermission("artifacts:download") },
    async (request, reply) => {
      const attachment = (await odinAttachments(portalOrganization(request), request.params.id, request.params.artifactId))
        ?.[Number(request.params.index)];
      if (!/^\d{1,2}$/.test(request.params.index) || !attachment)
        return reply.code(404).send({ error: "Attachment not found." });
      const bytes = Buffer.from(attachment.data, "base64");
      if (bytes.byteLength !== attachment.size
        || createHash("sha256").update(bytes).digest("hex") !== attachment.sha256)
        return reply.code(409).send({ error: "Attachment integrity changed." });
      return reply
        .header("cache-control", "private, no-store")
        .header("x-content-type-options", "nosniff")
        .header("content-security-policy", "default-src 'none'; sandbox")
        .header("content-disposition", `attachment; filename="${attachment.filename.replace(/[^\x20-\x7e]|["\\]/gu, "_").slice(0, 240)}"; filename*=UTF-8''${encodeURIComponent(attachment.filename.replace(LONE_SURROGATE, "\uFFFD"))}`)
        .type("application/octet-stream")
        .send(bytes);
    },
  );
  app.get(
    "/api/odin-ingestion",
    { preHandler: requirePortalPermission("configuration:manage") },
    async (request) => {
      const organizationId = portalOrganization(request);
      return {
        sources: await store.odin.list(organizationId),
        repositories: (await store.getRepositoryDesiredState(organizationId))
          .configuration.repositories,
      };
    },
  );
  app.post(
    "/api/odin-ingestion/sources",
    { preHandler: requirePortalMutation("configuration:manage") },
    async (request, reply) => {
      reply.header("cache-control", "no-store");
      try {
        return await store.odin.save(
          portalOrganization(request),
          portalAuthor(request),
          request.body,
        );
      } catch (error) {
        return reply
          .code(400)
          .send({
            error: context.safeError(
              error,
              "Odin source could not be created.",
            ),
          });
      }
    },
  );
  app.put<{ Params: { id: string } }>(
    "/api/odin-ingestion/sources/:id",
    { preHandler: requirePortalMutation("configuration:manage") },
    async (request, reply) => {
      reply.header("cache-control", "no-store");
      const body = request.body as { source?: unknown; rotate?: boolean };
      try {
        return await store.odin.save(
          portalOrganization(request),
          portalAuthor(request),
          body?.source,
          request.params.id,
          body?.rotate === true,
        );
      } catch (error) {
        return reply
          .code(400)
          .send({
            error: context.safeError(error, "Odin source could not be saved."),
          });
      }
    },
  );
  type Params = { organizationId: string; sourceId: string };
  const authenticate = async (
    request: import("fastify").FastifyRequest<{ Params: Params }>,
    reply: import("fastify").FastifyReply,
  ) => {
    const { organizationId, sourceId } = request.params;
    const header = request.headers.authorization ?? "";
    const source =
      OrganizationIdSchema.safeParse(organizationId).success &&
      /^odin_[\w-]{1,80}$/.test(sourceId)
        ? await store.odin.authenticate(
            organizationId,
            sourceId,
            header.startsWith("Bearer ") ? header.slice(7) : "",
          )
        : undefined;
    if (!source) {
      reply.code(401).send({ error: "Invalid Odin ingestion credential." });
      return undefined;
    }
    return source;
  };
  app.get<{ Params: Params }>(
    "/api/ingestion/odin/:organizationId/:sourceId",
    async (request, reply) => {
      const source = await authenticate(request, reply);
      if (source) return publicOdinSource(source);
    },
  );
  app.get<{ Params: Params & { reportId: string } }>(
    "/api/ingestion/odin/:organizationId/:sourceId/reports/:reportId/resolution",
    async (request, reply) => {
      reply.header("cache-control", "no-store");
      const source = await authenticate(request, reply);
      if (!source) return;
      if (!/^[\w-]{1,160}$/.test(request.params.reportId))
        return reply.code(400).send({ error: "Invalid report ID." });
      const resolution = await store.odin.resolution(source, request.params.reportId);
      if (!resolution) return reply.code(404).send({ error: "Report not found." });
      return resolution;
    },
  );
  app.post<{ Params: Params & { reportId: string } }>(
    "/api/ingestion/odin/:organizationId/:sourceId/reports/:reportId/reopenings",
    {
      // 25 MiB of files is about 33.4 MiB as base64, plus the reason text.
      bodyLimit: 40 * 1024 * 1024,
      onRequest: async (request, reply) => {
        await authenticate(request, reply);
      },
    },
    async (request, reply) => {
      reply.header("cache-control", "no-store");
      const source = await authenticate(request, reply);
      if (!source) return;
      const { reportId } = request.params;
      if (!/^[\w-]{1,160}$/.test(reportId))
        return reply.code(400).send({ error: "Invalid report ID." });
      const parsed = OdinReopeningInput.safeParse(request.body);
      if (!parsed.success)
        return reply.code(400).send({ error: "Invalid reopening payload." });
      const reopening = parsed.data;
      const bytes = Buffer.from(JSON.stringify({
        reportId,
        reopeningId: reopening.reopeningId,
        reason: reopening.reason,
        reopenedAt: reopening.reopenedAt,
        ...(reopening.reopenedBy ? { reopenedBy: reopening.reopenedBy } : {}),
        evidence: reopening.evidence,
      }));
      const retentionDays = (
        await store.getRepositoryDesiredState(source.organizationId)
      ).configuration.retention.detailedDays;
      const stored = await artifactStorage.put(source.organizationId, bytes, "application/json");
      let result;
      try {
        const now = Date.now();
        result = await store.odin.reopen(source, reportId, reopening, {
          ...stored,
          id: `art_${randomUUID()}`,
          organizationId: source.organizationId,
          category: "normalized-event",
          contentType: "application/json",
          createdAt: new Date(now).toISOString(),
          expiresAt: new Date(now + retentionDays * 86400_000).toISOString(),
        });
      } catch (error) {
        await artifactStorage.delete(stored.objectKey);
        return reply.code(409).send({
          error: context.safeError(error, "Reopening could not be recorded."),
        });
      }
      if (!result || result.replayed) await artifactStorage.delete(stored.objectKey);
      if (!result) return reply.code(404).send({ error: "Report not found." });
      if (!result.replayed)
        broadcast("incident.updated", result.incident, source.organizationId);
      return reply.code(result.replayed ? 200 : 201).send({
        incidentId: result.incident.id,
        reopeningId: result.reopening.id,
        replayed: result.replayed,
      });
    },
  );
  app.post<{ Params: Params }>(
    "/api/ingestion/odin/:organizationId/:sourceId/reports",
    {
      // Two 20 MiB screenshots and 25 MiB of files as base64, plus logs, annotations,
      // and converted document text.
      bodyLimit: ODIN_REPORT_BYTES,
      onRequest: async (request, reply) => {
        await authenticate(request, reply);
      },
    },
    async (request, reply) => {
      const source = await authenticate(request, reply);
      if (!source) return;
      const parsed = OdinReportInput.safeParse(request.body);
      if (!parsed.success)
        return reply.code(400).send({ error: "Invalid bug report payload." });
      const report = parsed.data;
      if (
        report.odinTenantId !== source.odinTenantId ||
        report.odinProjectId !== source.odinProjectId ||
        new URL(report.reportUrl).origin !== source.reporterOrigin
      )
        return reply
          .code(403)
          .send({ error: "Report does not belong to this Odin source." });
      const bytes = Buffer.from(JSON.stringify(report));
      const retentionDays = (
        await store.getRepositoryDesiredState(source.organizationId)
      ).configuration.retention.detailedDays;
      const stored = await artifactStorage.put(
        source.organizationId,
        bytes,
        "application/json",
      );
      let result;
      try {
        const now = Date.now();
        result = await store.odin.ingest(source, report, {
          ...stored,
          id: `art_${randomUUID()}`,
          organizationId: source.organizationId,
          category: "normalized-event",
          contentType: "application/json",
          createdAt: new Date(now).toISOString(),
          expiresAt: new Date(now + retentionDays * 86400_000).toISOString(),
        });
      } catch (error) {
        await artifactStorage.delete(stored.objectKey);
        return reply
          .code(409)
          .send({
            error: context.safeError(error, "Report could not be ingested."),
          });
      }
      if (result.replayed) await artifactStorage.delete(stored.objectKey);
      if (result.incident)
        broadcast("incident.created", result.incident, source.organizationId);
      reply.header("cache-control", "no-store");
      return reply
        .code(result.replayed ? 200 : 201)
        .send({
          incidentId: result.receipt.incidentId,
          replayed: result.replayed,
        });
    },
  );
}
