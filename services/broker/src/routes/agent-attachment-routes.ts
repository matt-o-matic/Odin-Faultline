import { createHash } from "node:crypto";
import {
  OPERATOR_ATTACHMENT_ARTIFACT_CATEGORY,
  type AgentInventory,
  type Incident,
  type InvestigationJob,
} from "@faultline/contracts";
import { OdinAttachments } from "../odin-ingestion-data.js";
import type { BrokerRouteContext } from "./route-context.js";

// One investigation receives at most 20 files totalling 10 MiB, the bound that
// installed Developers enforce (services/developer-agent/src/investigation-evidence.ts).
// A Bug Reporter report may carry 25 MiB, so files past either bound are named, not sent.
const MAX_FILES = 20;
const MAX_TOTAL_BYTES = 10 * 1024 * 1024;
// The largest Bug Reporter report request, which is also the largest stored bundle.
export const ODIN_REPORT_BYTES = 128 * 1024 * 1024;
const MAX_BUNDLE_BYTES = ODIN_REPORT_BYTES;
const MAX_OPERATOR_ATTACHMENTS = 500;
const INACTIVE_STATES = new Set(["blocked", "cancelled", "failed", "complete", "duplicate", "possible-duplicate"]);

type Store = BrokerRouteContext["store"];
type Storage = BrokerRouteContext["artifactStorage"];
export type RetainedOdinBundle =
  | { status: 200; bytes: Buffer; sha256: string }
  | { status: 404 | 409 | 413 };

/** The job only while this Developer holds its live lease. */
export async function leasedDeveloperJob(
  store: Store,
  agent: Pick<AgentInventory, "id" | "organizationId">,
  jobId: string,
): Promise<InvestigationJob | undefined> {
  const job = await store.getJob(jobId, agent.organizationId);
  if (!job || job.organizationId !== agent.organizationId
    || job.claimedBy !== agent.id
    || !job.leaseExpiresAt || job.leaseExpiresAt <= new Date().toISOString()
    || INACTIVE_STATES.has(job.state)) return undefined;
  return job;
}

/** A retained Bug Reporter bundle of the incident, with its recorded digest verified. */
export async function loadOdinBundle(
  store: Store,
  artifactStorage: Storage,
  organizationId: string,
  incidentId: string,
  artifactId: string,
): Promise<RetainedOdinBundle> {
  const artifact = await store.getArtifact(organizationId, artifactId);
  if (!artifact || artifact.organizationId !== organizationId
    || artifact.incidentId !== incidentId
    || artifact.category !== "normalized-event"
    || artifact.contentType !== "application/json"
    || !(Date.parse(artifact.expiresAt) > Date.now())) return { status: 404 };
  if (artifact.byteLength > MAX_BUNDLE_BYTES) return { status: 413 };
  const bytes = await artifactStorage.get(artifact.objectKey);
  if (bytes.byteLength > MAX_BUNDLE_BYTES) return { status: 413 };
  if (createHash("sha256").update(bytes).digest("hex") !== artifact.sha256) return { status: 409 };
  return { status: 200, bytes: Buffer.from(bytes), sha256: artifact.sha256 };
}

type Origin = "odin-report" | "odin-reopening" | "operator";
interface Candidate {
  origin: Origin;
  incidentId: string;
  filename: string;
  mediaType: string;
  size: number;
  sha256: string;
  data?: string;
  objectKey?: string;
}

/**
 * Files a reporter or operator attached to the job's incidents, for the
 * Developer that holds the job. Only the job's own incidents are read; URLs or
 * paths inside a report are never followed.
 */
export function registerAgentAttachmentRoutes(context: BrokerRouteContext) {
  const { app, store, artifactStorage, authenticatedDeveloper } = context;
  app.get<{ Params: { jobId: string } }>(
    "/api/agent/jobs/:jobId/attachments",
    async (request, reply) => {
      const agent = await authenticatedDeveloper(request, reply);
      if (!agent) return;
      const job = await leasedDeveloperJob(store, agent, request.params.jobId);
      if (!job) return reply.code(404).send({ error: "Authorized attachments are unavailable." });
      const organizationId = agent.organizationId;
      const candidates: Candidate[] = [];
      for (const incidentId of new Set([job.incidentId, ...(job.combinedIncidentIds ?? [])])) {
        const incident = await store.getIncident(incidentId, organizationId);
        if (!incident) continue;
        const odin = await odinCandidates(incident, organizationId);
        if (typeof odin === "number") {
          return reply.code(odin).send({ error: "Bug Reporter attachment integrity changed." });
        }
        candidates.push(...odin, ...await operatorCandidates(incident.id, organizationId));
      }
      const seen = new Set<string>();
      const selected: Candidate[] = [];
      const omitted: Array<Omit<Candidate, "data" | "objectKey">> = [];
      let total = 0;
      for (const candidate of candidates) {
        // The same file attached to a report and its reopening is sent once.
        if (seen.has(candidate.sha256)) continue;
        seen.add(candidate.sha256);
        if (selected.length < MAX_FILES && total + candidate.size <= MAX_TOTAL_BYTES) {
          selected.push(candidate);
          total += candidate.size;
        } else {
          const { data: _data, objectKey: _objectKey, ...listed } = candidate;
          omitted.push(listed);
        }
      }
      const attachments = [];
      for (const { objectKey, data, ...attachment } of selected) {
        const bytes = data === undefined
          ? Buffer.from(await artifactStorage.get(objectKey!))
          : Buffer.from(data, "base64");
        if (bytes.byteLength !== attachment.size
          || createHash("sha256").update(bytes).digest("hex") !== attachment.sha256) {
          return reply.code(409).send({ error: "Attachment integrity changed." });
        }
        attachments.push({ ...attachment, data: data ?? bytes.toString("base64") });
      }
      const body = Buffer.from(JSON.stringify({ jobId: job.id, attachments, omitted }));
      return reply.header("cache-control", "private, no-store")
        .header("x-faultline-evidence-sha256", createHash("sha256").update(body).digest("hex"))
        .type("application/json").send(body);
    },
  );

  // Newest reopening first, then the original report, as investigations read them.
  async function odinCandidates(incident: Incident, organizationId: string): Promise<Candidate[] | 409 | 413> {
    const attributes = incident.error.attributes ?? {};
    if (attributes.ingestion !== "odin") return [];
    const receipts = await store.odin.reports(organizationId, incident.id);
    const bundles: Array<{ artifactId: string; origin: Origin }> = [
      ...(incident.odinReopenings ?? [])
        .filter((reopening) => reopening.reportId === attributes.reportId)
        .reverse()
        .map((reopening) => ({ artifactId: reopening.artifactId, origin: "odin-reopening" as const })),
      ...(typeof attributes.evidenceArtifactId === "string"
        && receipts.some((receipt) => receipt.artifactId === attributes.evidenceArtifactId)
        ? [{ artifactId: attributes.evidenceArtifactId, origin: "odin-report" as const }]
        : []),
    ];
    const candidates: Candidate[] = [];
    for (const bundle of bundles) {
      const loaded = await loadOdinBundle(store, artifactStorage, organizationId, incident.id, bundle.artifactId);
      // Retention may have removed a bundle; its report text remains on the incident.
      if (loaded.status === 404) continue;
      if (loaded.status !== 200) return loaded.status;
      const report = JSON.parse(loaded.bytes.toString("utf8")) as { evidence?: { attachments?: unknown } };
      const parsed = OdinAttachments.safeParse(report.evidence?.attachments ?? []);
      if (!parsed.success) return 409;
      candidates.push(...parsed.data.map((file) => ({
        origin: bundle.origin,
        incidentId: incident.id,
        filename: file.filename,
        mediaType: file.mediaType,
        size: file.size,
        sha256: file.sha256,
        data: file.data,
      })));
    }
    return candidates;
  }

  async function operatorCandidates(incidentId: string, organizationId: string): Promise<Candidate[]> {
    const candidates: Candidate[] = [];
    let cursor: string | undefined;
    do {
      const page = await store.listArtifactPage({
        organizationId,
        incidentId,
        categories: [OPERATOR_ATTACHMENT_ARTIFACT_CATEGORY],
        cursor,
        limit: 100,
      });
      for (const artifact of page.items) {
        if (artifact.category !== OPERATOR_ATTACHMENT_ARTIFACT_CATEGORY
          || artifact.incidentId !== incidentId
          || !(Date.parse(artifact.expiresAt) > Date.now())) continue;
        candidates.push({
          origin: "operator",
          incidentId,
          filename: artifact.filename ?? `${artifact.id}.bin`,
          mediaType: artifact.contentType,
          size: artifact.byteLength,
          sha256: artifact.sha256,
          objectKey: artifact.objectKey,
        });
      }
      cursor = page.nextCursor;
    } while (cursor && candidates.length < MAX_OPERATOR_ATTACHMENTS);
    return candidates;
  }
}
