import { Pool, type PoolClient } from "pg";
import { setTenantScope } from "../state-backend-transaction-scope.js";
import type {
  McpOAuthRecord,
  McpOAuthRecordKind,
  McpOAuthStore,
} from "./oauth-store.js";

/**
 * The MCP OAuth table is created idempotently by this module, like
 * `faultline_rate_limits`, instead of through a broker schema-version bump.
 * An older broker release therefore still starts against a database that has
 * it, which keeps Hub rollback independent of this feature. The table uses
 * the tenant-table column shape and forced row-level security of
 * `faultline_portal_sessions`.
 */
const SCHEMA_SQL = `
  CREATE TABLE IF NOT EXISTS faultline_mcp_oauth_records (
    kind text NOT NULL,
    id text NOT NULL,
    organization_id text NOT NULL,
    lookup_hash text,
    version integer NOT NULL,
    expires_at timestamptz NOT NULL,
    document jsonb NOT NULL,
    updated_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (kind, id)
  );
  CREATE UNIQUE INDEX IF NOT EXISTS faultline_mcp_oauth_records_lookup_idx
    ON faultline_mcp_oauth_records (kind, lookup_hash)
    WHERE lookup_hash IS NOT NULL;
  CREATE INDEX IF NOT EXISTS faultline_mcp_oauth_records_organization_idx
    ON faultline_mcp_oauth_records (organization_id, kind);
  CREATE INDEX IF NOT EXISTS faultline_mcp_oauth_records_expiry_idx
    ON faultline_mcp_oauth_records (expires_at);
  ALTER TABLE faultline_mcp_oauth_records ENABLE ROW LEVEL SECURITY;
  ALTER TABLE faultline_mcp_oauth_records FORCE ROW LEVEL SECURITY;
  DROP POLICY IF EXISTS faultline_tenant_isolation ON faultline_mcp_oauth_records;
  CREATE POLICY faultline_tenant_isolation ON faultline_mcp_oauth_records
    USING (
      current_setting('faultline.organization_id', true) = '*'
      OR organization_id = NULLIF(current_setting('faultline.organization_id', true), '')
    )
    WITH CHECK (
      current_setting('faultline.organization_id', true) = '*'
      OR organization_id = NULLIF(current_setting('faultline.organization_id', true), '')
    );
`;

interface RecordRow {
  kind: McpOAuthRecordKind;
  id: string;
  organization_id: string;
  lookup_hash: string | null;
  version: number;
  expires_at: Date;
  document: unknown;
}

export class PostgresMcpOAuthStore implements McpOAuthStore {
  private readonly pool: Pool;

  constructor(connectionString: string) {
    this.pool = new Pool({
      connectionString,
      max: 3,
      statement_timeout: 15_000,
      application_name: "faultline-broker-mcp-oauth",
    });
  }

  async initialize(): Promise<void> {
    await this.transaction(undefined, async (client) => {
      await client.query("SELECT pg_advisory_xact_lock(hashtext('faultline-mcp-oauth-schema'))");
      await client.query(SCHEMA_SQL);
    });
  }

  async insert<K extends McpOAuthRecordKind>(record: McpOAuthRecord<K>): Promise<void> {
    await this.transaction(record.organizationId, async (client) => {
      await client.query(
        `INSERT INTO faultline_mcp_oauth_records
           (kind, id, organization_id, lookup_hash, version, expires_at, document, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6::timestamptz, $7::jsonb, now())`,
        parameters(record),
      );
    });
  }

  async put<K extends McpOAuthRecordKind>(record: McpOAuthRecord<K>): Promise<void> {
    await this.transaction(record.organizationId, async (client) => {
      await client.query(
        `INSERT INTO faultline_mcp_oauth_records
           (kind, id, organization_id, lookup_hash, version, expires_at, document, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6::timestamptz, $7::jsonb, now())
         ON CONFLICT (kind, id) DO UPDATE SET
           organization_id = EXCLUDED.organization_id,
           lookup_hash = EXCLUDED.lookup_hash,
           version = faultline_mcp_oauth_records.version + 1,
           expires_at = EXCLUDED.expires_at,
           document = EXCLUDED.document,
           updated_at = now()`,
        parameters(record),
      );
    });
  }

  async get<K extends McpOAuthRecordKind>(kind: K, id: string): Promise<McpOAuthRecord<K> | undefined> {
    return this.selectOne<K>("kind = $1 AND id = $2", [kind, id]);
  }

  async findByHash<K extends McpOAuthRecordKind>(kind: K, lookupHash: string): Promise<McpOAuthRecord<K> | undefined> {
    return this.selectOne<K>("kind = $1 AND lookup_hash = $2", [kind, lookupHash]);
  }

  async replace<K extends McpOAuthRecordKind>(record: McpOAuthRecord<K>): Promise<boolean> {
    return this.transaction(record.organizationId, async (client) => {
      const result = await client.query(
        `UPDATE faultline_mcp_oauth_records
         SET version = $5, expires_at = $6::timestamptz, document = $7::jsonb,
             lookup_hash = $4, updated_at = now()
         WHERE kind = $1 AND id = $2 AND organization_id = $3 AND version = $5 - 1`,
        parameters(record),
      );
      return result.rowCount === 1;
    });
  }

  async list<K extends McpOAuthRecordKind>(kind: K, organizationId: string): Promise<Array<McpOAuthRecord<K>>> {
    return this.transaction(organizationId, async (client) => {
      const result = await client.query<RecordRow>(
        `SELECT kind, id, organization_id, lookup_hash, version, expires_at, document
         FROM faultline_mcp_oauth_records
         WHERE kind = $1 AND organization_id = $2
         ORDER BY updated_at DESC
         LIMIT 1000`,
        [kind, organizationId],
      );
      return result.rows.map((row) => fromRow<K>(row));
    });
  }

  async prune(cutoff: Date): Promise<number> {
    return this.transaction(undefined, async (client) => {
      const result = await client.query(
        "DELETE FROM faultline_mcp_oauth_records WHERE expires_at < $1::timestamptz",
        [cutoff.toISOString()],
      );
      return result.rowCount ?? 0;
    });
  }

  async close(): Promise<void> {
    await this.pool.end();
  }

  private async selectOne<K extends McpOAuthRecordKind>(
    where: string,
    values: unknown[],
  ): Promise<McpOAuthRecord<K> | undefined> {
    return this.transaction(undefined, async (client) => {
      const result = await client.query<RecordRow>(
        `SELECT kind, id, organization_id, lookup_hash, version, expires_at, document
         FROM faultline_mcp_oauth_records WHERE ${where} LIMIT 1`,
        values,
      );
      const row = result.rows[0];
      return row ? fromRow<K>(row) : undefined;
    });
  }

  private async transaction<T>(
    organizationId: string | undefined,
    operation: (client: PoolClient) => Promise<T>,
  ): Promise<T> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      await setTenantScope(client, organizationId);
      const result = await operation(client);
      await client.query("COMMIT");
      return result;
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }
}

function parameters(record: McpOAuthRecord): unknown[] {
  return [
    record.kind,
    record.id,
    record.organizationId,
    record.lookupHash ?? null,
    record.version,
    record.expiresAt,
    JSON.stringify(record.document),
  ];
}

function fromRow<K extends McpOAuthRecordKind>(row: RecordRow): McpOAuthRecord<K> {
  return {
    kind: row.kind as K,
    id: row.id,
    organizationId: row.organization_id,
    ...(row.lookup_hash ? { lookupHash: row.lookup_hash } : {}),
    version: row.version,
    expiresAt: new Date(row.expires_at).toISOString(),
    document: row.document as McpOAuthRecord<K>["document"],
  };
}
