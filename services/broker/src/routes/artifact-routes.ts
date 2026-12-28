import { createHash } from "node:crypto";
import {
  ArtifactCategorySchema,
  EmailLaunchEvidenceSnapshotSchema,
  type ArtifactCategory,
} from "@faultline/contracts";
import type { BrokerRouteContext } from "./route-context.js";
import { isTenantQuotaExceededError } from "../tenant-limits.js";
import { ArtifactMetadataError } from "../state-backend-artifacts.js";
import { artifactRetentionDays } from "../t3-retention.js";
export { artifactRetentionDays } from "../t3-retention.js";

type ArtifactRouteContext = Pick<
  BrokerRouteContext,
  | "app"
  | "store"
  | "artifactStorage"
  | "authenticatedAgent"
  | "authenticatedDeveloper"
  | "requirePortalPermission"
  | "portalOrganization"
  | "safeError"
>;

const EMAIL_EVIDENCE_TERMINAL_STATES = new Set([
  "blocked",
  "cancelled",
  "failed",
  "complete",
  "duplicate",
  "possible-duplicate",
]);

const artifactExtensions: Record<ArtifactCategory, string> = {
  "raw-log": "log",
  "normalized-event": "json",
  "classifier-detail": "json",
  "command-attempt": "json",
  "engine-event-stream": "ndjson",
  "engine-limit-snapshot": "json",
  "engine-consumption": "json",
  "t3-transcript": "ndjson",
  "t3-orchestration-events": "ndjson",
  "t3-session-rollup": "json",
  "diff": "diff",
  "patch": "patch",
  "worktree-manifest": "json",
  "verification-output": "json",
  "email-attachment": "bin",
  "email-decoded-evidence": "txt",
  "operator-attachment": "bin",
};

export function registerArtifactRoutes(
  context: ArtifactRouteContext,
): void {
  const {
    app,
    store,
    artifactStorage,
    authenticatedAgent,
    authenticatedDeveloper,
    requirePortalPermission,
    portalOrganization,
    safeError,
  } = context;

  app.get(
    "/api/artifacts",
    { preHandler: requirePortalPermission("artifacts:view") },
    async (request) => {
      const { jobId } = request.query as { jobId?: string };
      // Email evidence has a narrower admin-only intake route. Keep it out
      // of the general artifact browser so an ordinary artifact viewer never
      // gains raw mailbox visibility through this legacy surface.
      return (
        await store.listArtifacts(portalOrganization(request), jobId)
      ).filter(
        (artifact) =>
          artifact.category !== "email-attachment" &&
          artifact.category !== "email-decoded-evidence",
      );
    },
  );

  app.get<{
    Params: { jobId: string };
    Querystring: {
      sessionId?: string;
      threadId?: string;
      captureGeneration?: string;
    };
  }>(
    "/api/artifacts/t3/:jobId/reconstruct",
    { preHandler: requirePortalPermission("artifacts:download") },
    async (request, reply) => {
      const records = await store.listArtifacts(
        portalOrganization(request),
        request.params.jobId,
      );
      const t3Records = records.filter((artifact) =>
        artifact.category === "t3-transcript"
        || artifact.category === "t3-orchestration-events"
        || artifact.category === "t3-session-rollup");
      if (!t3Records.length) return reply.code(404).send({ error: "T3 archive not found" });
      return reconstructT3Archive(
        t3Records,
        (objectKey) => artifactStorage.get(objectKey),
        request.query,
      ).then((archive) => ({ jobId: request.params.jobId, archive }));
    },
  );

  app.get<{ Params: { id: string } }>(
    "/api/artifacts/:id/content",
    { preHandler: requirePortalPermission("artifacts:download") },
    async (request, reply) => {
      const artifact = await store.getArtifact(
        portalOrganization(request),
        request.params.id,
      );
      if (!artifact) {
        return reply.code(404).send({ error: "Artifact not found" });
      }
      if (
        artifact.category === "email-attachment" ||
        artifact.category === "email-decoded-evidence"
      ) {
        return reply
          .code(404)
          .send({
            error:
              "Email evidence is only available through the authorized intake route",
          });
      }
      const content = await artifactStorage.get(artifact.objectKey);
      return reply
        .type("application/octet-stream")
        .header(
          "content-disposition",
          `attachment; filename="${artifactDownloadName(
            artifact.category,
            artifact.id,
          )}"`,
        )
        .header("x-content-type-options", "nosniff")
        .header("content-security-policy", "sandbox")
        .header("cache-control", "private, no-store")
        .header("content-length", String(content.byteLength))
        .send(Buffer.from(content));
    },
  );

  app.get<{ Params: { jobId: string } }>(
    "/api/agent/jobs/:jobId/email-evidence",
    async (request, reply) => {
      const agent = await authenticatedDeveloper(request, reply);
      if (!agent) return;
      const job = await store.getJob(request.params.jobId, agent.organizationId);
      const snapshotId = job?.emailLaunchEvidenceSnapshotArtifactId;
      const leaseActive = Boolean(
        job?.leaseExpiresAt && job.leaseExpiresAt > new Date().toISOString(),
      );
      if (
        !job ||
        job.organizationId !== agent.organizationId ||
        job.claimedBy !== agent.id ||
        !leaseActive ||
        !snapshotId ||
        EMAIL_EVIDENCE_TERMINAL_STATES.has(job.state)
      ) {
        return reply
          .code(404)
          .send({ error: "Authorized email evidence is unavailable" });
      }
      const snapshotArtifact = await store.getArtifact(
        agent.organizationId,
        snapshotId,
      );
      if (
        !snapshotArtifact ||
        snapshotArtifact.category !== "email-decoded-evidence" ||
        snapshotArtifact.incidentId !== job.incidentId ||
        Date.parse(snapshotArtifact.expiresAt) <= Date.now()
      ) {
        return reply
          .code(404)
          .send({ error: "Authorized email evidence is unavailable" });
      }
      const snapshotBytes = await artifactStorage.get(
        snapshotArtifact.objectKey,
      );
      if (snapshotBytes.byteLength > 512 * 1024)
        return reply
          .code(413)
          .send({ error: "Email evidence snapshot exceeds the worker bound" });
      if (
        !/^[a-f0-9]{64}$/u.test(snapshotArtifact.sha256) ||
        createHash("sha256").update(snapshotBytes).digest("hex") !==
          snapshotArtifact.sha256
      )
        return reply
          .code(409)
          .send({ error: "Email evidence snapshot integrity changed" });
      let snapshot;
      try {
        snapshot = EmailLaunchEvidenceSnapshotSchema.parse(
          JSON.parse(new TextDecoder().decode(snapshotBytes)),
        );
      } catch {
        return reply
          .code(409)
          .send({ error: "Email evidence snapshot is invalid" });
      }
      // A re-promoted issue stores each launch under a sequenced key.
      const launchOperationKey = `email-launch:${snapshot.intakeId}:${snapshot.issueId}`;
      const storedOperationKey = snapshotArtifact.operationKey ?? "";
      if (
        storedOperationKey !== launchOperationKey
        && !(storedOperationKey.startsWith(launchOperationKey)
          && /^#[1-9]\d*$/u.test(storedOperationKey.slice(launchOperationKey.length)))
      )
        return reply
          .code(409)
          .send({ error: "Email evidence snapshot operation is invalid" });
      const data = (await store.backend.read({
        organizationId: agent.organizationId,
        collections: ["emailIntakes", "emailAttachments", "incidents"],
      })) as {
        emailIntakes: Array<{
          id: string;
          organizationId: string;
          receiptId: string;
          attachmentIds: string[];
          issueIds: string[];
          incidentIds: string[];
          issueIncidentIds?: Record<string, string[]>;
        }>;
        emailAttachments: Array<{
          id: string;
          organizationId: string;
          receiptId: string;
          filename: string;
          scanState: string;
          sha256: string;
          artifactId?: string;
          decodedArtifactId?: string;
        }>;
        incidents: Array<{
          id: string;
          organizationId: string;
          duplicateOfIncidentId?: string;
          origin?: string;
          email?: { issueId?: string };
        }>;
      };
      const sourceIncidentId = snapshot.sourceIncidentId ?? job.incidentId;
      const sourceIncident = data.incidents.find((candidate) =>
        candidate.organizationId === agent.organizationId
        && candidate.id === sourceIncidentId,
      );
      if (!sourceIncident)
        return reply
          .code(404)
          .send({ error: "Email evidence incident ownership could not be verified" });
      let primary = sourceIncident;
      const seenIncidentIds = new Set<string>();
      while (primary.duplicateOfIncidentId) {
        if (seenIncidentIds.has(primary.id))
          return reply
            .code(404)
            .send({ error: "Email evidence incident ownership could not be verified" });
        seenIncidentIds.add(primary.id);
        const next = data.incidents.find((candidate) =>
          candidate.organizationId === agent.organizationId
          && candidate.id === primary.duplicateOfIncidentId,
        );
        if (!next) break;
        primary = next;
      }
      if (primary.id !== job.incidentId)
        return reply
          .code(404)
          .send({ error: "Email evidence incident ownership could not be verified" });
      const ownedIntake = data.emailIntakes.find(
        (candidate) =>
          candidate.organizationId === agent.organizationId &&
          candidate.id === snapshot.intakeId &&
          candidate.issueIds.includes(snapshot.issueId) &&
          (candidate.incidentIds.includes(job.incidentId)
            || candidate.incidentIds.includes(sourceIncidentId)
            || candidate.issueIncidentIds?.[snapshot.issueId]?.includes(sourceIncidentId)),
      );
      if (!ownedIntake)
        return reply
          .code(404)
          .send({
            error: "Email evidence intake ownership could not be verified",
          });
      const intake = ownedIntake;
      if (
        sourceIncidentId !== job.incidentId
        && !intake.issueIncidentIds?.[snapshot.issueId]?.includes(sourceIncidentId)
        && sourceIncident.email?.issueId !== snapshot.issueId
      ) {
        return reply
          .code(404)
          .send({ error: "Email evidence issue ownership could not be verified" });
      }
      const attachments: Array<{
        attachmentId: string;
        filename: string;
        sha256: string;
        contentBase64: string;
        decodedText?: string;
      }> = [];
      let totalBytes = 0;
      let totalDecodedTextBytes = 0;
      for (const selected of snapshot.selectedAttachmentArtifacts) {
        const attachment = data.emailAttachments.find(
          (candidate) =>
            candidate.organizationId === agent.organizationId &&
            candidate.id === selected.attachmentId &&
            intake.attachmentIds.includes(candidate.id) &&
            candidate.receiptId === intake.receiptId &&
            candidate.scanState === "clean" &&
            candidate.artifactId === selected.artifactId,
        );
        const index = snapshot.selectedAttachmentIds.indexOf(
          selected.attachmentId,
        );
        if (
          !attachment ||
          index < 0 ||
          snapshot.selectedAttachmentHashes[index] !== attachment.sha256
        ) {
          return reply
            .code(409)
            .send({ error: "Selected email evidence changed after promotion" });
        }
        const artifact = await store.getArtifact(
          agent.organizationId,
          selected.artifactId,
        );
        if (
          !artifact ||
          artifact.category !== "email-attachment" ||
          artifact.organizationId !== agent.organizationId ||
          artifact.operationKey !== `email-attachment:${attachment.id}` ||
          artifact.sha256 !== attachment.sha256 ||
          Date.parse(artifact.expiresAt) <= Date.now()
        ) {
          return reply
            .code(409)
            .send({ error: "Selected email evidence artifact is unavailable" });
        }
        const bytes = await artifactStorage.get(artifact.objectKey);
        if (bytes.byteLength > 20 * 1024 * 1024)
          return reply
            .code(413)
            .send({
              error: "Selected email attachment exceeds the transfer bound",
            });
        if (
          createHash("sha256").update(bytes).digest("hex") !== attachment.sha256
        )
          return reply
            .code(409)
            .send({ error: "Selected email attachment integrity changed" });
        totalBytes += bytes.byteLength;
        if (totalBytes > 50 * 1024 * 1024)
          return reply
            .code(413)
            .send({
              error: "Selected email evidence exceeds the transfer bound",
            });
        let decodedText: string | undefined;
        if (selected.decodedArtifactId) {
          if (attachment.decodedArtifactId !== selected.decodedArtifactId)
            return reply
              .code(409)
              .send({
                error: "Selected decoded evidence changed after promotion",
              });
          const decodedArtifact = await store.getArtifact(
            agent.organizationId,
            selected.decodedArtifactId,
          );
          if (
            !decodedArtifact ||
            decodedArtifact.category !== "email-decoded-evidence" ||
            decodedArtifact.organizationId !== agent.organizationId ||
            decodedArtifact.operationKey !== `email-decoded:${attachment.id}` ||
            Date.parse(decodedArtifact.expiresAt) <= Date.now()
          )
            return reply
              .code(409)
              .send({ error: "Selected decoded evidence is unavailable" });
          const decoded = await artifactStorage.get(decodedArtifact.objectKey);
          if (decoded.byteLength > 2 * 1024 * 1024)
            return reply
              .code(413)
              .send({
                error: "Selected decoded evidence exceeds the transfer bound",
              });
          if (
            createHash("sha256").update(decoded).digest("hex") !==
            decodedArtifact.sha256
          )
            return reply
              .code(409)
              .send({ error: "Selected decoded evidence integrity changed" });
          const decodedTextSource = new TextDecoder().decode(decoded);
          const remainingDecodedText = Math.max(
            0,
            200_000 - totalDecodedTextBytes,
          );
          if (remainingDecodedText > 0) {
            const boundedDecodedBytes = Buffer.from(decodedTextSource).subarray(
              0,
              Math.min(100_000, remainingDecodedText),
            );
            decodedText = new TextDecoder().decode(boundedDecodedBytes);
            totalDecodedTextBytes += Buffer.byteLength(decodedText, "utf8");
          }
        }
        attachments.push({
          attachmentId: attachment.id,
          filename: attachment.filename,
          sha256: attachment.sha256,
          contentBase64: Buffer.from(bytes).toString("base64"),
          ...(decodedText ? { decodedText } : {}),
        });
      }
      // Stations parse the snapshot with a strict schema. Releases that
      // predate combined runs have no combinedIncidentIds key and would
      // reject the whole snapshot, so it is never served: the ids already
      // travel on the claimed job. The hash covers exactly what is served.
      const { combinedIncidentIds: _combinedIncidentIds, ...servedSnapshot } =
        snapshot;
      const servedSnapshotSha256 = createHash("sha256")
        .update(JSON.stringify(servedSnapshot), "utf8")
        .digest("hex");
      return {
        snapshot: servedSnapshot,
        snapshotSha256: servedSnapshotSha256,
        attachments,
      };
    },
  );

  app.post("/api/agent/artifacts", async (request, reply) => {
    const agent = await authenticatedAgent(request);
    if (!agent) {
      return reply.code(401).send({
        error: "A valid agent access token is required",
      });
    }
    const body = (request.body ?? {}) as Record<string, unknown>;
    const category = ArtifactCategorySchema.safeParse(body.category);
    const operationKey = typeof body.operationKey === "string"
      && /^[\w:.-]{8,240}$/.test(body.operationKey)
      ? body.operationKey
      : undefined;
    if (
      !category.success
      || !operationKey
      || typeof body.contentBase64 !== "string"
      || body.contentBase64.length > 14_000_000
      || !/^[A-Za-z0-9+/]*={0,2}$/.test(body.contentBase64)
    ) {
      return reply.code(400).send({
        error:
          "A valid artifact category, operationKey, and contentBase64 up to 10 MiB are required",
      });
    }
    if (category.data === "email-attachment" || category.data === "email-decoded-evidence") {
      return reply.code(403).send({
        error: "Email artifacts may only be created by the Hub email intake path",
      });
    }
    if (category.data === "operator-attachment") {
      return reply.code(403).send({
        error: "Operator attachments may only be created through the scanned portal upload",
      });
    }
    const content = Buffer.from(body.contentBase64, "base64");
    if (content.byteLength > 10 * 1024 * 1024) {
      return reply.code(413).send({
        error: "Artifact exceeds the 10 MiB upload limit",
      });
    }
    const incidentId = typeof body.incidentId === "string"
      ? body.incidentId
      : undefined;
    const jobId = typeof body.jobId === "string" ? body.jobId : undefined;
    const sha256 = createHash("sha256").update(content).digest("hex");
    let stored: { objectKey: string; byteLength: number; sha256: string } | undefined;
    try {
      const existing = await store.getArtifactByOperationKey(
        agent.organizationId,
        operationKey,
      );
      if (existing) {
        if (
          existing.sha256 !== sha256
          || existing.category !== category.data
          || existing.jobId !== jobId
          || existing.incidentId !== incidentId
        ) {
          return reply.code(409).send({
            error: "Artifact idempotency key was reused for different content",
          });
        }
        return reply.code(200).send(existing);
      }
      const contentType = typeof body.contentType === "string"
        && body.contentType.length <= 240
        ? body.contentType
        : "application/octet-stream";
      const desiredState = await store.getRepositoryDesiredState(
        agent.organizationId,
      );
      const expiresAt = new Date(
        Date.now()
        + artifactRetentionDays(
          category.data,
          desiredState.configuration.retention.detailedDays,
        ) * 86_400_000,
      ).toISOString();
      stored = await artifactStorage.put(
        agent.organizationId,
        content,
        contentType,
      );
      const artifact = await store.createArtifact({
        organizationId: agent.organizationId,
        actor: agent.id,
        category: category.data,
        operationKey,
        objectKey: stored.objectKey,
        contentType,
        byteLength: stored.byteLength,
        sha256: stored.sha256,
        incidentId,
        jobId,
        expiresAt,
      });
      if (artifact.objectKey !== stored.objectKey) {
        await artifactStorage.delete(stored.objectKey).catch(() => undefined);
      }
      return reply.code(201).send(artifact);
    } catch (error) {
      if (stored) await artifactStorage.delete(stored.objectKey).catch(() => undefined);
      if (isTenantQuotaExceededError(error)) throw error;
      if (error instanceof ArtifactMetadataError) {
        return reply.code(error.statusCode).send({
          error: safeError(error, "Artifact metadata was rejected"),
          code: "artifact_metadata_rejected",
          requestId: request.id,
          retryable: false,
        });
      }
      const databaseCode = error && typeof error === "object" && "code" in error
        && /^[A-Z0-9]{5}$/.test(String(error.code)) ? String(error.code) : undefined;
      const retryable = Boolean(databaseCode && (
        ["57014", "55P03", "40P01", "40001", "53300", "57P01", "57P02", "57P03"].includes(databaseCode)
        || databaseCode.startsWith("08")
      ));
      request.log.error({
        organizationId: agent.organizationId,
        agentId: agent.id,
        jobId,
        incidentId,
        category: category.data,
        operationKey,
        databaseCode,
        retryable,
        error: safeError(error, "Artifact persistence failed"),
      }, "Artifact upload persistence failed");
      if (retryable) reply.header("Retry-After", "1");
      return reply.code(retryable ? 503 : 500).send({
        error: retryable ? "Artifact storage is temporarily unavailable; retry this upload."
          : "Artifact upload failed on the Hub.",
        code: retryable ? "artifact_storage_unavailable" : "artifact_upload_failed",
        requestId: request.id,
        retryable,
      });
    }
  });
}

export async function reconstructT3Archive(
  records: Array<{
    category: ArtifactCategory;
    objectKey: string;
    contentType: string;
    createdAt: string;
  }>,
  read: (objectKey: string) => Promise<Uint8Array>,
  selection: {
    sessionId?: string;
    threadId?: string;
    captureGeneration?: string;
  } = {},
): Promise<Record<string, {
  content: string;
  contentType: string;
  chunks: number;
  startSequence?: number;
  endSequence?: number;
  groups?: Array<{
    content: string;
    contentType: string;
    threadId?: string;
    sessionId?: string;
    captureGeneration?: string;
    chunks: number;
    startSequence?: number;
    endSequence?: number;
  }>;
}>> {
  const grouped = new Map<string, Array<{
    content: string;
    contentType: string;
    createdAt: string;
    objectKey: string;
    groupKey: string;
    supersessionKey?: string;
    threadId?: string;
    sessionId?: string;
    captureGeneration?: string;
    chunkIndex?: number;
    startSequence?: number;
    endSequence?: number;
  }>>();
  for (const record of records) {
    const content = Buffer.from(await read(record.objectKey)).toString("utf8");
    const header = parseChunkHeader(content);
    if (selection.sessionId && header?.sessionId !== selection.sessionId) continue;
    if (selection.threadId && header?.threadId !== selection.threadId) continue;
    if (selection.captureGeneration
      && header?.captureGeneration !== selection.captureGeneration) continue;
    const list = grouped.get(record.category) ?? [];
    const groupKey = header
      ? JSON.stringify([
          header.threadId ?? `legacy-thread:${record.objectKey}`,
          header.sessionId ?? `legacy-session:${record.objectKey}`,
          header.captureGeneration ?? `legacy-generation:${record.objectKey}`,
        ])
      : `legacy:${record.objectKey}`;
    const candidate = {
      content: header ? stripChunkHeader(content) : content,
      contentType: record.contentType,
      createdAt: record.createdAt,
      objectKey: record.objectKey,
      groupKey,
      ...(header ? {
        supersessionKey: JSON.stringify([
          record.category,
          groupKey,
          header.chunkIndex,
          header.startSequence,
        ]),
        threadId: header.threadId,
        sessionId: header.sessionId,
        captureGeneration: header.captureGeneration,
        chunkIndex: header.chunkIndex,
        startSequence: header.startSequence,
        endSequence: header.endSequence,
      } : {}),
    };
    if (candidate.supersessionKey) {
      const existingIndex = list.findIndex((item) =>
        item.supersessionKey === candidate.supersessionKey);
      if (existingIndex >= 0) {
        const existing = list[existingIndex]!;
        if (preferredCumulativeChunk(existing, candidate) === existing) continue;
        list.splice(existingIndex, 1);
      }
    }
    list.push(candidate);
    grouped.set(record.category, list);
  }
  return Object.fromEntries([...grouped.entries()].map(([category, values]) => {
    const orderedGroups = [...new Set(values.map((value) => value.groupKey))]
      .map((groupKey) => {
        const group = values
          .filter((value) => value.groupKey === groupKey)
          .sort(compareT3ChunkOrder);
        const earliest = group.reduce((current, value) =>
          compareCreatedArtifact(value, current) < 0 ? value : current);
        return { group, createdAt: earliest.createdAt, groupKey };
      })
      .sort((left, right) =>
        left.createdAt.localeCompare(right.createdAt)
        || left.groupKey.localeCompare(right.groupKey))
      .map((entry) => entry.group);
    const ordered = orderedGroups.flatMap((group) => group);
    const isJson = category === "t3-session-rollup"
      || ordered[0]?.contentType === "application/json";
    const groups = orderedGroups.map((group) => ({
      content: isJson
        ? JSON.stringify(parseJsonGroup(group)) ?? "null"
        : group.map((value) => value.content).join(""),
      contentType: group[0]?.contentType ?? "application/octet-stream",
      ...(group[0]?.threadId ? { threadId: group[0].threadId } : {}),
      ...(group[0]?.sessionId ? { sessionId: group[0].sessionId } : {}),
      ...(group[0]?.captureGeneration ? { captureGeneration: group[0].captureGeneration } : {}),
      chunks: group.length,
      ...(group.some((value) => value.startSequence !== undefined)
        ? { startSequence: Math.min(...group.flatMap((value) => value.startSequence === undefined ? [] : [value.startSequence])) }
        : {}),
      ...(group.some((value) => value.endSequence !== undefined)
        ? { endSequence: Math.max(...group.flatMap((value) => value.endSequence === undefined ? [] : [value.endSequence])) }
        : {}),
    }));
    const content = isJson
      ? JSON.stringify(orderedGroups.map((group) => parseJsonGroup(group)))
      : ordered.map((value) => value.content).join("");
    return [category, {
      content,
      contentType: ordered[0]?.contentType ?? "application/octet-stream",
      chunks: ordered.length,
      ...(ordered.some((value) => value.startSequence !== undefined)
        ? { startSequence: Math.min(...ordered.flatMap((value) => value.startSequence === undefined ? [] : [value.startSequence])) }
        : {}),
      ...(ordered.some((value) => value.endSequence !== undefined)
        ? { endSequence: Math.max(...ordered.flatMap((value) => value.endSequence === undefined ? [] : [value.endSequence])) }
        : {}),
      groups,
    }];
  }));
}

function compareT3ChunkOrder(
  left: { chunkIndex?: number; startSequence?: number; endSequence?: number; createdAt: string; objectKey: string },
  right: { chunkIndex?: number; startSequence?: number; endSequence?: number; createdAt: string; objectKey: string },
): number {
  return (left.chunkIndex ?? Number.MAX_SAFE_INTEGER) - (right.chunkIndex ?? Number.MAX_SAFE_INTEGER)
    || (left.startSequence ?? Number.MAX_SAFE_INTEGER) - (right.startSequence ?? Number.MAX_SAFE_INTEGER)
    || (left.endSequence ?? Number.MAX_SAFE_INTEGER) - (right.endSequence ?? Number.MAX_SAFE_INTEGER)
    || left.createdAt.localeCompare(right.createdAt)
    || left.objectKey.localeCompare(right.objectKey);
}

function compareCreatedArtifact(
  left: { createdAt: string; objectKey: string },
  right: { createdAt: string; objectKey: string },
): number {
  return left.createdAt.localeCompare(right.createdAt)
    || left.objectKey.localeCompare(right.objectKey);
}

function parseChunkHeader(content: string): {
  threadId?: string;
  sessionId?: string;
  captureGeneration?: string;
  chunkIndex: number;
  startSequence: number;
  endSequence: number;
} | undefined {
  const line = content.split("\n", 1)[0] ?? "";
  try {
    const value = JSON.parse(line) as Record<string, unknown>;
    return value._faultlineT3Chunk === 1
      && Number.isInteger(value.chunkIndex)
      && Number.isInteger(value.startSequence)
      && Number.isInteger(value.endSequence)
      ? {
          ...(typeof value.threadId === "string" ? { threadId: value.threadId } : {}),
          ...(typeof value.sessionId === "string" ? { sessionId: value.sessionId } : {}),
          ...(typeof value.captureGeneration === "string" ? { captureGeneration: value.captureGeneration } : {}),
          chunkIndex: value.chunkIndex as number,
          startSequence: value.startSequence as number,
          endSequence: value.endSequence as number,
        }
      : undefined;
  } catch {
    return undefined;
  }
}

function parseJsonGroup(
  group: Array<{ content: string }>,
): unknown {
  const content = group.map((value) => value.content).join("").trim();
  try {
    return JSON.parse(content) as unknown;
  } catch {
    const lines = content.split("\n").map((line) => line.trim()).filter(Boolean);
    if (!lines.length) return null;
    return lines.map((line) => JSON.parse(line) as unknown);
  }
}

function preferredCumulativeChunk<
  T extends {
    endSequence?: number;
    createdAt: string;
    objectKey: string;
    content: string;
  },
>(existing: T, candidate: T): T {
  if (existing.endSequence !== candidate.endSequence) {
    return (existing.endSequence ?? Number.MIN_SAFE_INTEGER)
      > (candidate.endSequence ?? Number.MIN_SAFE_INTEGER)
      ? existing
      : candidate;
  }
  const createdAtOrder = existing.createdAt.localeCompare(candidate.createdAt);
  if (createdAtOrder !== 0) return createdAtOrder > 0 ? existing : candidate;
  const objectKeyOrder = existing.objectKey.localeCompare(candidate.objectKey);
  if (objectKeyOrder !== 0) return objectKeyOrder > 0 ? existing : candidate;
  return existing.content.localeCompare(candidate.content) >= 0 ? existing : candidate;
}

function stripChunkHeader(content: string): string {
  const newline = content.indexOf("\n");
  return newline < 0 ? "" : content.slice(newline + 1);
}


function artifactDownloadName(
  category: ArtifactCategory,
  artifactId: string,
): string {
  const safeId = artifactId.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 160);
  return `faultline-${category}-${safeId}.${artifactExtensions[category]}`;
}
