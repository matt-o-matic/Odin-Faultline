import type { Pool, PoolClient } from "pg";

export async function findPostgresPortalSessionByTokenHash(
  pool: Pool,
  tokenHash: string,
): Promise<Record<string, unknown> | undefined> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN READ ONLY");
    await setTenantScope(client);
    const result = await client.query<{ document: Record<string, unknown> }>(
      `SELECT document
       FROM faultline_portal_sessions
       WHERE document->>'tokenHash' = $1
       LIMIT 1`,
      [tokenHash],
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

export async function authenticatePostgresPortalSession(
  pool: Pool,
  tokenHash: string,
  now: string,
): Promise<{
  session: Record<string, unknown>;
  membership: Record<string, unknown>;
} | undefined> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await setTenantScope(client);
    const authenticatedResult = await client.query<{
      document: Record<string, unknown>;
      membership: Record<string, unknown>;
    }>(
      `UPDATE faultline_portal_sessions AS sessions
       SET document = sessions.document || jsonb_build_object(
             'lastSeenAt', to_char(
               $2::timestamptz AT TIME ZONE 'UTC',
               'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'
             ),
             'idleExpiresAt', to_char(
               LEAST(
                 $2::timestamptz
                   + (sessions.document->>'idleTimeoutSeconds')::double precision
                     * interval '1 second',
                 (sessions.document->>'absoluteExpiresAt')::timestamptz
               ) AT TIME ZONE 'UTC',
               'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'
             )
           ),
           updated_at = $2::timestamptz
       FROM faultline_tenant_memberships AS memberships
       WHERE sessions.document->>'tokenHash' = $1
         AND sessions.document->>'revokedAt' IS NULL
         AND NULLIF(sessions.document->>'idleExpiresAt', '')::timestamptz
           > $2::timestamptz
         AND NULLIF(sessions.document->>'absoluteExpiresAt', '')::timestamptz
           > $2::timestamptz
         AND memberships.organization_id = sessions.organization_id
         AND memberships.id = sessions.document->>'membershipId'
         AND memberships.document->>'status' = 'active'
       RETURNING sessions.document, memberships.document AS membership`,
      [tokenHash, now],
    );
    const authenticated = authenticatedResult.rows[0];
    if (authenticated) {
      await client.query("COMMIT");
      return {
        session: authenticated.document,
        membership: authenticated.membership,
      };
    }
    await client.query(
      `UPDATE faultline_portal_sessions AS sessions
       SET document = sessions.document || jsonb_build_object(
             'revokedAt', to_char(
               $2::timestamptz AT TIME ZONE 'UTC',
               'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'
             ),
             'revocationReason', CASE
               WHEN NOT EXISTS (
                 SELECT 1
                 FROM faultline_tenant_memberships AS memberships
                 WHERE memberships.organization_id = sessions.organization_id
                   AND memberships.id = sessions.document->>'membershipId'
                   AND memberships.document->>'status' = 'active'
               ) THEN 'membership-disabled'
               ELSE 'expired'
             END
           ),
           updated_at = $2::timestamptz
       WHERE sessions.document->>'tokenHash' = $1
         AND sessions.document->>'revokedAt' IS NULL
         AND (
           NULLIF(sessions.document->>'idleExpiresAt', '')::timestamptz
             <= $2::timestamptz
           OR NULLIF(sessions.document->>'absoluteExpiresAt', '')::timestamptz
             <= $2::timestamptz
           OR sessions.document->>'idleExpiresAt' IS NULL
           OR sessions.document->>'absoluteExpiresAt' IS NULL
           OR NOT EXISTS (
             SELECT 1
             FROM faultline_tenant_memberships AS memberships
             WHERE memberships.organization_id = sessions.organization_id
               AND memberships.id = sessions.document->>'membershipId'
               AND memberships.document->>'status' = 'active'
           )
         )`,
      [tokenHash, now],
    );
    await client.query("COMMIT");
    return undefined;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

export async function findRefreshablePostgresPortalSession(
  pool: Pool,
  tokenHash: string,
  now: string,
): Promise<{
  session: Record<string, unknown>;
  membership: Record<string, unknown>;
} | undefined> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN READ ONLY");
    await setTenantScope(client);
    const result = await client.query<{
      document: Record<string, unknown>;
      membership: Record<string, unknown>;
    }>(
      `SELECT sessions.document,
              memberships.document AS membership
       FROM faultline_portal_sessions AS sessions
       JOIN faultline_tenant_memberships AS memberships
         ON memberships.organization_id = sessions.organization_id
        AND memberships.id = sessions.document->>'membershipId'
       WHERE sessions.document->>'tokenHash' = $1
         AND sessions.document->>'protectedRefreshToken' IS NOT NULL
         AND NULLIF(sessions.document->>'refreshExpiresAt', '')::timestamptz
           > $2::timestamptz
         AND (
           sessions.document->>'revokedAt' IS NULL
           OR sessions.document->>'revocationReason' = 'expired'
         )
         AND memberships.document->>'status' = 'active'
       LIMIT 1`,
      [tokenHash, now],
    );
    await client.query("COMMIT");
    const refreshable = result.rows[0];
    return refreshable
      ? {
          session: refreshable.document,
          membership: refreshable.membership,
        }
      : undefined;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

export async function renewPostgresPortalSession(
  pool: Pool,
  input: {
    tokenHash: string;
    now: string;
    replacement: Record<string, unknown>;
  },
): Promise<Record<string, unknown> | undefined> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await setTenantScope(client);
    const renewed = await client.query<{
      organization_id: string;
      membership: Record<string, unknown>;
    }>(
      `UPDATE faultline_portal_sessions AS sessions
       SET document = (
             sessions.document
               - 'protectedRefreshToken'
               - 'refreshExpiresAt'
               - 'revokedBy'
           ) || jsonb_build_object(
             'revokedAt', to_char(
               $2::timestamptz AT TIME ZONE 'UTC',
               'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'
             ),
             'revocationReason', 'rotated',
             'replacedBySessionId', $3::jsonb->>'sessionId'
           ),
           updated_at = $2::timestamptz
       FROM faultline_tenant_memberships AS memberships
       WHERE sessions.document->>'tokenHash' = $1
         AND sessions.organization_id = $3::jsonb->>'organizationId'
         AND sessions.document->>'membershipId'
           = $3::jsonb->>'membershipId'
         AND sessions.document->>'protectedRefreshToken' IS NOT NULL
         AND NULLIF(sessions.document->>'refreshExpiresAt', '')::timestamptz
           > $2::timestamptz
         AND (
           sessions.document->>'revokedAt' IS NULL
           OR sessions.document->>'revocationReason' = 'expired'
         )
         AND memberships.organization_id = sessions.organization_id
         AND memberships.id = sessions.document->>'membershipId'
         AND memberships.document->>'status' = 'active'
       RETURNING sessions.organization_id,
         memberships.document AS membership`,
      [input.tokenHash, input.now, JSON.stringify(input.replacement)],
    );
    const identity = renewed.rows[0];
    if (!identity) {
      await client.query("COMMIT");
      return undefined;
    }
    await client.query(
      `INSERT INTO faultline_portal_sessions (
         organization_id,
         id,
         document,
         updated_at
       ) VALUES ($1, $2, $3::jsonb, $4::timestamptz)`,
      [
        identity.organization_id,
        input.replacement.sessionId,
        JSON.stringify(input.replacement),
        input.now,
      ],
    );
    await client.query("COMMIT");
    return identity.membership;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

async function setTenantScope(client: PoolClient): Promise<void> {
  await client.query(
    "SELECT set_config('faultline.organization_id', $1, true)",
    ["*"],
  );
}
