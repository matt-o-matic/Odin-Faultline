import type { InvestigationJob, JobUpdate } from "@faultline/contracts";

/** Minimum spacing between two job update requests for one run. */
export const JOB_UPDATE_INTERVAL_MS = 5_000;

type SendJobUpdate = (update: JobUpdate) => Promise<InvestigationJob | undefined>;

interface PendingBatch {
  update: JobUpdate;
  waiters: Array<{
    resolve(job: InvestigationJob | undefined): void;
    reject(error: unknown): void;
  }>;
}

/**
 * Paces one run's job updates to at most one request per interval.
 * Updates that arrive between requests merge into one. A state change
 * starts a new request instead of merging, so the broker still validates
 * every transition in order. Each submitter's promise settles with the
 * result of the request that carried its update.
 */
export class JobUpdateBatcher {
  private readonly pending: PendingBatch[] = [];
  private readonly drained: Array<() => void> = [];
  private lastSentAt = Number.NEGATIVE_INFINITY;
  private timer?: ReturnType<typeof setTimeout>;
  private sending = false;

  constructor(
    private readonly send: SendJobUpdate,
    private readonly intervalMs = JOB_UPDATE_INTERVAL_MS,
  ) {}

  submit(update: JobUpdate): Promise<InvestigationJob | undefined> {
    const last = this.pending.at(-1);
    const batch = last && last.update.state === update.state
      ? last
      : undefined;
    const target = batch ?? { update, waiters: [] };
    if (batch) batch.update = mergeJobUpdates(batch.update, update);
    else this.pending.push(target);
    const result = new Promise<InvestigationJob | undefined>((resolve, reject) => {
      target.waiters.push({ resolve, reject });
    });
    this.schedule();
    return result;
  }

  /** Resolves once every submitted update has been sent or has failed. */
  drain(): Promise<void> {
    if (this.idle()) return Promise.resolve();
    return new Promise((resolve) => this.drained.push(resolve));
  }

  private idle(): boolean {
    return !this.sending && this.pending.length === 0;
  }

  private schedule(): void {
    if (this.sending || this.timer || this.pending.length === 0) return;
    const delay = Math.max(0, this.lastSentAt + this.intervalMs - Date.now());
    // Even a zero delay waits a tick, so updates submitted together
    // share one request.
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.sendNext();
    }, delay);
  }

  private async sendNext(): Promise<void> {
    const batch = this.pending.shift();
    if (!batch) return;
    this.sending = true;
    this.lastSentAt = Date.now();
    try {
      const job = await this.send(batch.update);
      for (const waiter of batch.waiters) waiter.resolve(job);
    } catch (error) {
      for (const waiter of batch.waiters) waiter.reject(error);
    } finally {
      this.sending = false;
      this.schedule();
      if (this.idle()) {
        for (const resolve of this.drained.splice(0)) resolve();
      }
    }
  }
}

/**
 * Merges two same-state updates as the broker would apply them in order:
 * a later value replaces an earlier one, except for the collections the
 * broker merges by identity instead of replacing.
 */
export function mergeJobUpdates(earlier: JobUpdate, later: JobUpdate): JobUpdate {
  const merged: Record<string, unknown> = { ...earlier };
  for (const [key, value] of Object.entries(later)) {
    if (value !== undefined) merged[key] = value;
  }
  if (earlier.providerReferences && later.providerReferences) {
    merged.providerReferences = mergeByKey(
      earlier.providerReferences,
      later.providerReferences,
      (reference) => `${reference.adapterId}:${reference.kind}:${reference.externalId}`,
      100,
    );
  }
  if (earlier.t3Sessions && later.t3Sessions) {
    merged.t3Sessions = mergeByKey(
      earlier.t3Sessions,
      later.t3Sessions,
      (session) => session.sessionId,
      50,
    );
  }
  return merged as JobUpdate;
}

function mergeByKey<T>(
  earlier: readonly T[],
  later: readonly T[],
  key: (value: T) => string,
  maximum: number,
): T[] {
  const laterKeys = new Set(later.map(key));
  return [
    ...earlier.filter((value) => !laterKeys.has(key(value))),
    ...later,
  ].slice(-maximum);
}
