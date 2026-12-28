import type { Pool } from "pg";

export async function touchPostgresObservedState(
  pool: Pool,
  organizationId: string,
  agentId: string,
  observedAt: string,
): Promise<boolean> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query(
      "SELECT set_config('faultline.organization_id', $1, true)",
      [organizationId],
    );
    const agent = await client.query(
      `UPDATE faultline_agents
       SET document = jsonb_set(
         document,
         '{lastHeartbeatAt}',
         to_jsonb($3::text)
       ),
       updated_at = $3::timestamptz
       WHERE organization_id = $1
         AND id = $2
         AND document->>'status' = 'active'`,
      [organizationId, agentId, observedAt],
    );
    const observed = await client.query(
      `UPDATE faultline_observed_states
       SET document = jsonb_set(
         document,
         '{observedAt}',
         to_jsonb($3::text)
       ),
       updated_at = $3::timestamptz
       WHERE organization_id = $1 AND id = $2`,
      [organizationId, agentId, observedAt],
    );
    if (agent.rowCount !== 1 || observed.rowCount !== 1) {
      await client.query("ROLLBACK");
      return false;
    }
    await client.query("COMMIT");
    return true;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}
