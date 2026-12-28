/**
 * The broker's periodic maintenance sweeps: retention enforcement,
 * artifact deletion, Device release reconciliation, and agent-session
 * reaping. Registration is separated
 * from the boot sequence so the intervals, their environment
 * overrides, and their shutdown teardown live in one place.
 */
import { safeErrorMessage } from "@faultline/contracts";
import type { BrokerStore } from "./store.js";

type WarnLogger = {
  warn(payload: Record<string, unknown>, message: string): void;
};

export interface MaintenanceCallbacks {
  enforceRetention(): Promise<void>;
  enforceArtifactDeletion(): Promise<void>;
  reconcilePublishedDeviceReleases(): Promise<void>;
  dispatchDeveloperWork(): void;
  processJevAssessment(): Promise<boolean>;
  backfillRecentMergedJevAssessments(): Promise<number>;
}

export function registerMaintenanceTimers(
  store: BrokerStore,
  log: WarnLogger,
  callbacks: MaintenanceCallbacks,
): { stop(): void } {
  const timers: NodeJS.Timeout[] = [];
  const register = (timer: NodeJS.Timeout) => {
    timer.unref();
    timers.push(timer);
  };
  register(setInterval(
    () => void callbacks.enforceRetention(),
    Number(process.env.FAULTLINE_RETENTION_SWEEP_MS ?? 6 * 60 * 60_000),
  ));
  register(setInterval(
    () => void callbacks.enforceArtifactDeletion(),
    Number(process.env.FAULTLINE_ARTIFACT_DELETE_SWEEP_MS ?? 5 * 60_000),
  ));
  register(setInterval(
    () => void callbacks.reconcilePublishedDeviceReleases(),
    Math.max(
      60_000,
      Number(process.env.FAULTLINE_DEVICE_RELEASE_SWEEP_MS ?? 5 * 60_000)
        || 5 * 60_000,
    ),
  ));
  register(setInterval(
    () => callbacks.dispatchDeveloperWork(),
    Math.max(
      15_000,
      Number(process.env.FAULTLINE_DEVELOPER_DISPATCH_SWEEP_MS ?? 60_000)
        || 60_000,
    ),
  ));
  let jevBusy = false;
  const processJev = async () => {
    if (jevBusy) return;
    jevBusy = true;
    try {
      for (let processed = 0; processed < 50; processed += 1) {
        if (!await callbacks.processJevAssessment()) break;
      }
    } catch (error) {
      log.warn({ error: safeErrorMessage(error, "Jev assessment failed") }, "Jev assessment failed");
    } finally {
      jevBusy = false;
    }
  };
  register(setInterval(() => void processJev(), 5_000));
  register(setInterval(
    () => void store.expireStaleAgentSessions().catch((error) => {
      log.warn({
        error: safeErrorMessage(error, "Agent session reaping failed"),
      }, "Agent session reaping failed");
    }),
    15_000,
  ));
  void callbacks.enforceRetention()
    .then(() => callbacks.enforceArtifactDeletion());
  void callbacks.reconcilePublishedDeviceReleases();
  void callbacks.backfillRecentMergedJevAssessments()
    .then(() => processJev())
    .catch((error) => {
      log.warn({ error: safeErrorMessage(error, "Jev retrospective assessment failed") }, "Jev retrospective assessment failed");
    });
  void store.sweepConvergedLegacyHolds().catch((error) => {
    log.warn({
      error: safeErrorMessage(error, "Legacy duplicate retirement sweep failed"),
    }, "Legacy duplicate retirement sweep failed");
  });
  return {
    stop() {
      for (const timer of timers) clearInterval(timer);
    },
  };
}
