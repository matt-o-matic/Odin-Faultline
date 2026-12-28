import type { AgentObservedState } from "@faultline/contracts";

export function normalizeCompletedDeviceUpdate(
  observed: AgentObservedState,
): AgentObservedState {
  const update = observed.deviceUpdate;
  const completed = update?.state === "failed"
    && update.currentVersion === update.desiredVersion
    && Object.keys(update.componentHealth).length > 0
    && Object.values(update.componentHealth).every(
      (health) => health === "healthy",
    );
  if (!completed) return observed;
  return {
    ...observed,
    deviceUpdate: {
      ...update,
      stagedVersion: undefined,
      state: "healthy",
      failureDetail: undefined,
      rollbackDetail: undefined,
    },
  };
}
