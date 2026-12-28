import type { EngineRunRequest } from "@faultline/contracts";

const ACTIVITY_DELIVERY_TIMEOUT_MS = 5_000;

export async function deliverT3Activity(
  request: Pick<EngineRunRequest, "onActivity" | "signal">,
  activity: Parameters<NonNullable<EngineRunRequest["onActivity"]>>[0],
): Promise<void> {
  if (!request.onActivity) return;
  const timeout = AbortSignal.timeout(ACTIVITY_DELIVERY_TIMEOUT_MS);
  const signal = request.signal
    ? AbortSignal.any([request.signal, timeout])
    : timeout;
  await Promise.resolve(request.onActivity(activity, signal))
    .catch(() => undefined);
}
