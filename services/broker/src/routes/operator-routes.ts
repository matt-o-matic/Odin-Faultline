import type { BrokerRouteContext } from "./route-context.js";
import { registerIncidentAttachmentRoutes } from "./incident-attachment-routes.js";
import { registerIncidentIntakeRoutes } from "./incident-intake-routes.js";
import { registerOperatorInsightRoutes } from "./operator-insight-routes.js";

/** Operator incident intake, attachment, and run-insight routes. */
export function registerOperatorRoutes(context: BrokerRouteContext): void {
  registerIncidentIntakeRoutes(context);
  registerIncidentAttachmentRoutes(context);
  registerOperatorInsightRoutes(context);
}
