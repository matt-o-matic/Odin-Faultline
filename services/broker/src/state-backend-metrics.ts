import type { Pool, PoolClient } from "pg";
import {
  BrokerMetricsSnapshotSchema,
  type BrokerMetricsSnapshot,
  type CommandOutcomeCode,
} from "@faultline/contracts";
import { operationalMetricsSnapshot } from "./observability.js";
import { normalizeData } from "./store-data.js";
import { setTenantScope } from "./state-backend-transaction-scope.js";

export async function readPostgresMetricsSnapshot(
  pool: Pool,
  organizationId?: string,
  now = new Date(),
): Promise<BrokerMetricsSnapshot> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN READ ONLY");
    await setTenantScope(client, organizationId);
    const scope = organizationId
      ? { sql: "organization_id = $1", values: [organizationId] }
      : { sql: "TRUE", values: [] as string[] };
    const [
      agents,
      observedStates,
      sessions,
      sessionCounts,
      desiredStates,
      jobs,
      triage,
      commands,
      reasons,
      incidents,
      retention,
    ] = await Promise.all([
      documents(client, `SELECT document FROM faultline_agents WHERE ${scope.sql}`, scope.values),
      documents(client, `SELECT document FROM faultline_observed_states WHERE ${scope.sql}`, scope.values),
      documents(client, `
        SELECT document FROM faultline_agent_sessions session
        WHERE ${scope.sql}
          AND (
            session.document->>'state' = 'active'
            OR session.id = (
              SELECT latest.id FROM faultline_agent_sessions latest
              WHERE latest.organization_id = session.organization_id
                AND latest.document->>'agentId' = session.document->>'agentId'
              ORDER BY latest.updated_at DESC, latest.id DESC LIMIT 1
            )
          )
      `, scope.values),
      aggregate(client, `
        SELECT count(*) FILTER (WHERE document->>'state' = 'superseded')::text AS replacements
        FROM faultline_agent_sessions WHERE ${scope.sql}
      `, scope.values),
      documents(client, `
        SELECT desired.document FROM faultline_desired_states desired
        WHERE ${scope.sql.replaceAll("organization_id", "desired.organization_id")}
          AND (
            desired.id = (
              SELECT latest.id FROM faultline_desired_states latest
              WHERE latest.organization_id = desired.organization_id
              ORDER BY latest.updated_at DESC, latest.id DESC LIMIT 1
            )
            OR desired.id IN (
              SELECT observed.document->>'appliedRevisionId'
              FROM faultline_observed_states observed
              WHERE observed.organization_id = desired.organization_id
            )
          )
      `, scope.values),
      aggregate(client, `
        SELECT
          count(*) FILTER (WHERE document->>'state' = 'queued')::text AS queue_depth,
          count(*) FILTER (WHERE document->>'state' = 'possible-duplicate')::text AS possible_duplicates,
          count(*) FILTER (WHERE document->>'state' = 'failed')::text AS failures,
          count(*) FILTER (WHERE document->>'state' NOT IN ('queued','duplicate','possible-duplicate','blocked','cancelled','failed','complete') AND document ? 'leasedAt' AND document ? 'leaseExpiresAt')::text AS active_leases,
          min(document->>'leasedAt') FILTER (WHERE document->>'state' NOT IN ('queued','duplicate','possible-duplicate','blocked','cancelled','failed','complete') AND document ? 'leasedAt' AND document ? 'leaseExpiresAt') AS oldest_lease
        FROM faultline_jobs WHERE ${scope.sql}
      `, scope.values),
      aggregate(client, `
        SELECT count(*) FILTER (WHERE document->>'state' IN ('queued','claimed'))::text AS queue_depth
        FROM faultline_triage_tasks WHERE ${scope.sql}
      `, scope.values),
      aggregate(client, `
        WITH scoped_commands AS (
          SELECT * FROM faultline_commands WHERE ${scope.sql}
        ), leased_attempts AS (
          SELECT command.document#>>'{envelope,commandId}' AS command_id,
                 min(attempt.document->>'updatedAt') AS leased_at
          FROM scoped_commands command
          LEFT JOIN faultline_command_attempts attempt
            ON attempt.organization_id = command.organization_id
           AND attempt.document->>'commandId' = command.document#>>'{envelope,commandId}'
           AND (attempt.document->>'attempt')::integer = (command.document->>'attempts')::integer
           AND attempt.document->>'state' = 'leased'
          WHERE command.document->>'state' IN ('leased','acknowledged','running')
            AND command.document ? 'leasedBy'
            AND command.document ? 'leaseExpiresAt'
          GROUP BY command.document#>>'{envelope,commandId}'
        ), terminal_latency AS (
          SELECT greatest(0, extract(epoch FROM (
            (document->>'updatedAt')::timestamptz
            - (document#>>'{envelope,requestedAt}')::timestamptz
          ))) AS seconds
          FROM scoped_commands
          WHERE document->>'state' IN ('succeeded','failed','cancelled','rejected','expired','dead-letter')
        )
        SELECT
          count(*) FILTER (WHERE document->>'state' IN ('queued','leased','acknowledged','running'))::text AS queue_depth,
          count(*) FILTER (WHERE document->>'state' IN ('leased','acknowledged','running') AND document ? 'leasedBy' AND document ? 'leaseExpiresAt')::text AS active_leases,
          sum(greatest(0, (document->>'attempts')::integer - 1))::text AS retries,
          count(*) FILTER (WHERE document->>'state' = 'rejected')::text AS rejections,
          count(*) FILTER (WHERE document->>'state' = 'failed')::text AS failures,
          count(*) FILTER (WHERE document->>'state' = 'expired')::text AS expirations,
          count(*) FILTER (WHERE document->>'state' = 'dead-letter')::text AS dead_letters,
          (SELECT min(leased_at) FROM leased_attempts) AS oldest_lease,
          (SELECT count(*)::text FROM terminal_latency) AS latency_samples,
          (SELECT avg(seconds)::text FROM terminal_latency) AS latency_average,
          (SELECT percentile_cont(0.95) WITHIN GROUP (ORDER BY seconds)::text FROM terminal_latency) AS latency_p95,
          (SELECT max(seconds)::text FROM terminal_latency) AS latency_maximum
        FROM scoped_commands
      `, scope.values),
      reasonRows(client, scope.sql, scope.values),
      aggregate(client, `
        SELECT
          count(*) FILTER (WHERE document ? 'triage' AND NOT (document ? 'promotionReason'))::text AS first_triage,
          count(*) FILTER (WHERE document->>'promotionReason' = 'recurrence')::text AS recurrence,
          count(*) FILTER (WHERE document->>'promotionReason' IN ('fatal','crash-like'))::text AS fatal,
          count(*) FILTER (WHERE document#>>'{triage,mini,userImpact}' = 'none' AND document ? 'promotionReason')::text AS low_priority
        FROM faultline_incidents WHERE ${scope.sql}
      `, scope.values),
      aggregate(client, `
        SELECT
          count(*) FILTER (WHERE document->>'outcome' = 'succeeded')::text AS sweeps,
          count(*) FILTER (WHERE document->>'outcome' = 'failed')::text AS failures,
          sum(COALESCE((document#>>'{counts,queuedArtifactDeletions}')::integer, 0))::text AS queued,
          sum(COALESCE((document#>>'{counts,detailedRecordsPruned}')::integer, 0))::text AS detailed,
          sum(COALESCE((document#>>'{counts,highLevelRecordsDeleted}')::integer, 0))::text AS high_level
        FROM faultline_audits
        WHERE ${scope.sql} AND document->>'action' = 'retention.sweep'
      `, scope.values),
    ]);

    const agentData = normalizeData({
      agents,
      observedStates,
      agentSessions: sessions,
      repositoryDesiredStates: desiredStates,
    }, organizationId, false);
    const base = operationalMetricsSnapshot(agentData, organizationId, now);
    const oldestJobLease = age(jobs.oldest_lease, now);
    const oldestCommandLease = age(commands.oldest_lease, now);
    const rejectionReasons = reasons
      .filter((row) => row.category === "rejection")
      .map(({ code, count }) => ({ code, count }));
    const failureReasons = reasons
      .filter((row) => row.category === "failure")
      .map(({ code, count }) => ({ code, count }));
    const snapshot = BrokerMetricsSnapshotSchema.parse({
      ...base,
      sessionReplacements: integer(sessionCounts.replacements),
      queueDepth: integer(jobs.queue_depth),
      triageQueueDepth: integer(triage.queue_depth),
      commandQueueDepth: integer(commands.queue_depth),
      activeInvestigationLeases: integer(jobs.active_leases),
      activeCommandLeases: integer(commands.active_leases),
      oldestJobLeaseAgeSeconds: oldestJobLease,
      oldestCommandLeaseAgeSeconds: oldestCommandLease,
      commandRetries: integer(commands.retries),
      commandRejections: integer(commands.rejections),
      commandFailures: integer(commands.failures),
      commandExpirations: integer(commands.expirations),
      commandDeadLetters: integer(commands.dead_letters),
      commandLatency: {
        samples: integer(commands.latency_samples),
        averageSeconds: number(commands.latency_average),
        p95Seconds: number(commands.latency_p95),
        maximumSeconds: number(commands.latency_maximum),
      },
      averageCommandLatencySeconds: number(commands.latency_average),
      rejectionReasons,
      failureReasons,
      firstOccurrenceTriage: integer(incidents.first_triage),
      recurrencePromotions: integer(incidents.recurrence),
      fatalPromotions: integer(incidents.fatal),
      possibleDuplicates: integer(jobs.possible_duplicates),
      investigationFailures: integer(jobs.failures),
      lowPriorityCleanup: integer(incidents.low_priority),
      retention: {
        sweeps: integer(retention.sweeps),
        queuedArtifactDeletions: integer(retention.queued),
        detailedRecordsPruned: integer(retention.detailed),
        highLevelRecordsDeleted: integer(retention.high_level),
        failures: integer(retention.failures),
      },
    });
    await client.query("COMMIT");
    return snapshot;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

async function reasonRows(
  client: PoolClient,
  scopeSql: string,
  values: string[],
): Promise<Array<{
  category: "rejection" | "failure";
  code: CommandOutcomeCode;
  count: number;
}>> {
  const result = await client.query<{
    category: "rejection" | "failure";
    code: CommandOutcomeCode;
    count: string;
  }>(`
    SELECT
      CASE WHEN document->>'state' = 'rejected' THEN 'rejection' ELSE 'failure' END AS category,
      COALESCE(
        document->>'outcomeCode',
        CASE document->>'state'
          WHEN 'rejected' THEN 'agent-rejected'
          WHEN 'expired' THEN 'expired'
          WHEN 'dead-letter' THEN 'dead-letter'
          ELSE 'execution-failed'
        END
      ) AS code,
      count(*)::text AS count
    FROM faultline_commands
    WHERE ${scopeSql}
      AND document->>'state' IN ('rejected','failed','expired','dead-letter')
    GROUP BY category, code
    ORDER BY category, code
  `, values);
  return result.rows.map((row) => ({ ...row, count: Number(row.count) }));
}

async function documents(
  client: PoolClient,
  query: string,
  values: string[],
): Promise<Record<string, unknown>[]> {
  const result = await client.query<{ document: Record<string, unknown> }>(
    query,
    values,
  );
  return result.rows.map((row) => row.document);
}

async function aggregate(
  client: PoolClient,
  query: string,
  values: string[],
): Promise<Record<string, string | null>> {
  const result = await client.query<Record<string, string | null>>(query, values);
  return result.rows[0] ?? {};
}

function integer(value: string | null | undefined): number {
  return Math.max(0, Math.trunc(Number(value ?? 0) || 0));
}

function number(value: string | null | undefined): number {
  return Math.max(0, Number(value ?? 0) || 0);
}

function age(value: string | null | undefined, now: Date): number {
  if (!value) return 0;
  const time = Date.parse(value);
  return Number.isFinite(time)
    ? Math.max(0, Math.round((now.getTime() - time) / 1_000))
    : 0;
}
