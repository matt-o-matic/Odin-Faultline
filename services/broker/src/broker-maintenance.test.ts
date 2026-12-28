import { expect, it, vi } from "vitest";
import type { BrokerStore } from "./store.js";
import { registerMaintenanceTimers } from "./broker-maintenance.js";

it("drains queued Jev assessments without waiting between requests", async () => {
  const processJevAssessment = vi.fn(async () => processJevAssessment.mock.calls.length <= 20);
  const timer = registerMaintenanceTimers({
    expireStaleAgentSessions: async () => {},
    sweepConvergedLegacyHolds: async () => {},
  } as unknown as BrokerStore, { warn: vi.fn() }, {
    enforceRetention: async () => {},
    enforceArtifactDeletion: async () => {},
    reconcilePublishedDeviceReleases: async () => {},
    dispatchDeveloperWork: () => {},
    processJevAssessment,
    backfillRecentMergedJevAssessments: async () => 20,
  });
  try {
    await vi.waitFor(() => expect(processJevAssessment).toHaveBeenCalledTimes(21), {
      timeout: 1_000,
    });
  } finally {
    timer.stop();
  }
});
