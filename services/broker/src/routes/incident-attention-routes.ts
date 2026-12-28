import type { BrokerRouteContext } from "./route-context.js";
import { IncidentAttentionSummary } from "../incident-attention-summary.js";

export function registerIncidentAttentionRoutes({ app, store, attentionSummary, requirePortalPermission, portalOrganization }: BrokerRouteContext): void {
  const summary = attentionSummary ?? new IncidentAttentionSummary(store);
  if (!attentionSummary) app.addHook("onClose", async () => summary.close());

  app.get("/api/incidents/attention", { preHandler: requirePortalPermission("incidents:view") }, async (request) => {
    return summary.read(portalOrganization(request));
  });
}
