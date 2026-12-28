import {
  createHash,
  randomBytes,
  randomUUID,
  timingSafeEqual,
} from "node:crypto";
import {
  MAX_ODIN_REOPENINGS,
  ObservedErrorSchema,
  OdinReopeningSchema,
  type ArtifactRecord,
} from "@faultline/contracts";
import type { StoreContext } from "./store-context.js";
import { odinReportFingerprint } from "./odin-report-identity.js";
import { investigationsForIncident } from "./store-combined-incidents.js";
import {
  appendAudit,
  desiredStateFor,
  recordErrorInDocument,
} from "./store-data.js";
import {
  OdinSourceInput,
  type OdinReopeningRequest,
  type OdinSource,
  type OdinReport,
} from "./odin-ingestion-data.js";
import { ODIN_REOPENED_LABEL } from "./odin-reopening.js";
import { assertTenantQuota } from "./tenant-limits.js";

const hash = (value: string) =>
  createHash("sha256").update(value).digest("hex");
export function publicOdinSource({
  tokenHash: _tokenHash,
  ...source
}: OdinSource) {
  return source;
}
export class OdinIngestionStore {
  constructor(private readonly context: StoreContext) {}

  async resolution(source: OdinSource, reportId: string) {
    const { organizationId } = source;
    const { odinReceipts } = await this.context.read({
      organizationId,
      collections: ["odinReceipts"],
    });
    const receipt = odinReceipts.find((item) =>
      item.organizationId === organizationId && item.sourceId === source.id
      && item.reportId === reportId);
    if (!receipt) return undefined;
    const result = { reportId, incidentId: receipt.incidentId, merged: false };
    // Odin polls every open report, so read only this incident and its own
    // investigations instead of the tenant's whole incident and job history.
    const data = await this.context.readConsoleDetail({ organizationId, incidentId: receipt.incidentId });
    const incident = data.incidents.find((item) =>
      item.organizationId === organizationId && item.id === receipt.incidentId);
    if (!incident || incident.duplicateOfIncidentId) return result;
    const job = investigationsForIncident(data.jobs, incident.id, organizationId)
      .find((item) => item.incidentId === incident.id
        || incident.combinedInvestigation?.jobId === item.id);
    // A merge from an investigation that began before the latest reopening
    // predates the reporter's new evidence, so it cannot resolve the report.
    const reopenedAt = incident.odinReopenings?.at(-1)?.receivedAt;
    if (!job || job.state !== "complete"
      || (reopenedAt && Date.parse(job.createdAt) <= Date.parse(reopenedAt))) return result;
    const changes = job.providerReferences.filter((reference) =>
      reference.kind === "pull-request" || reference.kind === "merge-request");
    if (!changes.length || changes.some((reference) =>
      reference.organizationId !== organizationId || reference.status !== "MERGED"
      || reference.url.length > 2_000
      || !["https:", "http:"].includes(new URL(reference.url).protocol))) return result;
    const reference = changes[0]!;
    return {
      ...result,
      merged: true,
      mergeId: reference.url,
      pullRequest: {
        url: reference.url,
        ...(reference.title ? { title: reference.title.slice(0, 1_000) } : {}),
      },
      ...(job.engineSummary ? { fixSummary: job.engineSummary.slice(0, 12_000) } : {}),
    };
  }

  async reports(organizationId: string, incidentId: string) {
    const data = await this.context.read({
      organizationId,
      collections: ["odinReceipts"],
    });
    return data.odinReceipts.filter(
      (receipt) =>
        receipt.organizationId === organizationId &&
        receipt.incidentId === incidentId,
    );
  }

  // Adds a reopened report's evidence to its incident and reopens a closed
  // incident. Investigations are never started here; an operator restarts one.
  async reopen(
    source: OdinSource,
    reportId: string,
    input: OdinReopeningRequest,
    artifact: ArtifactRecord,
  ) {
    const { organizationId } = source;
    const receiptId = hash(
      `${source.odinTenantId}:${source.odinProjectId}:${reportId}`,
    );
    const owned = (item: { id: string; organizationId: string; sourceId: string }) =>
      item.id === receiptId && item.organizationId === organizationId && item.sourceId === source.id;
    const found = (await this.context.read({ organizationId, collections: ["odinReceipts"] }))
      .odinReceipts.find(owned);
    if (!found) return undefined;
    return this.context.mutate((data) => {
      const current = data.odinSources.find(
        (item) => item.id === source.id && item.organizationId === organizationId,
      );
      if (!current?.enabled || current.tokenHash !== source.tokenHash)
        throw new Error("Odin source changed. Retry with its current connection.");
      const receipt = data.odinReceipts.find(owned);
      const incident = receipt && data.incidents.find((item) =>
        item.id === receipt.incidentId && item.organizationId === organizationId);
      if (!incident) throw new Error("The incident for this report no longer exists.");
      const reopenings = incident.odinReopenings ?? [];
      const previous = reopenings.find((item) => item.id === input.reopeningId);
      if (previous) return { incident, reopening: previous, replayed: true };
      if (reopenings.length >= MAX_ODIN_REOPENINGS)
        throw new Error("This report has reached its reopening limit.");
      assertTenantQuota(
        "artifacts",
        data.artifacts.filter((item) => item.organizationId === organizationId).length,
        1,
        this.context.tenantLimits.artifacts,
      );
      const now = new Date().toISOString();
      data.artifacts.push({ ...artifact, incidentId: incident.id });
      const reopening = OdinReopeningSchema.parse({
        id: input.reopeningId,
        reportId,
        artifactId: artifact.id,
        reason: input.reason,
        reopenedAt: input.reopenedAt,
        receivedAt: now,
        ...(input.reopenedBy ? { reopenedBy: input.reopenedBy } : {}),
        attachmentCount: input.evidence.attachments?.length ?? 0,
      });
      incident.odinReopenings = [...reopenings, reopening];
      // The bug was seen again, so the incident sorts as recently active.
      incident.lastSeenAt = now;
      const closed = incident.state === "closed";
      if (closed) {
        incident.state = "open";
        incident.closure = undefined;
      }
      incident.timeline.unshift({
        id: randomUUID(),
        at: now,
        kind: "status",
        label: ODIN_REOPENED_LABEL,
        detail: `${closed ? "Incident reopened with" : "Added"} new reporter evidence. Restart the investigation to use it.`,
      });
      incident.timeline = incident.timeline.slice(0, 60);
      appendAudit(data, {
        organizationId,
        actor: `odin:${source.id}`,
        action: "odin-report.reopen",
        targetType: "incident",
        targetId: incident.id,
        outcome: "succeeded",
        correlationId: incident.correlationId,
        traceId: incident.traceId,
      });
      return { incident, reopening, replayed: false };
    }, {
      organizationId,
      collections: ["odinSources", "odinReceipts", "incidents", "artifacts", "audits"],
      appendOnlyCollections: ["audits"],
      locks: [
        { collection: "incidents", ids: [found.incidentId] },
        { collection: "artifacts" },
      ],
    });
  }

  async list(organizationId: string) {
    const data = await this.context.read({
      organizationId,
      collections: ["odinSources"],
    });
    return data.odinSources
      .filter((source) => source.organizationId === organizationId)
      .map(publicOdinSource);
  }

  async authenticate(organizationId: string, sourceId: string, token: string) {
    if (!token || token.length > 256) return undefined;
    const data = await this.context.read({
      organizationId,
      collections: ["odinSources"],
    });
    const source = data.odinSources.find(
      (item) =>
        item.organizationId === organizationId &&
        item.id === sourceId &&
        item.enabled,
    );
    return source &&
      timingSafeEqual(Buffer.from(hash(token)), Buffer.from(source.tokenHash))
      ? source
      : undefined;
  }

  async save(
    organizationId: string,
    actor: string,
    input: unknown,
    id?: string,
    rotate = false,
  ) {
    const parsed = OdinSourceInput.parse(input);
    const token = randomBytes(32).toString("base64url");
    return this.context.mutate(
      (data) => {
        const previous = id
          ? data.odinSources.find(
              (item) =>
                item.id === id && item.organizationId === organizationId,
            )
          : undefined;
        if (id && !previous) throw new Error("Odin source not found.");
        const desired = desiredStateFor(data, organizationId);
        if (
          !desired?.configuration.repositories.some(
            (repo) => repo.slug === parsed.repositorySlug,
          )
        )
          throw new Error("Choose a repository configured in this tenant.");
        if (
          previous &&
          (previous.odinTenantId !== parsed.odinTenantId ||
            previous.odinProjectId !== parsed.odinProjectId ||
            previous.reporterOrigin !== parsed.reporterOrigin)
        )
          throw new Error(
            "Create a new source to change its Odin identity or reporting origin.",
          );
        if (
          data.odinSources.some(
            (source) =>
              source.id !== id &&
              source.organizationId === organizationId &&
              source.odinTenantId === parsed.odinTenantId &&
              source.odinProjectId === parsed.odinProjectId,
          )
        )
          throw new Error("This Odin project already has a source.");
        const source = {
          ...parsed,
          organizationId,
          id: id ?? `odin_${randomUUID()}`,
          tokenHash: !previous || rotate ? hash(token) : previous.tokenHash,
          updatedAt: new Date().toISOString(),
        };
        data.odinSources = data.odinSources.filter(
          (item) =>
            item.id !== source.id || item.organizationId !== organizationId,
        );
        data.odinSources.push(source);
        appendAudit(data, {
          organizationId,
          actor,
          action: rotate ? "odin-source.rotate" : "odin-source.save",
          targetType: "odin-source",
          targetId: source.id,
          outcome: "succeeded",
        });
        return {
          source: publicOdinSource(source),
          ...(!previous || rotate ? { token } : {}),
        };
      },
      {
        organizationId,
        collections: ["odinSources", "repositoryDesiredStates", "audits"],
        locks: [{ collection: "odinSources" }],
        appendOnlyCollections: ["audits"],
      },
    );
  }

  async ingest(
    source: OdinSource,
    report: OdinReport,
    artifact: ArtifactRecord,
  ) {
    const receiptId = hash(
      `${source.odinTenantId}:${source.odinProjectId}:${report.reportId}`,
    );
    const error = ObservedErrorSchema.parse({
      organizationId: source.organizationId,
      source: "manual",
      service: `odin:${source.odinProjectId}`,
      environment: "production",
      severity:
        report.priority === "Urgent"
          ? "critical"
          : report.priority === "Low"
            ? "warning"
            : "error",
      message: report.description,
      occurredAt: report.capturedAt,
      repository: { slug: source.repositorySlug },
      attributes: {
        ingestion: "odin",
        reportId: report.reportId,
        reportUrl: report.reportUrl,
        odinProjectId: source.odinProjectId,
        evidenceArtifactId: artifact.id,
      },
    });
    const result = await this.context.mutateIncidentIngestion(
      {
        organizationId: source.organizationId,
        fingerprint: odinReportFingerprint(receiptId),
        repositorySlug: source.repositorySlug,
        service: error.service,
        environment: error.environment,
        odin: { sourceId: source.id, receiptId },
      },
      (data, pendingCount) => {
        const current = data.odinSources.find(
          (item) =>
            item.id === source.id &&
            item.organizationId === source.organizationId,
        );
        if (
          !current?.enabled ||
          current.tokenHash !== source.tokenHash ||
          current.repositorySlug !== source.repositorySlug
        )
          throw new Error(
            "Odin source changed. Retry with its current connection.",
          );
        const previous = data.odinReceipts.find(
          (item) =>
            item.id === receiptId &&
            item.organizationId === source.organizationId,
        );
        if (previous) return { receipt: previous, replayed: true };
        const desired = desiredStateFor(data, source.organizationId);
        if (
          !desired?.configuration.repositories.some(
            (repo) => repo.slug === source.repositorySlug,
          )
        )
          throw new Error("The mapped repository is no longer configured.");
        const recorded = recordErrorInDocument(
          data,
          error,
          this.context.recurrenceWindowMinutes,
          {
            correlationId: `cor_odin_${receiptId}`,
            traceId: `trace_${randomUUID()}`,
            odinReceiptId: receiptId,
          },
          this.context.tenantLimits.pendingTriage,
          pendingCount,
        );
        data.artifacts.push({ ...artifact, incidentId: recorded.incident.id });
        const receipt = {
          id: receiptId,
          sourceId: source.id,
          organizationId: source.organizationId,
          reportId: report.reportId,
          incidentId: recorded.incident.id,
          artifactId: artifact.id,
          updatedAt: new Date().toISOString(),
        };
        data.odinReceipts.push(receipt);
        return {
          receipt,
          replayed: false,
          incident: recorded.incident,
          triageTask: recorded.triageTask,
        };
      },
    );
    if (result.triageTask)
      this.context.notifyDeveloperWorkAvailable(source.organizationId);
    return result;
  }
}
