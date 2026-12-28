import type { Pool, PoolClient } from "pg";
import { retryPostgresTransaction } from "./postgres-transaction-retry.js";
import { readNormalizedDocument } from "./state-backend-reader.js";
import {
  appendOutboxChanges,
  syncNormalizedTables,
} from "./state-backend-sync.js";
import {
  lockTransaction,
  restrictedWriteIds,
  setTenantScope,
  writeCollections,
} from "./state-backend-transaction-scope.js";
import type {
  StateLockCollection,
  StateTransactionScope,
} from "./state-backend-types.js";

export async function transactionPostgresJobWorkset<T>(
  pool: Pool,
  instanceId: string,
  organizationId: string,
  jobId: string,
  incidentId: string,
  includeT3SessionRecords: boolean,
  operation: (document: unknown) => { document: unknown; result: T },
  claimantId?: string,
  includeCommands = false,
): Promise<T> {
  return retryPostgresTransaction(async () => {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await setTenantScope(client, organizationId);
      if (claimantId) {
        await client.query(
          "SELECT pg_advisory_xact_lock(hashtextextended($1, 0))",
          [`faultline-job-claim:${organizationId}:${claimantId}`],
        );
      }
      const approvalIds = await approvalIdsForJob(
        client,
        organizationId,
        jobId,
      );
      const incidentIds = [...new Set([
        incidentId,
        ...(await combinedIncidentIdsForJob(client, organizationId, jobId)),
      ])];
      const scope = jobWorksetScope({
        organizationId,
        jobId,
        incidentIds,
        approvalIds,
        includeT3SessionRecords,
        includeCommands,
      });
      await lockTransaction(client, scope);
      const lockedApprovalIds = await approvalIdsForJob(
        client,
        organizationId,
        jobId,
      );
      if (!sameIds(approvalIds, lockedApprovalIds)) {
        throw Object.assign(
          new Error("The approval workset changed while locking the job."),
          { code: "40001" },
        );
      }
      const appendOnly = new Set<StateLockCollection>(["audits"]);
      const restrictedIds = new Map(restrictedWriteIds(scope) ?? []);
      restrictedIds.set("approvals", new Set(approvalIds));
      const readableCollections = scope.collections?.filter(
        (collection) => !appendOnly.has(collection),
      );
      const before = await readNormalizedDocument(
        client,
        organizationId,
        readableCollections,
        restrictedIds,
      );
      if (claimantId) {
        const activeJobs = await client.query<{ document: Record<string, unknown> }>(`
          SELECT document FROM faultline_jobs
          WHERE organization_id = $1
            AND document->>'claimedBy' = $2
            AND document->>'state' <> 'queued'
            AND document->>'state' NOT IN ('duplicate', 'possible-duplicate', 'blocked', 'cancelled', 'failed', 'complete')
            AND (document->>'leaseExpiresAt')::timestamptz > now()
          ORDER BY id
        `, [organizationId, claimantId]);
        (before as { jobs: Record<string, unknown>[] }).jobs.push(
          ...activeJobs.rows.map((row) => row.document),
        );
      }
      (before as Record<string, unknown>).audits = [];
      const beforeSnapshot = structuredClone(before);
      const outcome = operation(before);
      const selected = writeCollections(scope, appendOnly);
      await syncNormalizedTables(
        client,
        outcome.document,
        organizationId,
        beforeSnapshot,
        selected,
        appendOnly,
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

function jobWorksetScope(input: {
  organizationId: string;
  jobId: string;
  incidentIds: string[];
  approvalIds: string[];
  includeT3SessionRecords: boolean;
  includeCommands: boolean;
}): StateTransactionScope {
  return {
    organizationId: input.organizationId,
    collections: [
      "jobs",
      ...(input.includeCommands ? ["agents" as const, "commands" as const] : []),
      ...(input.includeT3SessionRecords
        ? ["t3SessionRecords" as const]
        : []),
      "incidents",
      "approvals",
      "audits",
    ],
    appendOnlyCollections: ["audits"],
    locks: [
      { collection: "jobs", ids: [input.jobId] },
      ...(input.includeCommands ? [{ collection: "commands" as const }] : []),
      ...(input.includeT3SessionRecords
        ? [{ collection: "t3SessionRecords" as const }]
        : []),
      { collection: "incidents", ids: input.incidentIds },
      ...(input.approvalIds.length
        ? [{ collection: "approvals" as const, ids: input.approvalIds }]
        : []),
    ],
  };
}

async function approvalIdsForJob(
  client: Pick<PoolClient, "query">,
  organizationId: string,
  jobId: string,
): Promise<string[]> {
  const result = await client.query<{ id: string }>(
    `SELECT id FROM faultline_approvals
     WHERE organization_id = $1
       AND document->>'jobId' = $2
     ORDER BY id`,
    [organizationId, jobId],
  );
  return result.rows.map((row) => row.id);
}

async function combinedIncidentIdsForJob(
  client: Pick<PoolClient, "query">,
  organizationId: string,
  jobId: string,
): Promise<string[]> {
  const result = await client.query<{ ids: unknown }>(
    `SELECT document->'combinedIncidentIds' AS ids FROM faultline_jobs
     WHERE organization_id = $1 AND id = $2
     LIMIT 1`,
    [organizationId, jobId],
  );
  const ids = result.rows[0]?.ids;
  return Array.isArray(ids)
    ? ids.filter((id): id is string => typeof id === "string" && id.length > 0)
    : [];
}

function sameIds(left: string[], right: string[]): boolean {
  return left.length === right.length
    && left.every((id, index) => id === right[index]);
}
