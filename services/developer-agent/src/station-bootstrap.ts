import { hostname } from "node:os";
import {
  AgentIdSchema,
  CONTRACT_VERSION,
  DEFAULT_ORGANIZATION_ID,
  RepositoryDesiredStateSchema,
  type AgentId,
  type RepositoryDesiredState,
} from "@faultline/contracts";

export function stationIdentity(): AgentId {
  const configured = process.env.FAULTLINE_STATION_ID?.trim();
  const candidate = configured
    || `dev_${hostname().replace(/[^\w.-]/g, "-")}`;
  return AgentIdSchema.parse(candidate);
}

export function emptyDesiredState(): RepositoryDesiredState {
  return RepositoryDesiredStateSchema.parse({
    contractVersion: CONTRACT_VERSION,
    organizationId: DEFAULT_ORGANIZATION_ID,
    revisionId: "rev_unconfigured",
    authoredAt: new Date(0).toISOString(),
    authoredBy: "system:unconfigured",
    configuration: { repositories: [] },
  });
}
