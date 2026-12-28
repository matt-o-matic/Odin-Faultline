import type { Pool, PoolClient } from "pg";
import { retryPostgresTransaction } from "./postgres-transaction-retry.js";
import {
  appendOutboxChanges,
  syncNormalizedTables,
} from "./state-backend-sync.js";
import { setTenantScope } from "./state-backend-transaction-scope.js";
import type {
  IncidentIngestionWorksetInput,
  StateLockCollection,
} from "./state-backend-types.js";

export async function transactionPostgresIncidentIngestion<T>(
  pool: Pool,
  instanceId: string,
  input: IncidentIngestionWorksetInput,
  operation: (document: unknown) => { document: unknown; result: T },
): Promise<T> {
  return retryPostgresTransaction(async () => {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await setTenantScope(client, input.organizationId);
      // Different fingerprints still compete for the same tenant triage
      // allowance. Serialize only that admission decision, then retain the
      // fingerprint lock for recurrence and duplicate convergence.
      await client.query(
        "SELECT pg_advisory_xact_lock(hashtextextended($1, 0))",
        [`faultline-resource-limit:${input.organizationId}:pendingTriage`],
      );
      await client.query(
        "SELECT pg_advisory_xact_lock(hashtextextended($1, 0))",
        [`faultline-incident-ingestion:${input.organizationId}:${input.fingerprint}`],
      );

      const azureRows = input.azureDevOps
        ? await readAzureRows(client, {
            ...input,
            azureDevOps: input.azureDevOps,
          })
        : { intakes: [], links: [], incidentIds: [] };
      const incidents = await readIncidentWorkset(
        client,
        input,
        azureRows.incidentIds,
      );
      const incidentIds = incidents.map((document) => String(document.id));
      const triageTasks = incidentIds.length
        ? await documents(client, `
            SELECT document FROM faultline_triage_tasks
            WHERE organization_id = $1
              AND document->>'incidentId' = ANY($2::text[])
              AND document->>'state' IN ('queued', 'claimed')
            ORDER BY id FOR UPDATE
          `, [input.organizationId, incidentIds])
        : [];
      const pendingTriage = await client.query<{ count: string }>(`
        SELECT count(*)::text AS count FROM faultline_triage_tasks
        WHERE organization_id = $1
          AND document->>'state' IN ('queued', 'claimed')
      `, [input.organizationId]);
      const desiredStates = await documents(client, `
        SELECT document FROM faultline_desired_states
        WHERE organization_id = $1
        ORDER BY updated_at DESC, id DESC
        LIMIT 1
      `, [input.organizationId]);
      const eventReceipts = input.eventReceiptId
        ? await documents(client, `
            SELECT document FROM faultline_event_receipts
            WHERE organization_id = $1 AND id = $2 FOR UPDATE
          `, [input.organizationId, input.eventReceiptId])
        : [];
      const odinSources = input.odin ? await documents(client, "SELECT document FROM faultline_odin_sources WHERE organization_id = $1 AND id = $2 FOR UPDATE", [input.organizationId, input.odin.sourceId]) : [];
      const odinReceipts = input.odin ? await documents(client, "SELECT document FROM faultline_odin_receipts WHERE organization_id = $1 AND id = $2 FOR UPDATE", [input.organizationId, input.odin.receiptId]) : [];
      const before = {
        schemaVersion: 20,
        incidents,
        triageTasks,
        repositoryDesiredStates: desiredStates,
        azureDevOpsIntakes: azureRows.intakes,
        azureDevOpsWorkItemLinks: azureRows.links,
        eventReceipts, odinSources, odinReceipts, artifacts: [],
        _pendingTriageCount: Number(pendingTriage.rows[0]?.count ?? 0),
      };
      const beforeSnapshot = structuredClone(before);
      const outcome = operation(before);
      const document = outcome.document as Record<string, unknown>;
      const selected = new Set<StateLockCollection>([
        "incidents",
        "triageTasks",
        ...(input.azureDevOps
          ? [
              "azureDevOpsIntakes" as const,
              "azureDevOpsWorkItemLinks" as const,
            ]
          : []),
        ...(input.eventReceiptId ? ["eventReceipts" as const] : []),
        ...(input.odin ? ["odinReceipts", "artifacts"] as const : []),
      ]);
      const restrictedIds = new Map<string, ReadonlySet<string>>([
        ["incidents", ids(document.incidents)],
        ["odinReceipts", ids(document.odinReceipts)],
        ["artifacts", ids(document.artifacts)],
        ["triageTasks", ids(document.triageTasks)],
        ...(input.azureDevOps
          ? [
              ["azureDevOpsIntakes", new Set([input.azureDevOps.intakeId])],
              ["azureDevOpsWorkItemLinks", new Set([input.azureDevOps.linkId])],
            ] as Array<[string, ReadonlySet<string>]>
          : []),
        ...(input.eventReceiptId
          ? [["eventReceipts", new Set([input.eventReceiptId])]] as Array<[
              string,
              ReadonlySet<string>,
            ]>
          : []),
      ]);
      await syncNormalizedTables(
        client,
        outcome.document,
        input.organizationId,
        beforeSnapshot,
        selected,
        new Set(),
        restrictedIds,
      );
      await appendOutboxChanges(
        client,
        beforeSnapshot,
        outcome.document,
        instanceId,
        selected,
        restrictedIds,
      );
      await client.query("COMMIT");
      return outcome.result;
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  });
}

async function readIncidentWorkset(
  client: PoolClient,
  input: IncidentIngestionWorksetInput,
  linkedIncidentIds: string[],
): Promise<Record<string, unknown>[]> {
  const exact = await documents(client, `
    SELECT document FROM faultline_incidents
    WHERE organization_id = $1
      AND (
        id = ANY($8::text[])
        OR document->>'fingerprint' = $2
        OR COALESCE(document->'fingerprintAliases', '[]'::jsonb) ? $2
        OR (
          $6 <> '' AND $7 <> ''
          AND document#>>'{email,receiptId}' = $6
          AND document#>>'{email,issueId}' = $7
        )
        OR (
          document ? 'suppressions'
          AND document#>>'{error,service}' = $4
          AND document#>>'{error,environment}' = $5
          AND COALESCE(document#>>'{error,repository,slug}', '') = $3
        )
        OR (
          document->>'duplicateOfIncidentId' IS NULL
          AND document->>'state' NOT IN ('closed', 'blocked')
          AND document#>>'{error,service}' = $4
          AND document#>>'{error,environment}' = $5
          AND COALESCE(document#>>'{error,repository,slug}', '') = $3
        )
      )
    ORDER BY
      CASE
        WHEN id = ANY($8::text[]) THEN 0
        WHEN document->>'fingerprint' = $2 THEN 1
        WHEN COALESCE(document->'fingerprintAliases', '[]'::jsonb) ? $2 THEN 2
        WHEN document#>>'{email,receiptId}' = $6
          AND document#>>'{email,issueId}' = $7 THEN 3
        WHEN document ? 'suppressions' THEN 4
        ELSE 5
      END,
      document->>'lastSeenAt' DESC,
      id
    LIMIT 128
    FOR UPDATE
  `, [
    input.organizationId,
    input.fingerprint,
    input.repositorySlug ?? "",
    input.service,
    input.environment,
    input.email?.receiptId ?? "",
    input.email?.issueId ?? "",
    linkedIncidentIds,
  ]);
  const referencedIds = [...new Set(exact.flatMap((document) =>
    typeof document.duplicateOfIncidentId === "string"
      ? [document.duplicateOfIncidentId]
      : []))];
  const primaryIds = exact.flatMap((document) =>
    typeof document.id === "string" && !document.duplicateOfIncidentId
      ? [document.id]
      : []);
  const related = referencedIds.length || primaryIds.length
    ? await documents(client, `
        SELECT document FROM faultline_incidents
        WHERE organization_id = $1
          AND (
            id = ANY($2::text[])
            OR document->>'duplicateOfIncidentId' = ANY($3::text[])
          )
        ORDER BY id
        LIMIT 256
        FOR UPDATE
      `, [input.organizationId, referencedIds, primaryIds])
    : [];
  const unique = new Map<string, Record<string, unknown>>();
  for (const document of [...exact, ...related]) {
    if (typeof document.id === "string") unique.set(document.id, document);
  }
  return [...unique.values()];
}

async function readAzureRows(
  client: PoolClient,
  input: IncidentIngestionWorksetInput & {
    azureDevOps: NonNullable<IncidentIngestionWorksetInput["azureDevOps"]>;
  },
): Promise<{
  intakes: Record<string, unknown>[];
  links: Record<string, unknown>[];
  incidentIds: string[];
}> {
  const [intakes, links] = await Promise.all([
    documents(client, `
      SELECT document FROM faultline_azure_devops_intakes
      WHERE organization_id = $1 AND id = $2 FOR UPDATE
    `, [input.organizationId, input.azureDevOps.intakeId]),
    documents(client, `
      SELECT document FROM faultline_azure_devops_work_item_links
      WHERE organization_id = $1 AND id = $2 FOR UPDATE
    `, [input.organizationId, input.azureDevOps.linkId]),
  ]);
  return {
    intakes,
    links,
    incidentIds: links.flatMap((link) =>
      typeof link.incidentId === "string" ? [link.incidentId] : []),
  };
}

async function documents(
  client: PoolClient,
  sql: string,
  parameters: unknown[],
): Promise<Record<string, unknown>[]> {
  const result = await client.query<{ document: Record<string, unknown> }>(
    sql,
    parameters,
  );
  return result.rows.map((row) => row.document);
}

function ids(input: unknown): ReadonlySet<string> {
  if (!Array.isArray(input)) return new Set();
  return new Set(input.flatMap((item) =>
    item && typeof item === "object" && typeof item.id === "string"
      ? [item.id]
      : []));
}
