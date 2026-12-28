import type { Pool, PoolClient } from "pg";
import type { AzureDevOpsStateReader } from "./state-backend-types.js";

type SetTenantScope = (
  client: Pick<PoolClient, "query">,
  organizationId?: string,
) => Promise<void>;

export function createPostgresAzureDevOpsReader(
  pool: Pool,
  setTenantScope: SetTenantScope,
): AzureDevOpsStateReader {
  return {
    listDueSourceRefs: async (observedAt) => {
      const client = await pool.connect();
      try {
        await client.query("BEGIN READ ONLY");
        await setTenantScope(client);
        const result = await client.query<{
          organization_id: string;
          source_id: string;
        }>(`
          WITH latest_desired AS (
            SELECT DISTINCT ON (organization_id)
              organization_id,
              document
            FROM faultline_desired_states
            ORDER BY organization_id, updated_at DESC, id DESC
          ), configured_sources AS (
            SELECT
              desired.organization_id,
              source->>'id' AS source_id,
              greatest(
                5,
                least(
                  86400,
                  coalesce(nullif(source->>'pollIntervalSeconds', '')::integer, 60)
                )
              ) AS poll_seconds
            FROM latest_desired desired
            CROSS JOIN LATERAL jsonb_array_elements(
              CASE
                WHEN jsonb_typeof(desired.document #> '{configuration,azureDevOpsIngestion,sources}') = 'array'
                  THEN desired.document #> '{configuration,azureDevOpsIngestion,sources}'
                ELSE '[]'::jsonb
              END
            ) source
            WHERE source->>'enabled' = 'true'
              AND nullif(source->>'id', '') IS NOT NULL
          )
          SELECT configured.organization_id, configured.source_id
          FROM configured_sources configured
          LEFT JOIN faultline_azure_devops_source_states state
            ON state.organization_id = configured.organization_id
           AND state.id = configured.source_id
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
          ORDER BY configured.organization_id, configured.source_id
        `, [observedAt]);
        await client.query("COMMIT");
        return result.rows.map((row) => ({
          organizationId: row.organization_id,
          sourceId: row.source_id,
        }));
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      } finally {
        client.release();
      }
    },
    listLinksForSource: async (organizationId, sourceId) => {
      const client = await pool.connect();
      try {
        await client.query("BEGIN READ ONLY");
        await setTenantScope(client, organizationId);
        const result = await client.query<{
          link: unknown;
          incident: unknown;
          intake: unknown | null;
        }>(`
          SELECT
            link.document AS link,
            incident.document AS incident,
            intake.document AS intake
          FROM faultline_azure_devops_work_item_links link
          JOIN faultline_incidents incident
            ON incident.organization_id = link.organization_id
           AND incident.id = link.document->>'incidentId'
          LEFT JOIN faultline_azure_devops_intakes intake
            ON intake.organization_id = link.organization_id
           AND intake.document->>'sourceId' = $2
           AND (intake.document #>> '{workItem,id}')::integer
             = (link.document->>'workItemId')::integer
          WHERE link.organization_id = $1
            AND link.document->>'sourceId' = $2
          ORDER BY link.updated_at DESC
        `, [organizationId, sourceId]);
        await client.query("COMMIT");
        return result.rows.map((row) => ({
          link: row.link,
          incident: row.incident,
          ...(row.intake ? { intake: row.intake } : {}),
        }));
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      } finally {
        client.release();
      }
    },
  };
}
