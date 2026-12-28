import { randomUUID } from "node:crypto";
import type { InvestigationJob } from "@faultline/contracts";
import type { BrokerStore } from "./store.js";
import { t3SyncWakeCommand } from "./routes/run-conversation-routes.js";

/** Minimum spacing between one-time sync requests for the same run. */
export const ONE_TIME_T3_SYNC_INTERVAL_MS = 60_000;

export interface OneTimeT3SyncResult {
  status: "requested" | "already-syncing" | "throttled" | "unavailable";
  retryAfterSeconds?: number;
  expiresAt?: string;
}

/**
 * Per-run spacing for one-time transcript syncs requested by readers that do
 * not hold the console's presence stream. Each broker process keeps its own
 * window; the demand record itself still prevents duplicate station wakes.
 */
export class OneTimeT3SyncLimiter {
  private readonly lastRequestedAt = new Map<string, number>();

  constructor(private readonly intervalMs = ONE_TIME_T3_SYNC_INTERVAL_MS) {}

  reserve(key: string, now = Date.now()): number | undefined {
    for (const [candidate, at] of this.lastRequestedAt) {
      if (now - at >= this.intervalMs) this.lastRequestedAt.delete(candidate);
    }
    const last = this.lastRequestedAt.get(key);
    if (last !== undefined && now - last < this.intervalMs) {
      return Math.max(1, Math.ceil((this.intervalMs - (now - last)) / 1_000));
    }
    this.lastRequestedAt.set(key, now);
    return undefined;
  }
}

/**
 * Registers one short-lived viewer on the existing T3 sync demand. The
 * station wakes as it would for the console, and the viewer simply expires
 * with the demand TTL instead of holding a presence stream open.
 */
export async function requestOneTimeT3Sync(input: {
  store: Pick<BrokerStore, "getJob" | "requestT3Sync">;
  limiter: OneTimeT3SyncLimiter;
  organizationId: string;
  runId: string;
  actor: string;
  onJobChanged?: (job: InvestigationJob) => void;
}): Promise<OneTimeT3SyncResult> {
  const { store, organizationId, runId, actor } = input;
  const job = await store.getJob(runId, organizationId);
  const stationId = job?.engineWorkspace?.stationId;
  if (!job || job.engineId !== "t3" || !stationId) return { status: "unavailable" };
  const retryAfterSeconds = input.limiter.reserve(`${organizationId}:${runId}`);
  if (retryAfterSeconds !== undefined) return { status: "throttled", retryAfterSeconds };
  const viewerId = `view_once_${randomUUID().replaceAll("-", "")}`;
  const result = await store.requestT3Sync(
    organizationId,
    runId,
    viewerId,
    actor,
    t3SyncWakeCommand({ organizationId, runId, stationId, requestedBy: actor, viewerId }),
  );
  if (!result) return { status: "unavailable" };
  if (result.jobChanged) input.onJobChanged?.(result.job);
  return {
    status: result.jobChanged ? "requested" : "already-syncing",
    expiresAt: result.demand.expiresAt,
  };
}
