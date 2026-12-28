import { withApiActivity, type ApiRequestInit } from "./api-activity.js";

export type RefreshIntent = "automatic" | "manual";

const maximumAutomaticRetryDelayMilliseconds = 30_000;

export class RefreshGate {
  private active?: Promise<boolean>;
  private automaticRetryAt = 0;
  private consecutiveFailures = 0;

  constructor(private readonly now = () => Date.now()) {}

  get running(): boolean {
    return Boolean(this.active);
  }

  run(intent: RefreshIntent, operation: (options: ApiRequestInit) => Promise<void>): Promise<boolean> {
    if (this.active) return this.active;
    if (intent === "automatic" && this.now() < this.automaticRetryAt) {
      return Promise.resolve(false);
    }

    let active: Promise<boolean>;
    active = withApiActivity((signal) => operation({ signal }), {
      workingMode: intent === "automatic" ? "passive" : "default",
    })
      .then(() => {
        this.consecutiveFailures = 0;
        this.automaticRetryAt = 0;
        return true;
      }, (error: unknown) => {
        this.consecutiveFailures += 1;
        this.automaticRetryAt = this.now() + automaticRetryDelay(
          error,
          this.consecutiveFailures,
        );
        throw error;
      })
      .finally(() => {
        if (this.active === active) this.active = undefined;
      });
    this.active = active;
    return active;
  }
}

function automaticRetryDelay(error: unknown, consecutiveFailures: number): number {
  const retryAfter = error && typeof error === "object"
    ? (error as { retryAfterMilliseconds?: unknown }).retryAfterMilliseconds
    : undefined;
  if (typeof retryAfter === "number"
    && Number.isFinite(retryAfter)
    && retryAfter >= 0) {
    return retryAfter;
  }
  return Math.min(
    maximumAutomaticRetryDelayMilliseconds,
    1_000 * 2 ** Math.max(0, consecutiveFailures - 1),
  );
}
