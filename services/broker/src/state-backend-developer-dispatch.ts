import type { Pool, PoolClient } from "pg";
import { OPEN_COMMAND_PREDICATE, STRANDED_FOLLOW_UP_PREDICATE } from "./state-backend-indexes.js";
import { setTenantScope } from "./state-backend-transaction-scope.js";

export interface ExpiredJobLeaseRef {
  jobId: string;
  incidentId: string;
}

export interface ExpiredTriageTaskLeaseRef {
  taskId: string;
}

export async function listPostgresDeveloperDispatchOrganizationIds(
  pool: Pool,
): Promise<string[]> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN READ ONLY");
    await setTenantScope(client);
    const result = await client.query<{ organization_id: string }>(`
      SELECT DISTINCT organization_id
      FROM faultline_agents
      WHERE document->>'type' = 'developer'
        AND document->>'status' = 'active'
      ORDER BY organization_id
    `);
    await client.query("COMMIT");
    return result.rows.map((row) => row.organization_id);
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

export async function readPostgresDeveloperDispatchDocument(
  pool: Pool,
  organizationId: string,
): Promise<Record<string, unknown>> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN READ ONLY");
    await setTenantScope(client, organizationId);
    const agents = await documents(client, `
      SELECT document FROM faultline_agents
      WHERE organization_id = $1
        AND document->>'type' = 'developer'
        AND document->>'status' = 'active'
      ORDER BY id
    `, [organizationId]);
    const agentIds = agents.map((agent) => String(agent.id));
    const observedStates = agentIds.length
      ? await documents(client, `
          SELECT document FROM faultline_observed_states
          WHERE organization_id = $1 AND id = ANY($2::text[])
          ORDER BY id
        `, [organizationId, agentIds])
      : [];
    const appliedRevisionIds = observedStates.flatMap((state) =>
      typeof state.appliedRevisionId === "string"
        ? [state.appliedRevisionId]
        : []);
    const repositoryDesiredStates = await documents(client, `
      SELECT document FROM faultline_desired_states
      WHERE organization_id = $1
        AND (
          id = (SELECT id FROM faultline_desired_states
                WHERE organization_id = $1
                ORDER BY updated_at DESC, id DESC LIMIT 1)
          OR id = ANY($2::text[])
        )
      ORDER BY updated_at DESC, id DESC
    `, [organizationId, appliedRevisionIds]);
    const agentSessions = agentIds.length
      ? await documents(client, `
          SELECT document FROM faultline_agent_sessions
          WHERE organization_id = $1
            AND document->>'state' = 'active'
            AND document->>'agentId' = ANY($2::text[])
          ORDER BY id
        `, [organizationId, agentIds])
      : [];
    const commands = await documents(client, `
      SELECT document FROM faultline_commands
      WHERE organization_id = $1 AND ${OPEN_COMMAND_PREDICATE}
      ORDER BY id
    `, [organizationId]);
    const triageRows = await pairedDocuments(client, `
      SELECT task.document AS work, incident.document AS incident
      FROM faultline_triage_tasks AS task
      JOIN faultline_incidents AS incident
        ON incident.organization_id = task.organization_id
       AND incident.id = task.document->>'incidentId'
      WHERE task.organization_id = $1
        AND task.document->>'state' = 'queued'
        AND incident.document->>'state' <> 'closed'
      ORDER BY task.document->>'createdAt', task.id
    `, organizationId);
    const jobRows = await pairedDocuments(client, `
      SELECT job.document AS work, incident.document AS incident
      FROM faultline_jobs AS job
      JOIN faultline_incidents AS incident
        ON incident.organization_id = job.organization_id
       AND incident.id = job.document->>'incidentId'
      WHERE job.organization_id = $1
        AND job.document->>'state' = 'queued'
        AND incident.document->>'state' = 'open'
      ORDER BY job.document->>'createdAt', job.id
    `, organizationId);
    await client.query("COMMIT");
    const incidents = new Map<string, Record<string, unknown>>();
    for (const row of [...triageRows, ...jobRows]) {
      incidents.set(String(row.incident.id), row.incident);
    }
    return {
      agents,
      observedStates,
      repositoryDesiredStates,
      agentSessions,
      commands,
      triageTasks: triageRows.map((row) => row.work),
      jobs: jobRows.map((row) => row.work),
      incidents: [...incidents.values()],
    };
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

export async function listPostgresExpiredJobLeaseRefs(
  pool: Pool,
  organizationId: string,
  now: string,
): Promise<ExpiredJobLeaseRef[]> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN READ ONLY");
    await setTenantScope(client, organizationId);
    const result = await client.query<{
      job_id: string;
      incident_id: string;
    }>(`
      SELECT id AS job_id, document->>'incidentId' AS incident_id
      FROM faultline_jobs
      WHERE organization_id = $1
        AND document->>'state' NOT IN (
          'queued', 'duplicate', 'possible-duplicate', 'blocked',
          'cancelled', 'failed', 'complete'
        )
        AND NULLIF(document->>'leaseExpiresAt', '')::timestamptz <= $2::timestamptz
      ORDER BY NULLIF(document->>'leaseExpiresAt', '')::timestamptz, id
    `, [organizationId, now]);
    await client.query("COMMIT");
    return result.rows.map((row) => ({
      jobId: row.job_id,
      incidentId: row.incident_id,
    }));
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

/**
 * Runs that hold a queued engine follow-up while sitting unclaimed
 * outside the queue. Nothing can claim them, so the dispatcher repairs
 * them before it looks for dispatchable work.
 */
export async function listPostgresStrandedEngineFollowUpJobRefs(
  pool: Pool,
  organizationId: string,
): Promise<ExpiredJobLeaseRef[]> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN READ ONLY");
    await setTenantScope(client, organizationId);
    const result = await client.query<{
      job_id: string;
      incident_id: string;
    }>(`
      SELECT id AS job_id, document->>'incidentId' AS incident_id
      FROM faultline_jobs
      WHERE organization_id = $1
        AND ${STRANDED_FOLLOW_UP_PREDICATE}
        AND NULLIF(document->>'claimedBy', '') IS NULL
        AND NULLIF(document->>'cancellationRequestedAt', '') IS NULL
        AND NULLIF(document->>'archivedAt', '') IS NULL
      ORDER BY id
      LIMIT 100
    `, [organizationId]);
    await client.query("COMMIT");
    return result.rows.map((row) => ({
      jobId: row.job_id,
      incidentId: row.incident_id,
    }));
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

export async function listPostgresExpiredTriageTaskLeaseRefs(
  pool: Pool,
  organizationId: string,
  now: string,
): Promise<ExpiredTriageTaskLeaseRef[]> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN READ ONLY");
    await setTenantScope(client, organizationId);
    const result = await client.query<{ task_id: string }>(`
      SELECT id AS task_id
      FROM faultline_triage_tasks
      WHERE organization_id = $1
        AND document->>'state' = 'claimed'
        AND NULLIF(document->>'leaseExpiresAt', '')::timestamptz <= $2::timestamptz
      ORDER BY NULLIF(document->>'leaseExpiresAt', '')::timestamptz, id
    `, [organizationId, now]);
    await client.query("COMMIT");
    return result.rows.map((row) => ({ taskId: row.task_id }));
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

async function documents(
  client: PoolClient,
  sql: string,
  parameters: unknown[],
): Promise<Array<Record<string, unknown>>> {
  const result = await client.query<{ document: Record<string, unknown> }>(
    sql,
    parameters,
  );
  return result.rows.map((row) => row.document);
}

async function pairedDocuments(
  client: PoolClient,
  sql: string,
  organizationId: string,
): Promise<Array<{
  work: Record<string, unknown>;
  incident: Record<string, unknown>;
}>> {
  const result = await client.query<{
    work: Record<string, unknown>;
    incident: Record<string, unknown>;
  }>(sql, [organizationId]);
  return result.rows;
}
