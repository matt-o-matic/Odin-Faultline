import {
  T3SessionReferenceSchema,
  type T3SessionReference,
} from "@faultline/contracts";

export interface T3SessionRecord {
  organizationId: string;
  jobId: string;
  session: T3SessionReference;
  createdAt: string;
  updatedAt: string;
}

export function parseT3SessionRecords(value: unknown): T3SessionRecord[] {
  return Array.isArray(value)
    ? value.flatMap((candidate) => {
      const record = candidate as Record<string, unknown>;
      const session = T3SessionReferenceSchema.safeParse(record.session);
      return session.success
        && typeof record.organizationId === "string"
        && typeof record.jobId === "string"
        && typeof record.createdAt === "string"
        && typeof record.updatedAt === "string"
        ? [{
            organizationId: record.organizationId,
            jobId: record.jobId,
            session: session.data,
            createdAt: record.createdAt,
            updatedAt: record.updatedAt,
          }]
        : [];
    })
    : [];
}
