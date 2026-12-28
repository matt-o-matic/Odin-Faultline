export class ExecutionLimitExceeded extends Error {}

export class InvestigationExecutionBudget {
  private remainingMilliseconds: number;
  private startedAt?: number;
  private timeout?: ReturnType<typeof setTimeout>;

  constructor(
    private readonly controller: AbortController,
    private readonly limitMinutes: number,
    alreadyChargedMilliseconds = 0,
  ) {
    this.remainingMilliseconds = Math.max(
      0,
      limitMinutes * 60_000 - alreadyChargedMilliseconds,
    );
  }

  start(): void {
    if (this.timeout || this.controller.signal.aborted) return;
    if (this.remainingMilliseconds <= 0) {
      this.abort();
      return;
    }
    this.startedAt = Date.now();
    this.timeout = setTimeout(() => this.abort(), this.remainingMilliseconds);
    this.timeout.unref();
  }

  async withoutCharging<T>(operation: () => Promise<T>): Promise<T> {
    const wasRunning = Boolean(this.timeout);
    if (wasRunning) this.pause();
    this.controller.signal.throwIfAborted();
    try {
      return await operation();
    } finally {
      if (wasRunning && !this.controller.signal.aborted) this.start();
    }
  }

  dispose(): void {
    if (this.timeout) clearTimeout(this.timeout);
    this.timeout = undefined;
    this.startedAt = undefined;
  }

  private pause(): void {
    if (!this.timeout || this.startedAt === undefined) return;
    clearTimeout(this.timeout);
    this.timeout = undefined;
    this.remainingMilliseconds = Math.max(
      0,
      this.remainingMilliseconds - (Date.now() - this.startedAt),
    );
    this.startedAt = undefined;
    if (this.remainingMilliseconds <= 0) this.abort();
  }

  private abort(): void {
    this.dispose();
    this.remainingMilliseconds = 0;
    this.controller.abort(new ExecutionLimitExceeded(
      `Investigation exceeded the station limit of ${this.limitMinutes} minute(s).`,
    ));
  }
}
