import type { StationEngineRouter } from "./engine-router.js";
import type { EngineLimitPublisher } from "./engine-limit-publisher.js";
import type { T3EngineAdapter } from "./t3-engine.js";

export function createEngineAccountRefresh(
  router: StationEngineRouter,
  engine: T3EngineAdapter,
  publisher: EngineLimitPublisher,
) {
  return async (adapterId?: string, accountId?: string) => {
    const reports = await router.refreshAccounts(adapterId);
    if (accountId && !reports.some((report) =>
      report.accounts.some((account) => account.id === accountId))) {
      throw new Error("The requested engine account is not linked on this station.");
    }
    await router.refreshCatalogs();
    await Promise.all(reports.map((report) => publisher.publish(report)));
    return reports.find((report) => report.adapterId === engine.id)
      ?? engine.accountReport();
  };
}
