import {
  accumulateT3Usage,
  mergeRunCost,
  mergeT3Usage,
  type T3SessionReference,
  type T3SessionUsage,
  type T3UsageActivity,
} from "@faultline/contracts";
import type { BrokerData } from "./store-data.js";
import type { StoreContext } from "./store-context.js";

/** One T3 `context-window.updated` activity exported from a station's T3 database. */
export interface T3UsageRecord extends T3UsageActivity {
  threadId: string;
}

export interface T3UsageBackfillChange {
  jobId: string;
  sessionId: string;
  modelId: string;
  requests: number;
  estimatedUsd?: number;
}

/** Sums exported per-request usage into usage per T3 thread. */
export function usageByThread(records: readonly T3UsageRecord[]): Map<string, T3SessionUsage> {
  const usage = new Map<string, T3SessionUsage>();
  for (const record of [...records].sort((left, right) => left.sequence - right.sequence)) {
    usage.set(record.threadId, accumulateT3Usage(usage.get(record.threadId), record));
  }
  return usage;
}

/**
 * Records usage for T3 sessions that ran before stations reported it. Usage
 * counted from the thread's first event replaces a station's partial report.
 */
export class T3UsageBackfillStore {
  constructor(private readonly context: StoreContext) {}

  async backfill(
    organizationId: string,
    usage: ReadonlyMap<string, T3SessionUsage>,
    execute: boolean,
  ): Promise<T3UsageBackfillChange[]> {
    const data = await this.context.read({ organizationId, collections: ["jobs", "t3SessionRecords"] });
    const jobIds = data.jobs.filter((job) => job.organizationId === organizationId
      && sessionsFor(data, job.id, organizationId).some((session) => usage.has(session.sessionId)))
      .map((job) => job.id);
    if (!execute || !jobIds.length) return applyUsage(structuredClone(data), organizationId, jobIds, usage);
    return this.context.mutate((current) => applyUsage(current, organizationId, jobIds, usage), {
      organizationId,
      locks: [{ collection: "jobs", ids: jobIds }, { collection: "t3SessionRecords" }],
    });
  }
}

function sessionsFor(data: Pick<BrokerData, "jobs" | "t3SessionRecords">, jobId: string, organizationId: string): T3SessionReference[] {
  const job = data.jobs.find((candidate) => candidate.id === jobId && candidate.organizationId === organizationId);
  return [
    ...(job?.t3Sessions ?? []),
    ...data.t3SessionRecords
      .filter((record) => record.organizationId === organizationId && record.jobId === jobId)
      .map((record) => record.session),
  ];
}

function applyUsage(
  data: BrokerData,
  organizationId: string,
  jobIds: readonly string[],
  usage: ReadonlyMap<string, T3SessionUsage>,
): T3UsageBackfillChange[] {
  const changes: T3UsageBackfillChange[] = [];
  for (const job of data.jobs) {
    if (job.organizationId !== organizationId || !jobIds.includes(job.id)) continue;
    const merged = new Map<string, T3SessionReference>();
    for (const session of sessionsFor(data, job.id, organizationId)) {
      const counted = usage.get(session.sessionId);
      if (!counted) continue;
      session.usage = mergeT3Usage(session.usage, counted);
      merged.set(session.sessionId, session);
    }
    const cost = mergeRunCost(job.cost, [...merged.values()]);
    if (cost) job.cost = cost;
    for (const session of merged.values()) {
      const estimatedUsd = cost?.sessions.find((entry) => entry.sessionId === session.sessionId)?.estimatedUsd;
      changes.push({
        jobId: job.id,
        sessionId: session.sessionId,
        modelId: session.modelId,
        requests: session.usage!.requests,
        ...(estimatedUsd !== undefined ? { estimatedUsd } : {}),
      });
    }
  }
  return changes;
}
