export type WorkingMode = "default" | "passive" | "blocking";
export type ApiRequestInit = RequestInit & { workingMode?: WorkingMode };

const pending = new Map<AbortController, WorkingMode>();
const signalModes = new WeakMap<AbortSignal, WorkingMode>();
const listeners = new Set<() => void>();
let defaultSince: number | undefined;
let activeSince: number | undefined;
let timer: ReturnType<typeof setTimeout> | undefined;
let snapshot = { count: 0, blocking: false, visible: false };

function publish() {
  if (timer !== undefined) clearTimeout(timer);
  timer = undefined;
  const modes = [...pending.values()];
  const now = Date.now();
  if (!pending.size) activeSince = undefined;
  else activeSince ??= now;
  if (!modes.includes("default")) defaultSince = undefined;
  else defaultSince ??= now;
  const remaining = defaultSince === undefined ? undefined : 5_000 - (now - defaultSince);
  const passiveDelay = activeSince === undefined ? undefined : 1_000 - (now - activeSince);
  snapshot = {
    count: pending.size,
    blocking: modes.includes("blocking") || (remaining !== undefined && remaining <= 0),
    visible: pending.size > 0 && (snapshot.visible || modes.some((mode) => mode !== "passive") || (passiveDelay !== undefined && passiveDelay <= 0)),
  };
  if (remaining !== undefined && remaining > 0) timer = setTimeout(publish, remaining);
  else if (!snapshot.visible && passiveDelay !== undefined && passiveDelay > 0) timer = setTimeout(publish, passiveDelay);
  for (const listener of listeners) listener();
}

export const apiActivity = {
  getSnapshot: () => snapshot,
  subscribe(listener: () => void) {
    listeners.add(listener);
    return () => { listeners.delete(listener); };
  },
  cancel() {
    for (const [controller, mode] of [...pending]) {
      if (mode === "passive") continue;
      controller.abort(new DOMException("Operation cancelled.", "AbortError"));
    }
  },
};

export async function withApiActivity<T>(
  operation: (signal: AbortSignal) => Promise<T>,
  options: Pick<ApiRequestInit, "signal" | "workingMode"> = {},
): Promise<T> {
  options.signal?.throwIfAborted();
  const controller = new AbortController();
  const signal = options.signal ? AbortSignal.any([options.signal, controller.signal]) : controller.signal;
  const mode = options.workingMode ?? (options.signal && signalModes.get(options.signal)) ?? "default";
  signalModes.set(signal, mode);
  pending.set(controller, mode);
  publish();
  try {
    const result = await operation(signal);
    signal.throwIfAborted();
    return result;
  } catch (error) {
    signal.throwIfAborted();
    throw error;
  } finally {
    pending.delete(controller);
    signalModes.delete(signal);
    publish();
  }
}

export function waitForApiPoll(signal: AbortSignal, milliseconds = 1_000): Promise<void> {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const abort = () => { clearTimeout(timeout); reject(signal.reason); };
    const timeout = setTimeout(() => {
      signal.removeEventListener("abort", abort);
      resolve();
    }, milliseconds);
    signal.addEventListener("abort", abort, { once: true });
  });
}
