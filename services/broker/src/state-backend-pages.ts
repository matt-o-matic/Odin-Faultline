import { incidentColumnOrderSql, runColumnOrderSql } from "./list-sort.js";
import { attentionJobJoin, attentionPrioritySql, attentionReasonSql, operatorHoldSql } from "./incident-attention.js";
import type { Pool, PoolClient } from "pg";
import type { AuditPageQuery } from "@faultline/contracts";
import type { IncidentListOptions, JobListOptions } from "./store-list-options.js";
import type {
  IncidentDocumentPage,
  IncidentLinkedDuplicateDocumentPage,
  IncidentLinkedDuplicatePageRequest,
  JobDocumentPage,
} from "./state-backend-types.js";
import { setTenantScope } from "./state-backend-transaction-scope.js";

type Parameters = unknown[];

export async function listPostgresIncidentDocumentPage(
  pool: Pool,
  input: IncidentListOptions & { organizationId: string },
): Promise<IncidentDocumentPage> {
  return readOnly(pool, input.organizationId, async (client) => {
    const parameters: Parameters = [input.organizationId];
    const conditions = [
      "incident.organization_id = $1",
      "incident.document->>'duplicateOfIncidentId' IS NULL",
      "incident.document#>>'{combinedInvestigation,primaryIncidentId}' IS NULL",
    ];
    if (input.states?.length) {
      parameters.push(input.states);
      conditions.push(`incident.document->>'state' = ANY($${parameters.length}::text[])`);
    } else {
      conditions.push("incident.document->>'state' <> 'closed'");
    }
    if (input.attention || input.attentionReason) conditions.push(`${attentionPrioritySql} < 99`);
    if (input.attentionReason) conditions.push(`(${attentionReasonSql(input.attentionReason)})`);
    if (input.operatorHoldOnly) conditions.push(`${attentionPrioritySql} < 99 AND ${operatorHoldSql}`);
    if (input.sourceId) {
      parameters.push(input.sourceId);
      conditions.push(`incident.document#>>'{error,attributes,sourceId}' = $${parameters.length}`);
    }
    if (input.repositoryId) {
      parameters.push(input.repositoryId);
      conditions.push(`COALESCE(incident.document#>>'{repositoryOverride,slug}', incident.document#>>'{error,repository,slug}') = $${parameters.length}`);
    }
    if (input.statuses?.length) {
      parameters.push(input.statuses);
      conditions.push(`incident.document->>'status' = ANY($${parameters.length}::text[])`);
    }
    if (input.from) {
      parameters.push(input.from);
      conditions.push(`incident.document->>'lastSeenAt' >= $${parameters.length}`);
    }
    if (input.to) {
      parameters.push(input.to);
      conditions.push(`incident.document->>'lastSeenAt' <= $${parameters.length}`);
    }
    const query = input.query?.trim().toLowerCase();
    if (query) {
      parameters.push(`%${query}%`);
      const placeholder = `$${parameters.length}`;
      conditions.push(`(
        ${incidentTextMatch("incident", placeholder)}
        OR EXISTS (
          SELECT 1 FROM faultline_incidents duplicate
          WHERE duplicate.organization_id = incident.organization_id
            AND (duplicate.document->>'duplicateOfIncidentId' = incident.id
              OR duplicate.document#>>'{combinedInvestigation,primaryIncidentId}' = incident.id)
            AND ${incidentTextMatch("duplicate", placeholder)}
        )
      )`);
    }
    const memberFilters = conditions.slice(3).join(" AND ");
    const where = `${conditions.slice(0, 3).join(" AND ")} AND (
      (${memberFilters}) OR EXISTS (
        SELECT 1 FROM faultline_incidents combined
        WHERE combined.organization_id = incident.organization_id
          AND combined.document->>'duplicateOfIncidentId' IS NULL
          AND combined.document#>>'{combinedInvestigation,primaryIncidentId}' = incident.id
          AND (${memberFilters.replaceAll("incident.", "combined.")})
      )
    )`;
    const total = await client.query<{ total: string }>(
      `SELECT count(*)::text AS total FROM faultline_incidents incident ${attentionJobJoin} WHERE ${where}`,
      parameters,
    );
    parameters.push(input.pageSize, (input.page - 1) * input.pageSize);
    const page = await client.query<{ document: Record<string, unknown>; attention_job: Record<string, unknown> | null }>(`
      SELECT incident.document, attention_job.document AS attention_job
      FROM faultline_incidents incident ${attentionJobJoin}
      WHERE ${where}
      ORDER BY ${incidentOrder(input.sort, input.direction)}
      LIMIT $${parameters.length - 1} OFFSET $${parameters.length}
    `, parameters);
    const ids = page.rows.map((row) => String(row.document.id));
    const duplicateSummaries = ids.length
      ? await client.query<{
          incident_id: string;
          count: string;
          occurrences: string;
        }>(`
          SELECT document->>'duplicateOfIncidentId' AS incident_id,
                 count(*)::text AS count,
                 COALESCE(sum((document->>'occurrences')::integer), 0)::text AS occurrences
          FROM faultline_incidents
          WHERE organization_id = $1
            AND document->>'duplicateOfIncidentId' = ANY($2::text[])
          GROUP BY document->>'duplicateOfIncidentId'
        `, [input.organizationId, ids])
      : { rows: [] as Array<{
          incident_id: string;
          count: string;
          occurrences: string;
        }> };
    const combinedSummaries = ids.length ? await client.query<{ incident_id: string; count: string }>(`
      SELECT document#>>'{combinedInvestigation,primaryIncidentId}' AS incident_id,
             count(*)::text AS count
      FROM faultline_incidents
      WHERE organization_id = $1 AND document->>'duplicateOfIncidentId' IS NULL
        AND document#>>'{combinedInvestigation,primaryIncidentId}' = ANY($2::text[])
      GROUP BY document#>>'{combinedInvestigation,primaryIncidentId}'
    `, [input.organizationId, ids]) : { rows: [] };
    const costSummaries = ids.length ? await client.query<{ incident_id: string; usd: string }>(`
      SELECT document->>'incidentId' AS incident_id,
             sum((document#>>'{cost,estimatedUsd}')::numeric)::text AS usd
      FROM faultline_jobs
      WHERE organization_id = $1 AND document->>'incidentId' = ANY($2::text[])
        AND document ? 'cost'
      GROUP BY document->>'incidentId'
    `, [input.organizationId, ids]) : { rows: [] };
    return {
      incidentCostSummaries: costSummaries.rows.map((row) => ({
        incidentId: row.incident_id, estimatedUsd: Number(row.usd),
      })),
      combinedIncidentSummaries: combinedSummaries.rows.map((row) => ({
        incidentId: row.incident_id, count: Number(row.count),
      })),
      items: page.rows.map((row) => row.document),
      attentionJobs: page.rows.flatMap((row) => row.attention_job ? [row.attention_job] : []),
      linkedDuplicateSummaries: duplicateSummaries.rows.map((row) => ({
        incidentId: row.incident_id,
        count: Number(row.count),
        occurrences: Number(row.occurrences),
      })),
      total: Number(total.rows[0]?.total ?? 0),
    };
  });
}

export async function listPostgresIncidentLinkedDuplicateDocumentPage(
  pool: Pool,
  input: IncidentLinkedDuplicatePageRequest,
): Promise<IncidentLinkedDuplicateDocumentPage | undefined> {
  const relation = input.relation === "combined"
    ? "document#>>'{combinedInvestigation,primaryIncidentId}' = $2 AND document->>'duplicateOfIncidentId' IS NULL"
    : "document->>'duplicateOfIncidentId' = $2";
  return readOnly(pool, input.organizationId, async (client) => {
    const summary = await client.query<{
      primary_exists: boolean;
      total: string;
    }>(`
      SELECT EXISTS (
        SELECT 1 FROM faultline_incidents
        WHERE organization_id = $1
          AND id = $2
          AND document->>'duplicateOfIncidentId' IS NULL
      ) AS primary_exists,
      (
        SELECT count(*)::text FROM faultline_incidents
        WHERE organization_id = $1
          AND ${relation}
      ) AS total
    `, [input.organizationId, input.incidentId]);
    if (!summary.rows[0]?.primary_exists) return undefined;
    const result = await client.query<{ document: Record<string, unknown> }>(`
      SELECT document FROM faultline_incidents
      WHERE organization_id = $1
        AND ${relation}
      ORDER BY id
      LIMIT $3 OFFSET $4
    `, [
      input.organizationId,
      input.incidentId,
      input.pageSize,
      (input.page - 1) * input.pageSize,
    ]);
    return {
      items: result.rows.map((row) => row.document),
      total: Number(summary.rows[0].total),
    };
  });
}

export async function listPostgresJobDocumentPage(
  pool: Pool,
  input: JobListOptions & { organizationId: string },
): Promise<JobDocumentPage> {
  return readOnly(pool, input.organizationId, async (client) => {
    const parameters: Parameters = [input.organizationId];
    const conditions = [
      "job.organization_id = $1",
      "incident.organization_id = job.organization_id",
      "incident.id = job.document->>'incidentId'",
    ];
    if (!input.includeUnstarted) {
      conditions.push(`(job.document ? 'engineSessionId'
        OR job.document ? 'codexThreadId'
        OR job.document ? 't3ThreadId'
        OR jsonb_array_length(COALESCE(job.document->'t3Sessions', '[]'::jsonb)) > 0)`);
    }
    if (input.modes?.length) {
      parameters.push(input.modes);
      conditions.push(`${jobModeSql} = ANY($${parameters.length}::text[])`);
    }
    for (const [value, expression] of [
      [input.incidentId, "job.document->>'incidentId'"],
      [input.developerId, "COALESCE(job.document#>>'{engineWorkspace,stationId}', job.document->>'claimedBy')"],
      [input.repositoryId, "COALESCE(job.document->>'repositorySlug', incident.document#>>'{repositoryOverride,slug}', incident.document#>>'{error,repository,slug}')"],
    ]) {
      if (!value) continue;
      parameters.push(value);
      conditions.push(`${expression} = $${parameters.length}`);
    }
    if (input.ids) {
      parameters.push(input.ids);
      conditions.push(`job.id = ANY($${parameters.length}::text[])`);
    }
    if (input.workspace) {
      parameters.push(input.workspace);
      conditions.push(`COALESCE(job.document#>>'{engineWorkspace,status}', 'unknown') = $${parameters.length}`);
    }
    if (input.states?.length) {
      parameters.push(input.states);
      conditions.push(`job.document->>'state' = ANY($${parameters.length}::text[])`);
    }
    if (input.archived === "only") conditions.push("job.document ? 'archivedAt'");
    else if (input.archived !== "include") conditions.push("NOT (job.document ? 'archivedAt')");
    const query = input.query?.trim().toLowerCase();
    if (query) {
      parameters.push(`%${query}%`);
      const placeholder = `$${parameters.length}`;
      conditions.push(`(
        lower(COALESCE(incident.document->>'title', '')) LIKE ${placeholder}
        OR lower(COALESCE(incident.document#>>'{error,service}', '')) LIKE ${placeholder}
        OR lower(COALESCE(job.document->>'repositorySlug', incident.document#>>'{error,repository,slug}', '')) LIKE ${placeholder}
        OR lower(job.id) LIKE ${placeholder}
      )`);
    }
    const where = conditions.join(" AND ");
    const total = await client.query<{ total: string }>(`
      SELECT count(*)::text AS total
      FROM faultline_jobs job, faultline_incidents incident
      WHERE ${where}
    `, parameters);
    parameters.push(input.pageSize, (input.page - 1) * input.pageSize);
    const page = await client.query<{
      job: Record<string, unknown>;
      incident: Record<string, unknown>;
    }>(`
      SELECT job.document AS job, incident.document AS incident
      FROM faultline_jobs job, faultline_incidents incident
      WHERE ${where}
      ORDER BY ${jobOrder(input.sort, input.direction)}
      LIMIT $${parameters.length - 1} OFFSET $${parameters.length}
    `, parameters);
    return {
      items: page.rows,
      total: Number(total.rows[0]?.total ?? 0),
    };
  });
}

export async function listPostgresAuditDocumentsPage(
  pool: Pool,
  organizationId: string,
  query: AuditPageQuery,
): Promise<{ items: Record<string, unknown>[]; total: number }> {
  return readOnly(pool, organizationId, async (client) => {
    const parameters: Parameters = [organizationId];
    const conditions = ["organization_id = $1"];
    if (query.incidentId) {
      parameters.push(query.incidentId);
      conditions.push(`document->>'targetId' IN (
        SELECT $2::text
        UNION SELECT id FROM faultline_jobs
          WHERE organization_id = $1 AND document->>'incidentId' = $2
        UNION SELECT id FROM faultline_approvals
          WHERE organization_id = $1 AND document->>'incidentId' = $2
        UNION SELECT command.id FROM faultline_commands command
          JOIN faultline_jobs job ON job.organization_id = command.organization_id
            AND job.id = COALESCE(command.document#>>'{envelope,payload,data,jobId}', command.document#>>'{envelope,payload,data,runId}')
          WHERE command.organization_id = $1 AND job.document->>'incidentId' = $2
      )`);
    }
    if (query.outcome) {
      parameters.push(query.outcome);
      conditions.push(`document->>'outcome' = $${parameters.length}`);
    }
    if (query.actionPrefix) {
      parameters.push(`${query.actionPrefix}%`);
      conditions.push(`document->>'action' LIKE $${parameters.length}`);
    }
    if (query.from) {
      parameters.push(query.from);
      conditions.push(`document->>'at' >= $${parameters.length}`);
    }
    if (query.to) {
      parameters.push(query.to);
      conditions.push(`document->>'at' <= $${parameters.length}`);
    }
    const where = conditions.join(" AND ");
    const total = await client.query<{ total: string }>(
      `SELECT count(*)::text AS total FROM faultline_audits WHERE ${where}`,
      parameters,
    );
    parameters.push(query.pageSize, (query.page - 1) * query.pageSize);
    const page = await client.query<{ document: Record<string, unknown> }>(`
      SELECT document FROM faultline_audits
      WHERE ${where}
      ORDER BY created_at DESC, id DESC
      LIMIT $${parameters.length - 1} OFFSET $${parameters.length}
    `, parameters);
    return {
      items: page.rows.map((row) => row.document),
      total: Number(total.rows[0]?.total ?? 0),
    };
  });
}

export async function listPostgresEmailIntakeDocuments(
  pool: Pool,
  organizationId: string,
  limit: number,
  reviewOnly: boolean,
): Promise<Record<string, unknown>[]> {
  return readOnly(pool, organizationId, async (client) => {
    const result = await client.query<{ document: Record<string, unknown> }>(`
      SELECT document FROM faultline_email_intakes
      WHERE organization_id = $1
        AND ($3::boolean = false OR document->>'status' <> 'unmatched')
      ORDER BY COALESCE(document->>'receivedAt', document->>'createdAt') DESC, id DESC
      LIMIT $2
    `, [organizationId, limit, reviewOnly]);
    return result.rows.map((row) => row.document);
  });
}

function incidentTextMatch(alias: string, placeholder: string): string {
  return `(
    lower(COALESCE(${alias}.document->>'title', '')) LIKE ${placeholder}
    OR lower(COALESCE(${alias}.document->>'canonicalTitle', '')) LIKE ${placeholder}
    OR lower(COALESCE(${alias}.document#>>'{error,service}', '')) LIKE ${placeholder}
    OR lower(COALESCE(${alias}.document#>>'{error,repository,slug}', '')) LIKE ${placeholder}
    OR lower(COALESCE(${alias}.document#>>'{email,sender}', '')) LIKE ${placeholder}
    OR lower(COALESCE(${alias}.document#>>'{email,subject}', '')) LIKE ${placeholder}
    OR lower(COALESCE(${alias}.document#>>'{email,category}', '')) LIKE ${placeholder}
    OR lower(COALESCE(${alias}.document#>>'{email,targetId}', '')) LIKE ${placeholder}
    OR lower(COALESCE(${alias}.document->>'fingerprint', '')) LIKE ${placeholder}
  )`;
}

function incidentOrder(sort: IncidentListOptions["sort"], direction?: IncidentListOptions["direction"]): string {
  const column = incidentColumnOrderSql(sort, direction);
  if (column) return column;
  if (sort === "attention") return `${attentionPrioritySql} ASC, incident.document->>'lastSeenAt' DESC, incident.id ASC`;
  if (sort === "oldest") return "incident.document->>'lastSeenAt' ASC, incident.id ASC";
  if (sort === "occurrences") return `(
    COALESCE((incident.document->>'occurrences')::integer, 0)
    + COALESCE((SELECT sum((duplicate.document->>'occurrences')::integer)
      FROM faultline_incidents duplicate
      WHERE duplicate.organization_id = incident.organization_id
        AND duplicate.document->>'duplicateOfIncidentId' = incident.id), 0)
  ) DESC, incident.id ASC`;
  if (sort === "priority") return `
    CASE WHEN incident.document#>>'{priority,manual}' IS NULL THEN 1 ELSE 0 END ASC,
    (incident.document#>>'{priority,manual}')::numeric DESC NULLS LAST,
    COALESCE((incident.document#>>'{priority,computed}')::numeric, 0) DESC,
    incident.document->>'firstSeenAt' ASC,
    incident.id ASC`;
  return "incident.document->>'lastSeenAt' DESC, incident.id DESC";
}

function jobOrder(sort: JobListOptions["sort"], direction?: JobListOptions["direction"]): string {
  const column = runColumnOrderSql(sort, direction);
  if (column) return column;
  if (sort === "oldest") return "COALESCE(job.document->>'lastActivityAt', job.document->>'updatedAt') ASC, job.id ASC";
  if (sort === "priority") return `
    CASE WHEN job.document#>>'{priority,manual}' IS NULL THEN 1 ELSE 0 END ASC,
    (job.document#>>'{priority,manual}')::numeric DESC NULLS LAST,
    COALESCE((job.document#>>'{priority,computed}')::numeric, 1) DESC,
    job.document->>'createdAt' ASC,
    job.id ASC`;
  return "COALESCE(job.document->>'lastActivityAt', job.document->>'updatedAt') DESC, job.id DESC";
}

async function readOnly<T>(
  pool: Pool,
  organizationId: string,
  operation: (client: PoolClient) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN READ ONLY");
    await setTenantScope(client, organizationId);
    const result = await operation(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

const jobModeSql = `(CASE job.document->>'state'
  WHEN 'possible-duplicate' THEN 'legacy-duplicate-review'
  WHEN 'awaiting-operator-submission' THEN 'decision-operator'
  WHEN 'awaiting-recurrence-decision' THEN 'decision-recurrence'
  WHEN 'awaiting-issue-approval' THEN 'decision-approval'
  WHEN 'awaiting-publication-approval' THEN 'decision-approval'
  WHEN 'checkout-required' THEN 'blocked'
  WHEN 'blocked' THEN 'blocked'
  WHEN 'failed' THEN 'failed'
  WHEN 'cancelled' THEN CASE WHEN job.document#>>'{engineWorkspace,status}' = 'retained' AND (
    (job.document#>>'{failureCheckpoint,stage}' = 'verification' AND job.document#>>'{failureCheckpoint,recoverableFrom}' = 'verification')
    OR (job.document#>>'{engineWorkspace,baselineRevision}' IS NOT NULL AND job.document#>>'{verification,passed}' = 'true' AND job.document ? 'manifest' AND job.document ? 'patchDigest')
    OR (job.document#>>'{engineFailure,code}' = 'transport-failure' AND job.document#>>'{engineWorkspace,baselineRevision}' IS NOT NULL AND job.document#>>'{t3Sessions,-1,status}' = 'completed')
  ) THEN 'failed' ELSE 'done' END
  WHEN 'duplicate' THEN 'done'
  WHEN 'complete' THEN 'done'
  ELSE 'working' END)`;
