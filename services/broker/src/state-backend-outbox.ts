import type { Pool } from "pg";
import { setTenantScope } from "./state-backend-transaction-scope.js";
import type { DurableOutboxEvent } from "./state-backend-types.js";
import { timestamp } from "./state-backend-values.js";

// Match outboxEventName/pushNotice (isPushOutboxEvent); the PostgreSQL test
// covers their notice matrix. Only these events are claimed for delivery.
// Every other event is already complete once LISTEN/NOTIFY and SSE replay have
// it, so claiming and acknowledging it would only rewrite the row twice.
const PUSH_OUTBOX_PREDICATE = `coalesce(
  (split_part(topic, '.', 1) = 'incidents' AND split_part(topic, '.', 2) = 'created')
  OR (split_part(topic, '.', 1) = 'jobs' AND payload->>'state' IN ('complete', 'failed', 'possible-duplicate'))
  OR (split_part(topic, '.', 1) = 'approvals' AND payload->>'status' = 'pending')
  OR (split_part(topic, '.', 1) = 'agents'
      AND coalesce(payload->>'status', payload->>'lifecycleState') IN ('revoked', 'decommissioned')),
  false
)`;
const EXPIRABLE_OUTBOX_PREDICATE = `dead_lettered_at IS NULL AND (
  published_at IS NOT NULL OR NOT ${PUSH_OUTBOX_PREDICATE}
)`;

const PENDING_PUSH_OUTBOX_PREDICATE =
  `published_at IS NULL AND dead_lettered_at IS NULL AND ${PUSH_OUTBOX_PREDICATE}`;

/** Ensured on every start: the claim reads only undelivered push events. */
export const OUTBOX_PENDING_INDEX_SQL = `
  CREATE INDEX IF NOT EXISTS faultline_outbox_pending_push_idx
    ON faultline_outbox (sequence)
    WHERE ${PENDING_PUSH_OUTBOX_PREDICATE};
`;

// A broker released before push-only claims still claims every undelivered
// event; faultline_outbox_pending_v2_idx keeps a rollback to one from scanning
// the whole outbox. Drop it once no such release can run.
export const OUTBOX_INDEXES_SQL = `
  ${OUTBOX_PENDING_INDEX_SQL}
  CREATE INDEX IF NOT EXISTS faultline_outbox_pending_v2_idx
    ON faultline_outbox (sequence)
    WHERE published_at IS NULL AND dead_lettered_at IS NULL;
  CREATE INDEX IF NOT EXISTS faultline_outbox_organization_sequence_idx
    ON faultline_outbox (organization_id, sequence);
  CREATE INDEX IF NOT EXISTS faultline_outbox_expirable_idx
    ON faultline_outbox (created_at, sequence)
    WHERE ${EXPIRABLE_OUTBOX_PREDICATE};
  CREATE INDEX IF NOT EXISTS faultline_outbox_dead_lettered_idx
    ON faultline_outbox (dead_lettered_at, sequence)
    WHERE dead_lettered_at IS NOT NULL;
  DROP INDEX IF EXISTS faultline_outbox_unpublished_idx;
  DROP INDEX IF EXISTS faultline_outbox_published_idx;
`;

export async function prunePostgresOutbox(pool: Pool, limit: number): Promise<number> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await setTenantScope(client);
    const result = await client.query(`
      WITH expired AS (
        SELECT sequence FROM faultline_outbox
        WHERE created_at < now() - interval '7 days'
          AND ${EXPIRABLE_OUTBOX_PREDICATE}
        ORDER BY created_at, sequence
        LIMIT $1
        FOR UPDATE SKIP LOCKED
      ), dead_letters AS (
        SELECT sequence FROM faultline_outbox
        WHERE dead_lettered_at < now() - interval '30 days'
        ORDER BY dead_lettered_at, sequence
        LIMIT $1
        FOR UPDATE SKIP LOCKED
      )
      DELETE FROM faultline_outbox
      WHERE sequence IN (SELECT sequence FROM expired UNION ALL SELECT sequence FROM dead_letters)
    `, [limit]);
    await client.query("COMMIT");
    return result.rowCount ?? 0;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

export interface PostgresOutboxRow {
  sequence: string;
  organization_id: string;
  topic: string;
  entity_id: string;
  payload: unknown;
  created_at: Date | string;
}

export async function readPostgresOutboxEvent(
  pool: Pool,
  sequence: number,
): Promise<PostgresOutboxRow | undefined> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN READ ONLY");
    await setTenantScope(client);
    const result = await client.query<PostgresOutboxRow>(
      `SELECT sequence, organization_id, topic, entity_id, payload, created_at
       FROM faultline_outbox WHERE sequence = $1`,
      [sequence],
    );
    await client.query("COMMIT");
    return result.rows[0];
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

export const CLAIM_OUTBOX_SQL = `
  WITH candidates AS (
    SELECT sequence FROM faultline_outbox
    WHERE ${PENDING_PUSH_OUTBOX_PREDICATE}
      AND (claimed_at IS NULL OR claimed_at < now() - interval '30 seconds')
    ORDER BY sequence
    FOR UPDATE SKIP LOCKED
    LIMIT $1
  )
  UPDATE faultline_outbox AS outbox
  SET claim_token = $2, claimed_at = now()
  FROM candidates
  WHERE outbox.sequence = candidates.sequence
  RETURNING outbox.sequence, outbox.organization_id, outbox.topic,
    outbox.entity_id, outbox.payload, outbox.created_at
`;

export async function claimPostgresOutbox(
  pool: Pool,
  limit: number,
): Promise<Array<DurableOutboxEvent & { claimToken: string }>> {
  const claimToken =
    `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await setTenantScope(client);
    const result = await client.query<PostgresOutboxRow>(
      CLAIM_OUTBOX_SQL,
      [Math.max(1, Math.min(1_000, limit)), claimToken],
    );
    await client.query("COMMIT");
    return result.rows.map((row) => ({
      sequence: Number(row.sequence),
      organizationId: row.organization_id,
      topic: row.topic,
      entityId: row.entity_id,
      payload: row.payload,
      createdAt: timestamp(row.created_at),
      claimToken,
    }));
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}
