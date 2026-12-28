interface T3SyncViewer {
  viewerId: string;
  actor: string;
  expiresAt: string;
}

export interface T3SyncDemandRecord {
  organizationId: string;
  runId: string;
  stationId: string;
  createdAt: string;
  updatedAt: string;
  viewers: T3SyncViewer[];
  leaseExpiresAt?: string;
  wakeRequestedAt?: string;
}

export function parseT3SyncDemandRecords(value: unknown): T3SyncDemandRecord[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((candidate) => {
    if (!candidate || typeof candidate !== "object") return [];
    const record = candidate as Record<string, unknown>;
    if (typeof record.organizationId !== "string"
      || typeof record.runId !== "string"
      || typeof record.stationId !== "string"
      || typeof record.createdAt !== "string"
      || typeof record.updatedAt !== "string"
      || !Array.isArray(record.viewers)) return [];
    const viewers = record.viewers.flatMap((viewer) => {
      if (!viewer || typeof viewer !== "object") return [];
      const item = viewer as Record<string, unknown>;
      return typeof item.viewerId === "string"
        && typeof item.actor === "string"
        && typeof item.expiresAt === "string"
        ? [{
            viewerId: item.viewerId,
            actor: item.actor,
            expiresAt: item.expiresAt,
          }]
        : [];
    });
    return [{
      organizationId: record.organizationId,
      runId: record.runId,
      stationId: record.stationId,
      createdAt: record.createdAt,
      updatedAt: record.updatedAt,
      viewers,
      ...(typeof record.leaseExpiresAt === "string"
        ? { leaseExpiresAt: record.leaseExpiresAt }
        : {}),
      ...(typeof record.wakeRequestedAt === "string"
        ? { wakeRequestedAt: record.wakeRequestedAt }
        : {}),
    }];
  });
}
