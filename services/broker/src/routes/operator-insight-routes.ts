import { z } from "zod";
import { EmailIngestionConfigurationSchema } from "@faultline/contracts";
import { validateEmailFilters } from "../email-intake/email-filters.js";
import {
  dryRunEmailFilters,
  EMAIL_FILTER_DRY_RUN_WINDOW_DAYS,
  recentEmailIntakesForDryRun,
} from "../email-intake/email-filter-dry-run.js";
import { OdinReceiptRecord } from "../odin-ingestion-data.js";
import { summarizeRunBlockers } from "../run-blockers.js";
import type { BrokerRouteContext } from "./route-context.js";

const OdinReportPageQuerySchema = z.object({
  page: z.coerce.number().int().min(1).max(10_000).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(25),
}).strict();

/**
 * Read-only summaries over existing data: what a run waits on, every Bug
 * Reporter submission in the tenant, and a proposed email filter set
 * evaluated against recent mail. None of these routes write anything.
 */
export function registerOperatorInsightRoutes(
  context: BrokerRouteContext,
): void {
  const {
    app,
    store,
    requirePortalPermission,
    portalOrganization,
    safeError,
  } = context;

  app.get<{ Params: { id: string } }>("/api/jobs/:id/blockers", {
    preHandler: requirePortalPermission("investigations:view"),
  }, async (request, reply) => {
    const detail = await store.getRunDetail(
      request.params.id,
      portalOrganization(request),
    );
    if (!detail) return reply.code(404).send({ error: "Investigation not found" });
    return summarizeRunBlockers(detail);
  });

  app.get("/api/odin-reports", {
    preHandler: requirePortalPermission("incidents:view"),
  }, async (request, reply) => {
    const query = OdinReportPageQuerySchema.safeParse(request.query ?? {});
    if (!query.success) {
      return reply.code(400).send({ error: "page and pageSize (1-100) must be positive integers" });
    }
    const organizationId = portalOrganization(request);
    const data = await store.backend.read({
      organizationId,
      collections: ["odinReceipts", "odinSources", "incidents"],
    }) as { odinReceipts?: unknown[]; odinSources?: unknown[]; incidents?: unknown[] };
    const receipts = (data.odinReceipts ?? []).flatMap((value) => {
      const parsed = OdinReceiptRecord.safeParse(value);
      return parsed.success && parsed.data.organizationId === organizationId ? [parsed.data] : [];
    }).sort((left, right) =>
      right.updatedAt.localeCompare(left.updatedAt) || right.id.localeCompare(left.id));
    // Only display fields leave this route; source tokens stay in the store.
    const sources = new Map((data.odinSources ?? []).flatMap((value) => {
      const source = value as { id?: unknown; organizationId?: unknown; label?: unknown; repositorySlug?: unknown };
      return typeof source.id === "string" && source.organizationId === organizationId
        ? [[source.id, {
            label: typeof source.label === "string" ? source.label : undefined,
            repositorySlug: typeof source.repositorySlug === "string" ? source.repositorySlug : undefined,
          }] as const]
        : [];
    }));
    const { page, pageSize } = query.data;
    const pageReceipts = receipts.slice((page - 1) * pageSize, page * pageSize);
    const wanted = new Set(pageReceipts.map((receipt) => receipt.incidentId));
    const incidents = new Map((data.incidents ?? []).flatMap((value) => {
      const incident = value as Record<string, unknown>;
      return typeof incident.id === "string" && wanted.has(incident.id)
        && incident.organizationId === organizationId
        ? [[incident.id, {
            title: incident.title,
            state: incident.state,
            status: incident.status,
            severity: incident.severity,
          }] as const]
        : [];
    }));
    reply.header("cache-control", "private, no-store");
    return {
      items: pageReceipts.map((receipt) => ({
        receiptId: receipt.id,
        reportId: receipt.reportId,
        sourceId: receipt.sourceId,
        sourceLabel: sources.get(receipt.sourceId)?.label,
        repositorySlug: sources.get(receipt.sourceId)?.repositorySlug,
        incidentId: receipt.incidentId,
        // Retention may remove an incident while its receipt remains.
        incident: incidents.get(receipt.incidentId),
        evidenceArtifactId: receipt.artifactId,
        updatedAt: receipt.updatedAt,
      })),
      page,
      pageSize,
      total: receipts.length,
    };
  });

  // A POST only because the proposal is a request body. It reserves no
  // idempotency receipt and writes no assessment or audit.
  app.post("/api/email-ingestion/filters/dry-run", {
    preHandler: requirePortalPermission("email-intake:manage"),
  }, async (request, reply) => {
    const body = request.body as { emailIngestion?: unknown } | undefined;
    if (!body || typeof body !== "object" || Array.isArray(body)
      || Object.keys(body).some((key) => key !== "emailIngestion")) {
      return reply.code(400).send({ error: "A proposed emailIngestion configuration is required." });
    }
    const proposed = EmailIngestionConfigurationSchema.safeParse(body.emailIngestion);
    if (!proposed.success) {
      return reply.code(400).send({
        error: "The proposed email ingestion configuration is invalid.",
        issues: proposed.error.issues,
      });
    }
    try {
      validateEmailFilters(proposed.data.filters);
    } catch (error) {
      return reply.code(400).send({ error: safeError(error, "The proposed email filters are invalid.") });
    }
    const organizationId = portalOrganization(request);
    const evaluatedAt = new Date().toISOString();
    const since = new Date(Date.parse(evaluatedAt)
      - EMAIL_FILTER_DRY_RUN_WINDOW_DAYS * 86_400_000).toISOString();
    const [current, recent] = await Promise.all([
      store.listEmailConfiguration(organizationId, { includeRuntimeDetails: false }),
      recentEmailIntakesForDryRun(store, organizationId, since),
    ]);
    return dryRunEmailFilters({
      intakes: recent.intakes,
      current,
      proposed: proposed.data,
      evaluatedAt,
      since,
      truncated: recent.truncated,
    });
  });
}
