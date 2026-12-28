import { readFile } from "node:fs/promises";
import type { Pool, PoolClient } from "pg";
import {
  artifactPageFromRecords,
  decodeArtifactPageCursor,
  encodeArtifactPageCursor,
  normalizeArtifactPageLimit,
  parseArtifactRecord,
  type ArtifactPage,
  type ArtifactPageRequest,
} from "./state-backend-artifacts.js";
import { filterTenantDocument } from "./state-backend-tenant-document.js";

type SetTenantScope = (
  client: Pick<PoolClient, "query">,
  organizationId?: string,
) => Promise<void>;

export async function listFileArtifactsPage(
  path: string,
  input: ArtifactPageRequest,
): Promise<ArtifactPage> {
  const document = filterTenantDocument(
    JSON.parse(await readFile(path, "utf8")) as unknown,
    input.organizationId,
  ) as { artifacts?: unknown; artifactDeletionJobs?: unknown };
  const artifacts = Array.isArray(document.artifacts)
    ? document.artifacts.flatMap((value) => {
        const artifact = parseArtifactRecord(value);
        return artifact ? [artifact] : [];
      })
    : [];
  const deletionJobs = Array.isArray(document.artifactDeletionJobs)
    ? document.artifactDeletionJobs.flatMap((value) => {
        if (typeof value !== "object" || value === null) return [];
        const candidate = value as Record<string, unknown>;
        return typeof candidate.artifactId === "string"
          && typeof candidate.state === "string"
          ? [{ artifactId: candidate.artifactId, state: candidate.state }]
          : [];
      })
    : [];
  return artifactPageFromRecords(artifacts, deletionJobs, input);
}

export async function listPostgresArtifactsPage(
  pool: Pool,
  input: ArtifactPageRequest,
  setTenantScope: SetTenantScope,
): Promise<ArtifactPage> {
  const limit = normalizeArtifactPageLimit(input.limit);
  const cursor = decodeArtifactPageCursor(input.cursor);
  const client = await pool.connect();
  try {
    await client.query("BEGIN READ ONLY");
    await setTenantScope(client, input.organizationId);
    const result = await client.query<{ document: unknown }>(
      `SELECT a.document
         FROM faultline_artifacts AS a
        WHERE a.organization_id = $1
          AND ($2::text[] IS NULL OR a.document->>'category' = ANY($2::text[]))
          AND ($3::text IS NULL OR a.document->>'jobId' = $3)
          AND ($7::text IS NULL OR a.document->>'incidentId' = $7)
          AND NOT EXISTS (
            SELECT 1
              FROM faultline_artifact_deletion_jobs AS d
             WHERE d.organization_id = a.organization_id
               AND d.document->>'artifactId' = a.id
               AND d.document->>'state' <> 'completed'
          )
          AND (
            $4::text IS NULL
            OR (a.document->>'createdAt', a.document->>'id') > ($4, $5)
          )
        ORDER BY a.document->>'createdAt' ASC, a.document->>'id' ASC
        LIMIT $6`,
      [
        input.organizationId,
        input.categories?.length ? [...input.categories] : null,
        input.jobId ?? null,
        cursor?.createdAt ?? null,
        cursor?.id ?? null,
        limit + 1,
        input.incidentId ?? null,
      ],
    );
    const records = result.rows.flatMap((row) => {
      const artifact = parseArtifactRecord(row.document);
      return artifact ? [artifact] : [];
    });
    const items = records.slice(0, limit);
    await client.query("COMMIT");
    return {
      items,
      ...(records.length > limit && items.length
        ? { nextCursor: encodeArtifactPageCursor(items.at(-1)!) }
        : {}),
    };
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

export async function findPostgresArtifactById(
  pool: Pool,
  organizationId: string,
  artifactId: string,
  setTenantScope: SetTenantScope,
  lookup: "id" | "operationKey" = "id",
): Promise<Record<string, unknown> | undefined> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN READ ONLY");
    await setTenantScope(client, organizationId);
    const result = await client.query<{ document: Record<string, unknown> }>(
      `SELECT a.document
         FROM faultline_artifacts AS a
        WHERE a.organization_id = $1
          AND ${lookup === "id" ? "a.id" : "a.document->>'operationKey'"} = $2
          AND NOT EXISTS (
            SELECT 1
              FROM faultline_artifact_deletion_jobs AS d
             WHERE d.organization_id = a.organization_id
               AND d.document->>'artifactId' = a.id
               AND d.document->>'state' <> 'completed'
          )
        LIMIT 1`,
      [organizationId, artifactId],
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
