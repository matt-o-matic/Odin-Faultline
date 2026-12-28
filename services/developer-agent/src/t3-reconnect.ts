import { T3TransportError } from "./t3-client.js";

export interface T3ReconnectOptions {
  recoveryTimeoutMs?: number;
  initialDelayMs?: number;
  maxDelayMs?: number;
}

export class T3ReconnectRecovery {
  private readonly recoveryTimeoutMs: number;
  private readonly initialDelayMs: number;
  private readonly maxDelayMs: number;
  private attempt = 0;
  private failureStartedAt?: number;

  constructor(options: T3ReconnectOptions = {}) {
    this.recoveryTimeoutMs = options.recoveryTimeoutMs ?? 60 * 60_000;
    this.initialDelayMs = options.initialDelayMs ?? 1_000;
    this.maxDelayMs = options.maxDelayMs ?? 60_000;
  }

  progress(): void {
    this.attempt = 0;
    this.failureStartedAt = undefined;
  }

  async wait(error: unknown, signal?: AbortSignal): Promise<void> {
    const now = Date.now();
    this.failureStartedAt ??= now;
    const elapsed = now - this.failureStartedAt;
    if (elapsed >= this.recoveryTimeoutMs) {
      throw new T3TransportError(
        "T3 remained unreachable for the one-hour reconnect recovery window.",
        { cause: error },
      );
    }
    const delayMs = Math.min(
      this.initialDelayMs * (2 ** Math.min(this.attempt, 16)),
      this.maxDelayMs,
      this.recoveryTimeoutMs - elapsed,
    );
    this.attempt += 1;
    await abortableDelay(delayMs, signal);
  }
}

async function abortableDelay(
  milliseconds: number,
  signal?: AbortSignal,
): Promise<void> {
  signal?.throwIfAborted();
  if (milliseconds <= 0) return;
  await new Promise<void>((resolve) => {
    const timer = setTimeout(done, milliseconds);
    const abort = () => done();
    function done() {
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
      resolve();
    }
    signal?.addEventListener("abort", abort, { once: true });
  });
  signal?.throwIfAborted();
}
