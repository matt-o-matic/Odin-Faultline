import type { Pool } from "pg";
import { setTenantScope } from "./state-backend-transaction-scope.js";
import { REPORT_INCIDENT_LIMIT, REPORT_RUN_LIMIT, type ReportsDocument, type ReportsRequest } from "./reports.js";

/** Bounded, tenant-scoped projections: never load transcripts, artifact bodies, or the full organization document. */
export async function readPostgresReports(pool: Pool, input: ReportsRequest): Promise<ReportsDocument> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    await setTenantScope(client, input.organizationId);
    const incidents = await client.query<{ document: ReportsDocument["incidents"][number] }>(`
      SELECT jsonb_build_object('id', id, 'title', COALESCE(document->>'canonicalTitle', document->>'title'),
        'firstSeenAt', document->>'firstSeenAt',
        'sourceId', COALESCE(document#>>'{error,attributes,sourceId}', document#>>'{error,source}'),
        'sourceLabel', document#>>'{error,source}',
        'repository', COALESCE(document#>>'{repositoryOverride,slug}', document#>>'{error,repository,slug}', 'unknown')) AS document
      FROM faultline_incidents WHERE organization_id = $1 AND document->>'duplicateOfIncidentId' IS NULL
        AND ($2::timestamptz IS NULL OR (document->>'firstSeenAt')::timestamptz >= $2::timestamptz)
        AND ($3::timestamptz IS NULL OR (document->>'firstSeenAt')::timestamptz <= $3::timestamptz)
      ORDER BY (document->>'firstSeenAt')::timestamptz DESC, id LIMIT $4
    `, [input.organizationId, input.from ?? null, input.to ?? null, REPORT_INCIDENT_LIMIT + 1]);
    const selected = incidents.rows.slice(0, REPORT_INCIDENT_LIMIT).map((row) => row.document);
    const jobs = await client.query<{ document: ReportsDocument["jobs"][number] }>(`
      WITH selected_jobs AS MATERIALIZED (
        SELECT id, document FROM faultline_jobs WHERE organization_id = $1
          AND (document->>'incidentId' = ANY($2::text[]) OR COALESCE(document->'combinedIncidentIds', '[]') ?| $2::text[])
        ORDER BY (document->>'createdAt')::timestamptz DESC, id LIMIT $3
      )
      SELECT jsonb_strip_nulls(jsonb_build_object(
        'id', j.id, 'incidentId', j.document->'incidentId', 'combinedIncidentIds', j.document->'combinedIncidentIds',
        'createdAt', j.document->'createdAt', 'repositorySlug', j.document->'repositorySlug', 'claimedBy', j.document->'claimedBy',
        'engineWorkspace', jsonb_build_object('stationId', j.document#>'{engineWorkspace,stationId}'),
        'cost', j.document->'cost', 'followUps', (j.document->'followUps') - 'sessions',
        'changeEvidence', CASE WHEN j.document->'manifest' IS NOT NULL THEN jsonb_build_object(
          'capturedAt', j.document#>'{manifest,capturedAt}',
          'summary', split_part(trim(j.document#>>'{manifest,diffSummary}'), E'\\n', -1),
          'binary', COALESCE((j.document#>>'{manifest,diffSummary}') ~ '[|][[:space:]]+Bin[[:space:]]+[0-9]+[[:space:]]+->', false),
          'preexistingFiles', jsonb_array_length(COALESCE(j.document#>'{manifest,preexistingFiles}', '[]')),
          'files', file_counts.files, 'uniqueFiles', file_counts.unique_files,
          'untrackedFiles', file_counts.untracked_files, 'addedFiles', file_counts.added_files,
          'deletedFiles', file_counts.deleted_files, 'modifiedFiles', file_counts.modified_files) ELSE NULL END,
        'providerReferences', j.document->'providerReferences',
        'engineRoutes', COALESCE((SELECT jsonb_agg(jsonb_build_object('engineSessionId', route->'engineSessionId',
          'selection', jsonb_build_object('selectionId', route#>'{selection,selectionId}',
            'modelId', route#>'{selection,modelId}', 'reasoningEffort', route#>'{selection,reasoningEffort}')))
          FROM jsonb_array_elements(COALESCE(j.document->'engineRoutes', '[]')) route), '[]'),
        't3Sessions', COALESCE((SELECT jsonb_agg(jsonb_build_object('sessionId', session->'sessionId',
          'routeSelectionId', session->'routeSelectionId', 'modelId', session->'modelId', 'reasoningEffort', session->'reasoningEffort')) FROM (
            SELECT document->'session' AS session FROM faultline_t3_session_records
            WHERE organization_id = $1 AND document->>'jobId' = j.id
            ORDER BY document->>'updatedAt' DESC LIMIT 51
          ) retained), '[]') || COALESCE((SELECT jsonb_agg(jsonb_build_object('sessionId', session->'sessionId',
            'routeSelectionId', session->'routeSelectionId', 'modelId', session->'modelId', 'reasoningEffort', session->'reasoningEffort'))
            FROM jsonb_array_elements(COALESCE(j.document->'t3Sessions', '[]')) session), '[]'))
      ) AS document FROM selected_jobs j
      CROSS JOIN LATERAL (SELECT count(*) AS files, count(DISTINCT file->>'path') AS unique_files,
        count(*) FILTER (WHERE file->>'state' = 'untracked') AS untracked_files,
        count(*) FILTER (WHERE file->>'state' = 'added') AS added_files,
        count(*) FILTER (WHERE file->>'state' = 'deleted') AS deleted_files,
        count(*) FILTER (WHERE file->>'state' IN ('modified', 'renamed')) AS modified_files
        FROM jsonb_array_elements(COALESCE(j.document#>'{manifest,files}', '[]')) file) file_counts
      ORDER BY (j.document->>'createdAt')::timestamptz DESC, j.id
    `, [input.organizationId, selected.map((incident) => incident.id), REPORT_RUN_LIMIT + 1]);
    const selectedJobs = jobs.rows.slice(0, REPORT_RUN_LIMIT).map((row) => row.document);
    const selectedPrUrls = [...new Set(selectedJobs.flatMap((job) => job.providerReferences
      .filter((ref) => ref.kind === "pull-request" || ref.kind === "merge-request").map((ref) => ref.url.replace(/[?#].*$/, "").replace(/\/$/, ""))))];
    const owners = selectedPrUrls.length ? await client.query<{ key: string; count: number }>(`
      SELECT ref->>'adapterId' || ':' || regexp_replace(regexp_replace(ref->>'url', '[?#].*$', ''), '/$', '') AS key,
        count(DISTINCT j.id)::int AS count
      FROM faultline_jobs j CROSS JOIN LATERAL jsonb_array_elements(COALESCE(j.document->'providerReferences', '[]')) ref
      WHERE j.organization_id = $1 AND ref->>'kind' IN ('pull-request', 'merge-request')
        AND regexp_replace(regexp_replace(ref->>'url', '[?#].*$', ''), '/$', '') = ANY($2::text[])
      GROUP BY key
    `, [input.organizationId, selectedPrUrls]) : { rows: [] };
    const stationIds = [...new Set(selectedJobs.flatMap((job) => [job.claimedBy, job.engineWorkspace?.stationId].filter((id): id is string => !!id)))];
    const agents = await client.query<{ document: ReportsDocument["agents"][number] }>(`
      SELECT jsonb_build_object('id', id, 'deviceId', document->'deviceId', 'displayName', document->'displayName') AS document
      FROM faultline_agents WHERE organization_id = $1 AND id = ANY($2::text[])
    `, [input.organizationId, stationIds]);
    await client.query("COMMIT");
    return { incidents: selected, jobs: selectedJobs, agents: agents.rows.map((row) => row.document), prOwners: owners.rows,
      truncated: incidents.rows.length > REPORT_INCIDENT_LIMIT || jobs.rows.length > REPORT_RUN_LIMIT };
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally { client.release(); }
}
