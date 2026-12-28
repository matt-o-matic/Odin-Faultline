import type { Pool } from "pg";
import { setTenantScope } from "./state-backend-transaction-scope.js";

export async function findPostgresAgentById(
  pool: Pool,
  agentId: string,
): Promise<Record<string, unknown> | undefined> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN READ ONLY");
    await setTenantScope(client);
    const result = await client.query<{ document: Record<string, unknown> }>(
      `SELECT document FROM faultline_agents
       WHERE id = $1
       LIMIT 1`,
      [agentId],
    );
    await client.query("COMMIT");
    return result.rows[0]?.document;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

export async function authenticatePostgresAgentAccessToken(
  pool: Pool,
  tokenHash: string,
  now: string,
  expected?: { organizationId: string; agentId: string },
): Promise<Record<string, unknown> | undefined> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN READ ONLY");
    await setTenantScope(client, expected?.organizationId);
    const result = await client.query<{ document: Record<string, unknown> }>(
      `SELECT agents.document
       FROM faultline_access_tokens AS tokens
       JOIN faultline_agents AS agents
         ON agents.organization_id = tokens.organization_id
        AND agents.id = tokens.document->>'agentId'
       WHERE tokens.document->>'tokenHash' = $1
         AND NULLIF(tokens.document->>'expiresAt', '')::timestamptz > $2::timestamptz
         AND agents.document->>'status' = 'active'
         AND ($3::text IS NULL OR agents.organization_id = $3)
         AND ($4::text IS NULL OR agents.id = $4)
       LIMIT 1`,
      [
        tokenHash,
        now,
        expected?.organizationId ?? null,
        expected?.agentId ?? null,
      ],
    );
    await client.query("COMMIT");
    return result.rows[0]?.document;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}
