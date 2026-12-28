import type { AgentId } from "./fabric-core.js";
import type { ProviderAuthenticationObservation } from "./provider-contracts.js";
import type { GitHubRepositorySummary, RepositoryConfiguration, RepositoryDesiredState, RepositoryCheckoutState, RuntimeProcessBinding } from "./fabric.js";

export interface RepositoryCatalogResponse {
  github: {
    authenticated: boolean;
    account?: string;
    detail: string;
  };
  repositories: GitHubRepositorySummary[];
  configuration: RepositoryConfiguration;
  processes: RuntimeProcessBinding[];
  desiredState: Pick<RepositoryDesiredState, "revisionId" | "authoredAt" | "authoredBy">;
  station: {
    id: AgentId;
    sourceFolders: string[];
    checkouts: RepositoryCheckoutState[];
    appliedRevisionId?: string;
    providerAuthentication: ProviderAuthenticationObservation[];
  };
  stations?: Array<{
    id: AgentId;
    label: string;
    connected: boolean;
    appliedRevisionId?: string;
    sourceFolders: string[];
    checkouts: RepositoryCheckoutState[];
    providerAuthentication: ProviderAuthenticationObservation[];
    repositoryReadiness?: Array<{ repositorySlug: string; stationId: string; label: string; eligible: boolean; reason: string; activeInvestigations?: number; maximumConcurrent?: number }>;
  }>;
}
