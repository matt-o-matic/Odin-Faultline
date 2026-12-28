import type {
  EngineActivityEvent,
  JobUpdate,
} from "@faultline/contracts";

export function createEngineActivityPublisher(
  existing: readonly EngineActivityEvent[],
  update: (
    value: JobUpdate,
    signal?: AbortSignal,
  ) => Promise<unknown>,
): (event: EngineActivityEvent, signal?: AbortSignal) => Promise<void> {
  const activity = [...existing].slice(-100);
  return async (event, signal) => {
    const existingIndex = activity.findIndex((candidate) =>
      candidate.id === event.id);
    if (existingIndex >= 0) activity[existingIndex] = event;
    else activity.push(event);
    compactActivity(activity);
    await update({
      state: "running-engine",
      engineSessionId: event.threadId,
      engineActivity: [...activity],
    }, signal);
  };
}

function compactActivity(activity: EngineActivityEvent[]): void {
  while (activity.length > 100) {
    const expendable = activity.findIndex((event) =>
      ["status", "plan", "command", "file", "tool"].includes(event.kind));
    activity.splice(expendable >= 0 ? expendable : 0, 1);
  }
}
