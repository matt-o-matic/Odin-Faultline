import type {
  AgentInventory,
  EmailAccountConfig,
  EmailFilterAssessment,
  EmailIncidentCreationResult,
  EmailIntakeRecord,
  EmailReprocessJob,
  EmailReprocessRequest,
  PortalPermission,
  RepositoryDesiredState,
} from "@faultline/contracts";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { AgentTokenService } from "../agent-token-service.js";
import type { ArtifactStorage } from "../artifact-storage.js";
import type { PortalAuthenticator } from "../auth.js";
import type { BrokerStore } from "../store.js";
import type { BrokerAdmissionController } from "../admission-control.js";
import type { DeviceReleaseRepository } from "../device-release-repository.js";
import type { IncidentAttentionSummary } from "../incident-attention-summary.js";

type PortalPreHandler = (request: FastifyRequest, reply: FastifyReply) => Promise<unknown>;
type AgentSocket = {
  readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
};

export interface BrokerRouteContext {
  app: FastifyInstance;
  store: BrokerStore;
  attentionSummary?: IncidentAttentionSummary;
  portalAuth: PortalAuthenticator;
  agentTokens: AgentTokenService;
  artifactStorage: ArtifactStorage;
  deviceReleases?: DeviceReleaseRepository;
  websocketAgents: WeakMap<FastifyRequest, AgentInventory>;
  activeAgentSockets: Map<string, Map<string, AgentSocket>>;
  admission: BrokerAdmissionController;
  brokerInstanceId: string;
  tenantLimits: {
    pendingCommands: number;
    openInvestigations: number;
    artifacts: number;
    pendingTriage: number;
  };
  commandLeaseSeconds: number;
  compatibilityMode: boolean;
  compatibilityMonitorAgentId: string;
  broadcast(event: string, payload: unknown, explicitOrganizationId?: string, mode?: "route" | "database" | "push"): void;
  authenticatedAgent(request: FastifyRequest): Promise<AgentInventory | undefined>;
  authenticateWebSocketAgent(request: FastifyRequest, reply: FastifyReply): Promise<void>;
  authenticatedDeveloper(request: FastifyRequest, reply: FastifyReply): Promise<AgentInventory | undefined>;
  requirePortalPermission(
    ...allowed: PortalPermission[]
  ): PortalPreHandler;
  requirePortalMutation(
    ...allowed: PortalPermission[]
  ): PortalPreHandler;
  requireCompatibilityInternal(request: FastifyRequest, reply: FastifyReply): Promise<unknown>;
  portalAuthor(request: FastifyRequest): string;
  portalOrganization(request: FastifyRequest): string;
  requestCorrelation(request: FastifyRequest): string;
  safeError(error: unknown, fallback: string): string;
  monitorTargets(organizationId: string): Promise<unknown[]>;
  revisionSummary(desiredState: RepositoryDesiredState): Record<string, unknown>;
  synchronizeDesiredState(
    desiredState: RepositoryDesiredState,
    previousRevisionId?: string,
  ): Promise<void>;
  dispatchDeveloperWork?(organizationId: string): void;
  aggregateHealth(organizationId: string): Promise<unknown>;
  internalFetch(url: string, init?: RequestInit, timeoutMs?: number): Promise<Response>;
  repositoryCatalogForPortal(request: FastifyRequest): Promise<unknown>;
  testEmailConnection?(organizationId: string, credentialId: string): Promise<{ ok: boolean; detail: string }>;
  beginEmailOAuth?(organizationId: string, credentialId: string, redirectUri: string, accountDraft?: EmailAccountConfig, expectedRevisionId?: string): Promise<{ state: string; authorizationUrl: string; scopes: readonly string[] } | undefined>;
  completeEmailOAuth?(organizationId: string, state: string, code: string): Promise<{ ok: true; accountId?: string; credentialId: string; identity: string } | undefined>;
  reprocessEmailIntake?(input: {
    organizationId: string;
    intakeId: string;
    actor: string;
    reason: string;
    targetOverrides?: Record<string, string>;
  }): Promise<EmailIncidentCreationResult | undefined>;
  evaluateEmailIntakeFilters?(input: {
    organizationId: string;
    intakeId: string;
    actor: string;
  }): Promise<{ intake: EmailIntakeRecord; assessment: EmailFilterAssessment } | undefined>;
  reclassifyEmailIntake?(input: {
    organizationId: string;
    intakeId: string;
    actor: string;
  }): Promise<EmailIntakeRecord | undefined>;
  startEmailReprocess?(input: {
    organizationId: string;
    actor: string;
    request: EmailReprocessRequest;
  }): Promise<EmailReprocessJob>;
}
