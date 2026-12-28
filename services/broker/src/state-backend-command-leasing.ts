import type { Pool } from "pg";
import type { CommandLeaseWorksetRef } from "./state-backend-types.js";
import { setTenantScope } from "./state-backend-transaction-scope.js";

export async function findPostgresCommandLeaseWorkset(
  pool: Pool,
  input: {
    organizationId: string;
    agentId: string;
    deviceId?: string;
    agentType: string;
    capabilities: string[];
    enabledCapabilities: string[];
    logicalGroups: string[];
    now: string;
  },
): Promise<CommandLeaseWorksetRef> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN READ ONLY");
    await setTenantScope(client, input.organizationId);
    const sessions = await client.query<{ id: string }>(`
      SELECT id FROM faultline_agent_sessions
      WHERE organization_id = $1
        AND document->>'agentId' = $2
        AND document->>'state' = 'active'
      ORDER BY id
    `, [input.organizationId, input.agentId]);
    const endpoints = await client.query<{ id: string }>(`
      SELECT id FROM faultline_device_endpoints
      WHERE organization_id = $1 AND id = $2
    `, [input.organizationId, input.agentId]);
    const commands = await client.query<{ id: string }>(`
      SELECT id FROM faultline_commands
      WHERE organization_id = $1
        AND (
          (
            document->>'leasedBy' = $2
            AND document->>'state' IN ('leased', 'acknowledged', 'running')
          )
          OR (
            (
              document->>'state' = 'queued'
              OR (
                document->>'state' IN ('leased', 'acknowledged', 'running')
                AND document->>'leaseExpiresAt' <= $9
              )
            )
            AND COALESCE(document#>>'{envelope,notBefore}', $9) <= $9
            AND (
              (
                document#>>'{envelope,target,kind}' = 'agent'
                AND document#>>'{envelope,target,agentId}' = $2
              )
              OR (
                document#>>'{envelope,target,kind}' = 'device'
                AND document#>>'{envelope,target,deviceId}' = $3
                AND COALESCE(document#>>'{envelope,target,endpointId}', $2) = $2
              )
              OR (
                document#>>'{envelope,target,kind}' = 'pool'
                AND document#>>'{envelope,target,agentType}' = $4
                AND COALESCE(document#>'{envelope,target,requiredCapabilities}', '[]'::jsonb)
                  <@ to_jsonb($5::text[])
                AND COALESCE(document#>'{envelope,target,requiredCapabilities}', '[]'::jsonb)
                  <@ to_jsonb($6::text[])
              )
              OR (
                document#>>'{envelope,target,kind}' = 'group'
                AND document#>>'{envelope,target,group}' = ANY($7::text[])
                AND (
                  document#>>'{envelope,target,agentType}' IS NULL
                  OR document#>>'{envelope,target,agentType}' = $4
                )
                AND COALESCE(document#>'{envelope,target,requiredCapabilities}', '[]'::jsonb)
                  <@ to_jsonb($5::text[])
                AND COALESCE(document#>'{envelope,target,requiredCapabilities}', '[]'::jsonb)
                  <@ to_jsonb($6::text[])
              )
            )
          )
        )
      ORDER BY
        CASE WHEN document->>'leasedBy' = $2 THEN 0 ELSE 1 END,
        document->>'updatedAt',
        id
      LIMIT $8
    `, [
      input.organizationId,
      input.agentId,
      input.deviceId ?? "",
      input.agentType,
      input.capabilities,
      input.enabledCapabilities,
      input.logicalGroups,
      32,
      input.now,
    ]);
    await client.query("COMMIT");
    return {
      commandIds: commands.rows.map((row) => row.id),
      sessionIds: sessions.rows.map((row) => row.id),
      endpointIds: endpoints.rows.map((row) => row.id),
    };
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}
