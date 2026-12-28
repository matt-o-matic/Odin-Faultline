import type { BrokerRouteContext } from "../routes/route-context.js";
import type { BrokerStore } from "../store.js";
import { registerAzureDevOpsRoutes } from "../routes/azure-devops-routes.js";
import { AzureDevOpsIngestionWorker } from "./worker.js";

export function registerAzureDevOpsWorker(
  context: BrokerRouteContext,
  store: BrokerStore,
  workerId: string,
): AzureDevOpsIngestionWorker {
  const worker = new AzureDevOpsIngestionWorker(store, { workerId });
  registerAzureDevOpsRoutes(context);
  return worker;
}
