import { EngineActivityEventSchema, type EngineActivityEvent } from "@faultline/contracts";
import { currentT3RetentionSettings } from "./t3-retention.js";

export function activityRetentionCutoff(now = new Date()): string {
  return new Date(now.getTime() - currentT3RetentionSettings().rawDays * 86_400_000).toISOString();
}

export class RunActivityRequestError extends Error {}

export interface RunActivityRequest {
  organizationId: string;
  jobId: string;
  threadId?: string;
  before?: string;
  after?: string;
  limit?: number;
}
export interface RunActivityPage {
  items: EngineActivityEvent[];
  positions: Record<string, number>;
  nextCursor?: string;
  liveCursor: string;
  hasMore: boolean;
}
export interface RunActivityRecord {
  organizationId: string;
  jobId: string;
  position: number;
  revision: number;
  event: EngineActivityEvent;
}

export function activityCursor(input: RunActivityRequest, position: number): string {
  return Buffer.from(JSON.stringify([input.jobId, input.threadId ?? "", position])).toString("base64url");
}

export function activityPosition(input: RunActivityRequest, value?: string): number | undefined {
  if (!value) return undefined;
  try {
    const parsed: unknown = JSON.parse(Buffer.from(value, "base64url").toString());
    if (Array.isArray(parsed) && parsed.length === 3 && parsed[0] === input.jobId
      && parsed[1] === (input.threadId ?? "") && Number.isSafeInteger(parsed[2]) && parsed[2] >= 0) return parsed[2];
  } catch { /* Invalid cursors are rejected below. */ }
  throw new RunActivityRequestError("The transcript cursor does not belong to this run and thread.");
}

export function activityPage(records: RunActivityRecord[], input: RunActivityRequest): RunActivityPage {
  const limit = activityLimit(input);
  const before = activityPosition(input, input.before);
  const after = activityPosition(input, input.after);
  const cutoff = activityRetentionCutoff();
  const scoped = records.filter((record) => record.organizationId === input.organizationId
    && record.jobId === input.jobId && Date.parse(record.event.occurredAt) > Date.parse(cutoff)
    && (!input.threadId || record.event.threadId === input.threadId));
  const selected = scoped.filter((record) => (before === undefined || record.position < before)
    && (after === undefined || record.revision > after))
    .sort((left, right) => after === undefined ? right.position - left.position : left.revision - right.revision);
  const rows = selected.slice(0, limit);
  return activityPageResult(rows, input, selected.length > limit,
    after === undefined ? scoped.reduce((max, row) => Math.max(max, row.revision), 0) : rows.at(-1)?.revision ?? after);
}

export function activityLimit(input: RunActivityRequest): number {
  const limit = input.limit ?? 100;
  if (!Number.isInteger(limit) || limit < 1 || limit > 100 || (input.before && input.after)) {
    throw new RunActivityRequestError("Request one transcript direction with a page size from 1 to 100.");
  }
  return limit;
}

export function activityPageResult(rows: RunActivityRecord[], input: RunActivityRequest, hasMore: boolean, revision: number): RunActivityPage {
  return {
    items: (input.after ? rows : [...rows].reverse()).map((row) => row.event),
    positions: Object.fromEntries(rows.map((row) => [row.event.id, row.position])),
    ...(!input.after && hasMore && rows.length ? { nextCursor: activityCursor(input, rows.at(-1)!.position) } : {}),
    liveCursor: activityCursor(input, revision),
    hasMore,
  };
}

export function retainFileRunActivity(previous: unknown, document: Record<string, unknown>, previousRevision = 0): void {
  const cutoff = Date.parse(activityRetentionCutoff());
  const records = Array.isArray(previous) ? previous as RunActivityRecord[] : [];
  const jobs = Array.isArray(document.jobs) ? document.jobs as Array<Record<string, unknown>> : [];
  const keys = new Set(jobs.map((job) => `${job.organizationId}:${job.id}`));
  const retained = records.filter((record) => keys.has(`${record.organizationId}:${record.jobId}`) && Date.parse(record.event.occurredAt) > cutoff);
  const byKey = new Map(retained.map((record) => [`${record.organizationId}:${record.jobId}:${record.event.id}`, record]));
  let revision = records.reduce((max, record) => Math.max(max, record.revision), previousRevision);
  for (const job of jobs) {
    for (const value of Array.isArray(job.engineActivity) ? job.engineActivity : []) {
      const parsed = EngineActivityEventSchema.parse(value);
      if (Date.parse(parsed.occurredAt) <= cutoff) continue;
      const threadId = parsed.threadId ?? job.t3ThreadId ?? job.engineSessionId;
      const event = threadId ? { ...parsed, threadId: String(threadId) } : parsed;
      const key = `${job.organizationId}:${job.id}:${event.id}`;
      const current = byKey.get(key);
      if (current && JSON.stringify(current.event) === JSON.stringify(event)) continue;
      const next = { organizationId: String(job.organizationId), jobId: String(job.id),
        position: current?.position ?? revision + 1, revision: ++revision, event };
      byKey.set(key, next);
    }
  }
  document.runActivityHistory = [...byKey.values()];
  document.runActivityRevision = revision;
}
