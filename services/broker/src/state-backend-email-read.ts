import type { Pool, PoolClient } from "pg";
import type { EmailStateReader } from "./state-backend-types.js";

type SetTenantScope = (
  client: Pick<PoolClient, "query">,
  organizationId?: string,
) => Promise<void>;

async function readOne(
  pool: Pool,
  organizationId: string,
  setTenantScope: SetTenantScope,
  query: string,
  values: string[],
): Promise<Record<string, unknown> | undefined> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN READ ONLY");
    await setTenantScope(client, organizationId);
    const result = await client.query<{ document: Record<string, unknown> }>(query, values);
    await client.query("COMMIT");
    return result.rows[0]?.document;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

export function createPostgresEmailReader(
  pool: Pool,
  setTenantScope: SetTenantScope,
): EmailStateReader {
  return {
    listConversationIncidents: async (
      organizationId,
      accountId,
      lineage,
      repositorySlugs,
    ) => readMany(
      pool,
      organizationId,
      setTenantScope,
      `SELECT incident.document
         FROM faultline_email_conversations conversation
         CROSS JOIN LATERAL jsonb_array_elements_text(
           COALESCE(conversation.document->'linkedIncidentIds', '[]'::jsonb)
         ) linked(incident_id)
         JOIN faultline_incidents incident
           ON incident.organization_id = conversation.organization_id
          AND incident.id = linked.incident_id
        WHERE conversation.organization_id = $1
          AND conversation.document->>'accountId' = $2
          AND (
            conversation.document->>'providerConversationId' = ANY($3::text[])
            OR EXISTS (
              SELECT 1 FROM jsonb_array_elements_text(
                COALESCE(conversation.document->'messageIds', '[]'::jsonb)
              ) message_id
              WHERE message_id = ANY($3::text[])
            )
          )
          AND (
            cardinality($4::text[]) = 0
            OR incident.document#>>'{error,repository,slug}' = ANY($4::text[])
          )
        ORDER BY incident.document->>'lastSeenAt' DESC, incident.id
        LIMIT 8`,
      [organizationId, accountId, lineage, repositorySlugs],
    ),
    listEmailSemanticCandidates: async (
      organizationId,
      incidentId,
      repositorySlug,
      targetId,
    ) => readMany(
      pool,
      organizationId,
      setTenantScope,
      `SELECT document FROM faultline_incidents
        WHERE organization_id = $1
          AND id <> $2
          AND document#>>'{error,repository,slug}' = $3
          AND document->>'duplicateOfIncidentId' IS NULL
          AND (
            $4 = ''
            OR document->>'origin' <> 'email'
            OR document#>>'{email,targetId}' = $4
          )
        ORDER BY document->>'lastSeenAt' DESC, id DESC
        LIMIT 8`,
      [organizationId, incidentId, repositorySlug, targetId ?? ""],
    ),
    findIncidentEvidence: async (organizationId, incidentId) => {
      const client = await pool.connect();
      try {
        await client.query("BEGIN READ ONLY");
        await setTenantScope(client, organizationId);
        const incidentResult = await client.query<{ document: Record<string, unknown> }>(
          `SELECT document
             FROM faultline_incidents
            WHERE organization_id = $1 AND id = $2
            LIMIT 1`,
          [organizationId, incidentId],
        );
        const incident = incidentResult.rows[0]?.document;
        const email = record(incident?.email);
        const intakeId = stringValue(email.intakeId);
        if (!incident || !intakeId) {
          await client.query("COMMIT");
          return undefined;
        }
        const intakeResult = await client.query<{ document: Record<string, unknown> }>(
          `SELECT document
             FROM faultline_email_intakes
            WHERE organization_id = $1 AND id = $2
            LIMIT 1`,
          [organizationId, intakeId],
        );
        const intake = intakeResult.rows[0]?.document;
        if (!intake) {
          await client.query("COMMIT");
          return undefined;
        }
        const receiptId = stringValue(intake.receiptId);
        const receiptResult = receiptId
          ? await client.query<{ document: Record<string, unknown> }>(
              `SELECT document
                 FROM faultline_email_delivery_receipts
                WHERE organization_id = $1 AND id = $2
                LIMIT 1`,
              [organizationId, receiptId],
            )
          : { rows: [] as Array<{ document: Record<string, unknown> }> };
        const attachmentIds = stringArray(intake.attachmentIds);
        const attachmentResult = attachmentIds.length
          ? await client.query<{ document: Record<string, unknown> }>(
              `SELECT document
                 FROM faultline_email_attachments
                WHERE organization_id = $1 AND id = ANY($2::text[])`,
              [organizationId, attachmentIds],
            )
          : { rows: [] as Array<{ document: Record<string, unknown> }> };
        await client.query("COMMIT");
        return {
          incident,
          intake,
          attachments: attachmentResult.rows.map((row) => row.document),
          ...(receiptResult.rows[0] ? { receipt: receiptResult.rows[0].document } : {}),
        };
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      } finally {
        client.release();
      }
    },
    listPendingReclassificationRefs: async () => {
      const client = await pool.connect();
      try {
        await client.query("BEGIN READ ONLY");
        await setTenantScope(client);
        const result = await client.query<{
          organization_id: string;
          intake_id: string;
        }>(`
          SELECT organization_id, id AS intake_id
            FROM faultline_email_intakes
           WHERE document #>> '{reclassification,status}' IN ('queued', 'running')
           ORDER BY updated_at, organization_id, id
           LIMIT 100
        `);
        await client.query("COMMIT");
        return result.rows.map((row) => ({
          organizationId: row.organization_id,
          intakeId: row.intake_id,
        }));
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      } finally {
        client.release();
      }
    },
    listDueAccountRefs: async (observedAt) => {
      const client = await pool.connect();
      try {
        await client.query("BEGIN READ ONLY");
        await setTenantScope(client);
        const result = await client.query<{
          organization_id: string;
          account_id: string;
        }>(`
          WITH latest_desired AS (
            SELECT DISTINCT ON (organization_id)
              organization_id,
              document
            FROM faultline_desired_states
            ORDER BY organization_id, updated_at DESC, id DESC
          ), configured_accounts AS (
            SELECT
              desired.organization_id,
              account->>'id' AS account_id,
              greatest(
                5,
                least(
                  86400,
                  coalesce(nullif(account->>'pollIntervalSeconds', '')::integer, 60)
                )
              ) AS poll_seconds
            FROM latest_desired desired
            CROSS JOIN LATERAL jsonb_array_elements(
              CASE
                WHEN jsonb_typeof(desired.document #> '{configuration,emailIngestion,accounts}') = 'array'
                  THEN desired.document #> '{configuration,emailIngestion,accounts}'
                ELSE '[]'::jsonb
              END
            ) account
            WHERE account->>'enabled' = 'true'
              AND nullif(account->>'id', '') IS NOT NULL
          )
          SELECT configured.organization_id, configured.account_id
          FROM configured_accounts configured
          LEFT JOIN faultline_email_account_states state
            ON state.organization_id = configured.organization_id
           AND state.id = configured.account_id
          WHERE (
            state.document->'health'->>'lastSuccessfulPollAt' IS NULL
            OR (state.document->'health'->>'lastSuccessfulPollAt')::timestamptz
              + make_interval(secs => configured.poll_seconds) <= $1::timestamptz
          )
            AND (
              coalesce((state.document->'health'->>'consecutiveFailures')::integer, 0) <= 0
              OR state.document->'health'->>'lastCheckedAt' IS NULL
              OR (state.document->'health'->>'lastCheckedAt')::timestamptz
                + make_interval(secs => least(
                  300,
                  configured.poll_seconds * power(
                    2,
                    least(
                      5,
                      coalesce((state.document->'health'->>'consecutiveFailures')::integer, 0)
                    )
                  )
                )) <= $1::timestamptz
            )
            AND (
              state.document->>'leaseExpiresAt' IS NULL
              OR (state.document->>'leaseExpiresAt')::timestamptz <= $1::timestamptz
            )
          ORDER BY configured.organization_id, configured.account_id
        `, [observedAt]);
        await client.query("COMMIT");
        return result.rows.map((row) => ({
          organizationId: row.organization_id,
          accountId: row.account_id,
        }));
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      } finally {
        client.release();
      }
    },
    findLatestDesiredState: (organizationId) =>
      readOne(
        pool,
        organizationId,
        setTenantScope,
        `SELECT document
           FROM faultline_desired_states
          WHERE organization_id = $1
          ORDER BY updated_at DESC, id DESC
          LIMIT 1`,
        [organizationId],
      ),
    findIntakeByReceipt: (organizationId, receiptId) =>
      readOne(
        pool,
        organizationId,
        setTenantScope,
        `SELECT document
           FROM faultline_email_intakes
          WHERE organization_id = $1
            AND document->>'receiptId' = $2
          LIMIT 1`,
        [organizationId, receiptId],
      ),
    findCredentialById: (organizationId, credentialId) =>
      readOne(
        pool,
        organizationId,
        setTenantScope,
        `SELECT document
           FROM faultline_email_credentials
          WHERE organization_id = $1 AND id = $2
          LIMIT 1`,
        [organizationId, credentialId],
      ),
    findReprocessJobById: (organizationId, jobId) =>
      readOne(
        pool,
        organizationId,
        setTenantScope,
        `SELECT document
           FROM faultline_email_reprocess_jobs
          WHERE organization_id = $1 AND id = $2
          LIMIT 1`,
        [organizationId, jobId],
      ),
  };
}

async function readMany(
  pool: Pool,
  organizationId: string,
  setTenantScope: SetTenantScope,
  query: string,
  values: unknown[],
): Promise<Record<string, unknown>[]> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN READ ONLY");
    await setTenantScope(client, organizationId);
    const result = await client.query<{ document: Record<string, unknown> }>(
      query,
      values,
    );
    await client.query("COMMIT");
    return result.rows.map((row) => row.document);
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

function record(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null
    ? value as Record<string, unknown>
    : {};
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function stringArray(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((entry): entry is string => typeof entry === "string")
    : [];
}
