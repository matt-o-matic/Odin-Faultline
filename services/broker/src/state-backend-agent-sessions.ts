import { randomUUID } from "node:crypto";
import type {
  Pool,
  PoolClient,
} from "pg";
import { projectOutboxPayload } from "./outbox-events.js";
import { retryPostgresTransaction } from "./postgres-transaction-retry.js";

export interface PersistedSessionOpen {
  organizationId: string;
  agentId: string;
  endpointId: string;
  deviceId?: string;
  sessionId: string;
  transport: string;
  brokerInstanceId: string;
  observedAt: string;
}

export interface PersistedSessionClose {
  organizationId: string;
  agentId: string;
  sessionId: string;
  state: string;
  reason: string;
  observedAt: string;
}

export interface PersistedSessionHeartbeat {
  organizationId: string;
  agentId: string;
  endpointId: string;
  sessionId: string;
  observedAt: string;
  leaseExpiresAt: string;
  activeCommandIds: string[];
}

export async function openPostgresAgentSession(
  pool: Pool,
  instanceId: string,
  input: PersistedSessionOpen,
): Promise<{
  session: Record<string, unknown>;
  replacedSessionIds: string[];
}> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await setOrganizationScope(client, input.organizationId);
    const agent = await client.query<{
      document: Record<string, unknown>;
    }>(
      `SELECT document FROM faultline_agents
       WHERE organization_id = $1 AND id = $2
         AND document->>'status' = 'active'
       FOR UPDATE`,
      [input.organizationId, input.agentId],
    );
    if (!agent.rows[0]) throw new Error("Agent is not active.");

    const existing = await client.query<{
      document: Record<string, unknown>;
    }>(
      `SELECT document FROM faultline_agent_sessions
       WHERE organization_id = $1 AND id = $2
       FOR UPDATE`,
      [input.organizationId, input.sessionId],
    );
    if (existing.rows[0]) {
      const session = existing.rows[0].document;
      if (
        session.agentId !== input.agentId
        || session.transport !== input.transport
        || session.brokerInstanceId !== input.brokerInstanceId
        || session.state !== "active"
      ) {
        throw new Error("Agent session identity cannot be reused.");
      }
      const refreshed = {
        ...session,
        lastHeartbeatAt: input.observedAt,
      };
      await client.query(
        `UPDATE faultline_agent_sessions
         SET document = $3::jsonb, updated_at = $4::timestamptz
         WHERE organization_id = $1 AND id = $2`,
        [
          input.organizationId,
          input.sessionId,
          JSON.stringify(refreshed),
          input.observedAt,
        ],
      );
      await updateAgentReceipt(client, instanceId, input, agent.rows[0].document);
      await publishOutbox(
        client,
        instanceId,
        input.organizationId,
        "agentSessions.changed",
        input.sessionId,
        refreshed,
      );
      await client.query("COMMIT");
      return { session: refreshed, replacedSessionIds: [] };
    }

    const active = await client.query<{
      id: string;
      document: Record<string, unknown>;
    }>(
      `SELECT id, document FROM faultline_agent_sessions
       WHERE organization_id = $1
         AND document->>'agentId' = $2
         AND document->>'state' = 'active'
       ORDER BY id
       FOR UPDATE`,
      [input.organizationId, input.agentId],
    );
    const replacedSessionIds: string[] = [];
    for (const row of active.rows) {
      const superseded = {
        ...row.document,
        state: "superseded",
        closedAt: input.observedAt,
        closeReason: "superseded",
        replacedBySessionId: input.sessionId,
      };
      await client.query(
        `UPDATE faultline_agent_sessions
         SET document = $3::jsonb, updated_at = $4::timestamptz
         WHERE organization_id = $1 AND id = $2`,
        [
          input.organizationId,
          row.id,
          JSON.stringify(superseded),
          input.observedAt,
        ],
      );
      await appendSessionAudit(client, input.organizationId, {
        actor: input.agentId,
        action: "agent.session.supersede",
        targetId: row.id,
        reason: input.sessionId,
        at: input.observedAt,
      });
      await publishOutbox(
        client,
        instanceId,
        input.organizationId,
        "agentSessions.changed",
        row.id,
        superseded,
      );
      replacedSessionIds.push(row.id);
    }
    const session = {
      sessionId: input.sessionId,
      organizationId: input.organizationId,
      agentId: input.agentId,
      transport: input.transport,
      brokerInstanceId: input.brokerInstanceId,
      state: "active",
      openedAt: input.observedAt,
      lastHeartbeatAt: input.observedAt,
    };
    await client.query(
      `INSERT INTO faultline_agent_sessions
         (organization_id, id, document, updated_at)
       VALUES ($1, $2, $3::jsonb, $4::timestamptz)`,
      [
        input.organizationId,
        input.sessionId,
        JSON.stringify(session),
        input.observedAt,
      ],
    );
    await appendSessionAudit(client, input.organizationId, {
      actor: input.agentId,
      action: "agent.session.open",
      targetId: input.sessionId,
      reason: input.transport,
      at: input.observedAt,
    });
    await updateAgentReceipt(client, instanceId, input, agent.rows[0].document);
    await publishOutbox(
      client,
      instanceId,
      input.organizationId,
      "agentSessions.created",
      input.sessionId,
      session,
    );
    await client.query("COMMIT");
    return {
      session,
      replacedSessionIds: replacedSessionIds.slice(0, 20),
    };
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

export async function closePostgresAgentSession(
  pool: Pool,
  instanceId: string,
  input: PersistedSessionClose,
): Promise<Record<string, unknown> | undefined> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await setOrganizationScope(client, input.organizationId);
    const selected = await client.query<{
      document: Record<string, unknown>;
    }>(
      `SELECT document FROM faultline_agent_sessions
       WHERE organization_id = $1 AND id = $2
       FOR UPDATE`,
      [input.organizationId, input.sessionId],
    );
    const current = selected.rows[0]?.document;
    if (current?.agentId !== input.agentId || current.state !== "active") {
      await client.query("ROLLBACK");
      return undefined;
    }
    const session = {
      ...current,
      state: input.state,
      closedAt: input.observedAt,
      closeReason: input.reason,
    };
    await client.query(
      `UPDATE faultline_agent_sessions
       SET document = $3::jsonb, updated_at = $4::timestamptz
       WHERE organization_id = $1 AND id = $2`,
      [
        input.organizationId,
        input.sessionId,
        JSON.stringify(session),
        input.observedAt,
      ],
    );
    await appendSessionAudit(client, input.organizationId, {
      actor: input.agentId,
      action: "agent.session.close",
      targetId: input.sessionId,
      reason: input.reason,
      at: input.observedAt,
    });
    await publishOutbox(
      client,
      instanceId,
      input.organizationId,
      "agentSessions.changed",
      input.sessionId,
      session,
    );
    await client.query("COMMIT");
    return session;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

async function updateAgentReceipt(
  client: PoolClient,
  instanceId: string,
  input: PersistedSessionOpen,
  currentAgent: Record<string, unknown>,
): Promise<void> {
  const agent = {
    ...currentAgent,
    lastHeartbeatAt: input.observedAt,
  };
  await client.query(
    `UPDATE faultline_agents
     SET document = $3::jsonb, updated_at = $4::timestamptz
     WHERE organization_id = $1 AND id = $2`,
    [
      input.organizationId,
      input.agentId,
      JSON.stringify(agent),
      input.observedAt,
    ],
  );
  await publishOutbox(
    client,
    instanceId,
    input.organizationId,
    "agents.changed",
    input.agentId,
    agent,
  );
  const endpoint = await client.query<{
    document: Record<string, unknown>;
  }>(
    `UPDATE faultline_device_endpoints
     SET document = jsonb_set(
       document,
       '{lastSeenAt}',
       to_jsonb($3::text)
     ),
     updated_at = $3::timestamptz
     WHERE organization_id = $1 AND id = $2
     RETURNING document`,
    [input.organizationId, input.endpointId, input.observedAt],
  );
  if (endpoint.rows[0]) {
    await publishOutbox(
      client,
      instanceId,
      input.organizationId,
      "deviceEndpoints.changed",
      input.endpointId,
      endpoint.rows[0].document,
    );
  }
  if (!input.deviceId) return;
  const device = await client.query<{
    document: Record<string, unknown>;
  }>(
    `UPDATE faultline_devices
     SET document = jsonb_set(
       document,
       '{lastSeenAt}',
       to_jsonb($3::text)
     ),
     updated_at = $3::timestamptz
     WHERE organization_id = $1 AND id = $2
     RETURNING document`,
    [input.organizationId, input.deviceId, input.observedAt],
  );
  if (device.rows[0]) {
    await publishOutbox(
      client,
      instanceId,
      input.organizationId,
      "devices.changed",
      input.deviceId,
      device.rows[0].document,
    );
  }
}

async function setOrganizationScope(
  client: PoolClient,
  organizationId: string,
): Promise<void> {
  await client.query(
    "SELECT set_config('faultline.organization_id', $1, true)",
    [organizationId],
  );
}

async function appendSessionAudit(
  client: PoolClient,
  organizationId: string,
  input: {
    actor: string;
    action: string;
    targetId: string;
    reason: string;
    at: string;
  },
): Promise<void> {
  const audit = {
    id: `aud_${randomUUID()}`,
    organizationId,
    actor: input.actor,
    action: input.action,
    targetType: "agent-session",
    targetId: input.targetId,
    reason: input.reason,
    outcome: "succeeded",
    at: input.at,
  };
  await client.query(
    `INSERT INTO faultline_audits
       (organization_id, id, document, created_at)
     VALUES ($1, $2, $3::jsonb, $4::timestamptz)`,
    [
      organizationId,
      audit.id,
      JSON.stringify(audit),
      input.at,
    ],
  );
}

async function publishOutbox(
  client: PoolClient,
  instanceId: string,
  organizationId: string,
  topic: string,
  entityId: string,
  document: Record<string, unknown>,
): Promise<void> {
  const outbox = await client.query<{ sequence: string }>(
    `INSERT INTO faultline_outbox
       (organization_id, topic, entity_id, payload)
     VALUES ($1, $2, $3, $4::jsonb)
     RETURNING sequence`,
    [
      organizationId,
      topic,
      entityId,
      JSON.stringify(projectOutboxPayload(document)),
    ],
  );
  const sequence = outbox.rows[0]?.sequence;
  if (sequence) {
    await client.query(
      "SELECT pg_notify('faultline_outbox_events', $1)",
      [JSON.stringify({ instanceId, sequence })],
    );
  }
}

export async function heartbeatPostgresAgentSession(
  pool: Pool,
  input: PersistedSessionHeartbeat,
): Promise<{
  session: Record<string, unknown>;
  renewedCommandIds: string[];
} | undefined> {
  return retryPostgresTransaction(async () => {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(
        "SELECT set_config('faultline.organization_id', $1, true)",
        [input.organizationId],
      );
      const session = await client.query<{
        document: Record<string, unknown>;
      }>(
        `UPDATE faultline_agent_sessions
         SET document = jsonb_set(
           document,
           '{lastHeartbeatAt}',
           to_jsonb($4::text)
         ),
         updated_at = $4::timestamptz
         WHERE organization_id = $1
           AND id = $2
           AND document->>'agentId' = $3
           AND document->>'state' = 'active'
         RETURNING document`,
        [
          input.organizationId,
          input.sessionId,
          input.agentId,
          input.observedAt,
        ],
      );
      if (!session.rows[0]) {
        await client.query("ROLLBACK");
        return undefined;
      }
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
        [input.organizationId, input.agentId, input.observedAt],
      );
      if (agent.rowCount !== 1) {
        await client.query("ROLLBACK");
        return undefined;
      }
      await client.query(
        `UPDATE faultline_device_endpoints
         SET document = jsonb_set(
           document,
           '{lastSeenAt}',
           to_jsonb($3::text)
         ),
         updated_at = $3::timestamptz
         WHERE organization_id = $1 AND id = $2`,
        [input.organizationId, input.endpointId, input.observedAt],
      );
      const renewedCommandIds: string[] = [];
      if (input.activeCommandIds.length) {
        const commands = await client.query<{ id: string }>(
          `UPDATE faultline_commands
           SET document = jsonb_set(
             document,
             '{leaseExpiresAt}',
             to_jsonb($4::text)
           ),
           updated_at = $4::timestamptz
           WHERE organization_id = $1
             AND id = ANY($2::text[])
             AND document->>'leasedBy' = $3
             AND document->>'state' IN ('leased', 'acknowledged', 'running')
           RETURNING id`,
          [
            input.organizationId,
            input.activeCommandIds,
            input.agentId,
            input.leaseExpiresAt,
          ],
        );
        renewedCommandIds.push(...commands.rows.map((row) => row.id));
      }
      await client.query("COMMIT");
      return {
        session: session.rows[0].document,
        renewedCommandIds,
      };
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  });
}

export async function expireStalePostgresAgentSessions(
  pool: Pool,
  instanceId: string,
  cutoff: string,
  observedAt: string,
): Promise<number> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query(
      "SELECT set_config('faultline.organization_id', '*', true)",
    );
    const stale = await client.query<{
      organization_id: string;
      id: string;
      document: Record<string, unknown>;
    }>(`
      SELECT organization_id, id, document
      FROM faultline_agent_sessions
      WHERE document->>'state' = 'active'
        AND document->>'lastHeartbeatAt' < $1
      ORDER BY document->>'lastHeartbeatAt', organization_id, id
      LIMIT 200
      FOR UPDATE SKIP LOCKED
    `, [cutoff]);
    for (const row of stale.rows) {
      const session = {
        ...row.document,
        state: "stale",
        closedAt: observedAt,
        closeReason: "stale",
      };
      await client.query(
        `UPDATE faultline_agent_sessions
         SET document = $3::jsonb, updated_at = $4::timestamptz
         WHERE organization_id = $1 AND id = $2`,
        [
          row.organization_id,
          row.id,
          JSON.stringify(session),
          observedAt,
        ],
      );
      const audit = {
        id: `aud_${randomUUID()}`,
        organizationId: row.organization_id,
        actor: "system:session-reaper",
        action: "agent.session.stale",
        targetType: "agent-session",
        targetId: row.id,
        reason: "stale",
        outcome: "succeeded",
        at: observedAt,
      };
      await client.query(
        `INSERT INTO faultline_audits
           (organization_id, id, document, created_at)
         VALUES ($1, $2, $3::jsonb, $4::timestamptz)`,
        [
          row.organization_id,
          audit.id,
          JSON.stringify(audit),
          observedAt,
        ],
      );
      const outbox = await client.query<{ sequence: string }>(
        `INSERT INTO faultline_outbox
           (organization_id, topic, entity_id, payload)
         VALUES ($1, 'agentSessions.changed', $2, $3::jsonb)
         RETURNING sequence`,
        [
          row.organization_id,
          row.id,
          JSON.stringify(projectOutboxPayload(session)),
        ],
      );
      const sequence = outbox.rows[0]?.sequence;
      if (sequence) {
        await client.query(
          "SELECT pg_notify('faultline_outbox_events', $1)",
          [JSON.stringify({ instanceId, sequence })],
        );
      }
    }
    await client.query("COMMIT");
    return stale.rowCount ?? 0;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

export async function closePostgresBrokerAgentSessions(
  pool: Pool,
  instanceId: string,
  brokerInstanceId: string,
  observedAt: string,
): Promise<number> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query(
      "SELECT set_config('faultline.organization_id', '*', true)",
    );
    const sessions = await client.query<{
      organization_id: string;
      id: string;
      document: Record<string, unknown>;
    }>(
      `SELECT organization_id, id, document
       FROM faultline_agent_sessions
       WHERE document->>'brokerInstanceId' = $1
         AND document->>'state' = 'active'
       ORDER BY organization_id, id
       FOR UPDATE`,
      [brokerInstanceId],
    );
    for (const row of sessions.rows) {
      const session = {
        ...row.document,
        state: "closed",
        closedAt: observedAt,
        closeReason: "broker-shutdown",
      };
      await client.query(
        `UPDATE faultline_agent_sessions
         SET document = $3::jsonb, updated_at = $4::timestamptz
         WHERE organization_id = $1 AND id = $2`,
        [row.organization_id, row.id, JSON.stringify(session), observedAt],
      );
      await publishOutbox(
        client,
        instanceId,
        row.organization_id,
        "agentSessions.changed",
        row.id,
        session,
      );
    }
    await client.query("COMMIT");
    return sessions.rowCount ?? 0;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}
