import type { T3ThreadStreamItem } from "./t3-client.js";
import type { FixtureStep, FixtureT3Transport } from "./t3-engine-test-harness.js";

/**
 * A fixture subscription: the replay it was opened with, then live steps
 * taken from the fixture's shared queue only as they are read, so a
 * subscription the adapter closes early leaves the rest for the next one.
 */
export class FixtureT3Stream implements AsyncIterableIterator<T3ThreadStreamItem> {
  private closed = false;
  private readonly pending: T3ThreadStreamItem[] = [];
  private waiter?: (result: IteratorResult<T3ThreadStreamItem>) => void;

  constructor(
    replay: T3ThreadStreamItem[],
    private readonly live: FixtureStep[],
    private readonly fixture: FixtureT3Transport,
    private readonly onReturn: () => void,
  ) {
    this.pending.push(...replay);
  }

  next(): Promise<IteratorResult<T3ThreadStreamItem>> {
    const result = this.take();
    if (result) return Promise.resolve(result);
    // A quiet live stream stays open until new steps arrive or it is closed.
    return new Promise((resolve) => { this.waiter = resolve; });
  }

  /** Delivers an event T3 committed while this subscription was live. */
  push(item: T3ThreadStreamItem): void {
    if (this.closed) return;
    this.pending.push(item);
    this.wake();
  }

  /** Delivers steps queued after the adapter started waiting. */
  wake(): void {
    const waiter = this.waiter;
    if (!waiter) return;
    const result = this.take();
    if (!result) return;
    this.waiter = undefined;
    waiter(result);
  }

  private take(): IteratorResult<T3ThreadStreamItem> | undefined {
    if (this.closed) return { value: undefined, done: true };
    while (!this.pending.length && this.live.length) {
      const step = this.live.shift()!;
      if ("close" in step && step.close === true) {
        this.closed = true;
        return { value: undefined, done: true };
      }
      const produced = typeof step === "function" ? step(this.fixture) : step as T3ThreadStreamItem;
      if (produced) this.pending.push(...(Array.isArray(produced) ? produced : [produced]));
    }
    const value = this.pending.shift();
    return value ? { value, done: false } : undefined;
  }

  return(): Promise<IteratorResult<T3ThreadStreamItem>> {
    this.onReturn();
    this.closed = true;
    const waiter = this.waiter;
    this.waiter = undefined;
    waiter?.({ value: undefined, done: true });
    return Promise.resolve({ value: undefined, done: true });
  }

  [Symbol.asyncIterator](): AsyncIterableIterator<T3ThreadStreamItem> {
    return this;
  }
}
