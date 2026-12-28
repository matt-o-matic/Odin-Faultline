import {
  ArtifactCategorySchema,
  ArtifactRecordSchema,
  type ArtifactCategory,
  type ArtifactRecord,
} from "@faultline/contracts";
import { z } from "zod";

export const ARTIFACT_PAGE_MAX = 100;

export class ArtifactMetadataError extends Error {
  constructor(message: string, readonly statusCode: 400 | 409) {
    super(message);
    this.name = "ArtifactMetadataError";
  }
}

const ArtifactPageCursorSchema = z.object({
  createdAt: z.string().datetime({ offset: true }),
  id: z.string().min(1).max(160),
}).strict();

export interface ArtifactPageRequest {
  organizationId: string;
  categories?: readonly ArtifactCategory[];
  jobId?: string;
  incidentId?: string;
  cursor?: string;
  limit: number;
}

export interface ArtifactPage {
  items: ArtifactRecord[];
  nextCursor?: string;
}

export function encodeArtifactPageCursor(value: {
  createdAt: string;
  id: string;
}): string {
  return Buffer.from(JSON.stringify(ArtifactPageCursorSchema.parse({
    createdAt: value.createdAt,
    id: value.id,
  })), "utf8")
    .toString("base64url");
}

export function decodeArtifactPageCursor(value: string | undefined): {
  createdAt: string;
  id: string;
} | undefined {
  if (!value) return undefined;
  try {
    return ArtifactPageCursorSchema.parse(
      JSON.parse(Buffer.from(value, "base64url").toString("utf8")),
    );
  } catch {
    throw new Error("Artifact continuation cursor is invalid.");
  }
}

export function normalizeArtifactPageLimit(limit: number): number {
  if (!Number.isInteger(limit) || limit < 1 || limit > ARTIFACT_PAGE_MAX) {
    throw new Error(`Artifact page limit must be an integer from 1 to ${ARTIFACT_PAGE_MAX}.`);
  }
  return limit;
}

export function artifactPageFromRecords(
  records: ArtifactRecord[],
  deletionJobs: Array<{ artifactId: string; state: string }>,
  request: ArtifactPageRequest,
): ArtifactPage {
  const limit = normalizeArtifactPageLimit(request.limit);
  const cursor = decodeArtifactPageCursor(request.cursor);
  const categories = request.categories?.length
    ? new Set(request.categories)
    : undefined;
  const pendingDeletion = new Set(
    deletionJobs
      .filter((job) => job.state !== "completed")
      .map((job) => job.artifactId),
  );
  const eligible = records
    .filter((artifact) =>
      artifact.organizationId === request.organizationId
      && (!request.jobId || artifact.jobId === request.jobId)
      && (!request.incidentId || artifact.incidentId === request.incidentId)
      && (!categories || categories.has(artifact.category))
      && !pendingDeletion.has(artifact.id))
    .sort(compareArtifactKey)
    .filter((artifact) => !cursor || compareArtifactKey(artifact, cursor) > 0);
  const page = eligible.slice(0, limit);
  return {
    items: page,
    ...(eligible.length > limit && page.length
      ? { nextCursor: encodeArtifactPageCursor(page.at(-1)!) }
      : {}),
  };
}

export function parseArtifactRecord(value: unknown): ArtifactRecord | undefined {
  const parsed = ArtifactRecordSchema.safeParse(value);
  return parsed.success ? parsed.data : undefined;
}

export function artifactCategoryValues(): readonly ArtifactCategory[] {
  return ArtifactCategorySchema.options;
}

function compareArtifactKey(
  left: Pick<ArtifactRecord, "createdAt" | "id">,
  right: Pick<ArtifactRecord, "createdAt" | "id">,
): number {
  return left.createdAt.localeCompare(right.createdAt)
    || left.id.localeCompare(right.id);
}
