import type {
  PersistedSessionClose,
  PersistedSessionHeartbeat,
  PersistedSessionOpen,
} from "./state-backend-agent-sessions.js";
import type {
  ArtifactPage,
  ArtifactPageRequest,
} from "./state-backend-artifacts.js";
import type { MobileDeviceRegistration } from "@faultline/contracts";
import type { MobileRegistrationInput } from "./state-backend-mobile.js";
import type {
  ExpiredJobLeaseRef,
  ExpiredTriageTaskLeaseRef,
} from "./state-backend-developer-dispatch.js";
import type { IncidentListOptions, JobListOptions } from "./store-list-options.js";
import type { TicketClosureDocument } from "./state-backend-ticket-closure.js";
import type {
  AuditPageQuery,
  BrokerMetricsSnapshot,
} from "@faultline/contracts";

export interface IncidentDocumentPage {
  combinedIncidentSummaries?: Array<{ incidentId: string; count: number }>;
  incidentCostSummaries?: Array<{ incidentId: string; estimatedUsd: number }>;
  attentionJobs?: Record<string, unknown>[];
  items: Record<string, unknown>[];
  linkedDuplicateSummaries: Array<{
    incidentId: string;
    count: number;
    occurrences: number;
  }>;
  total: number;
}

export interface IncidentLinkedDuplicateDocumentPage {
  items: Record<string, unknown>[];
  total: number;
}

export interface IncidentLinkedDuplicatePageRequest {
  relation?: "duplicate" | "combined";
  organizationId: string;
  incidentId: string;
  page: number;
  pageSize: number;
}

export interface JobDocumentPage {
  items: Array<{
    job: Record<string, unknown>;
    incident: Record<string, unknown>;
  }>;
  total: number;
}

export interface CommandLeaseWorksetRef {
  commandIds: string[];
  sessionIds: string[];
  endpointIds: string[];
}

export interface IncidentIngestionWorksetInput {
  organizationId: string;
  fingerprint: string;
  repositorySlug?: string;
  service: string;
  environment: string;
  eventReceiptId?: string;
  odin?: { sourceId: string; receiptId: string };
  email?: {
    receiptId?: string;
    issueId?: string;
  };
  azureDevOps?: {
    intakeId: string;
    linkId: string;
  };
}

export interface DurableOutboxEvent {
  sequence: number;
  organizationId: string;
  topic: string;
  entityId: string;
  payload: unknown;
  createdAt: string;
}

export interface DurableOutboxReplay {
  events: DurableOutboxEvent[];
  resetRequired: boolean;
  latestSequence?: number;
}

export interface InvestigationLeaseRenewalInput {
  organizationId: string;
  agentId: string;
  claims: Array<{
    jobId: string;
    claimAttempt: number;
  }>;
  observedAt: string;
  leaseExpiresAt: string;
}

export interface InvestigationLeaseRenewalResult {
  renewed: Array<{
    jobId: string;
    claimAttempt: number;
  }>;
}

export interface DueEmailAccountRef {
  organizationId: string;
  accountId: string;
}

export interface DueAzureDevOpsSourceRef {
  organizationId: string;
  sourceId: string;
}

export interface PendingEmailReclassificationRef {
  organizationId: string;
  intakeId: string;
}

export interface ApprovedParkedApprovalRef {
  approvalId: string;
  jobId: string;
  incidentId: string;
}

export interface IncidentEmailEvidenceDocument {
  incident: Record<string, unknown>;
  intake: Record<string, unknown>;
  attachments: Record<string, unknown>[];
  /** The delivery receipt behind the intake, carrying the provider and RFC message ids. */
  receipt?: Record<string, unknown>;
}

export interface IncidentWorksetOptions {
  includeLinkedDuplicates?: boolean;
  combinedJobId?: string;
}

export type ArtifactDeletionWorkset = { organizationId: string } & (
  { jobId: string; includeArtifact: boolean }
  | { limit: number; now: string }
);

export interface StateBackend {
  readReports?(input: import("./reports.js").ReportsRequest): Promise<import("./reports.js").ReportsDocument>;
  pruneRunActivity?(organizationId: string, cutoff: string): Promise<number>;
  listRunActivity?(input: import("./run-activity-history.js").RunActivityRequest): Promise<import("./run-activity-history.js").RunActivityPage | undefined>;
  readConsoleDetail?(input: import("./state-backend-console-detail.js").ConsoleDetailRequest): Promise<unknown>;
  initialize(initialDocument: unknown): Promise<void>;
  read(scope?: StateReadScope): Promise<unknown>;
  readTicketClosureDocument?(organizationId: string, jobId: string): Promise<TicketClosureDocument | undefined>;
  listPrBabysittingJobIds?(organizationId: string, agentId: string): Promise<string[]>;
  readSessionCleanupDocument?(organizationId: string, agentId: string, now: string, limit: number): Promise<unknown>;
  write(document: unknown, scope?: StateTransactionScope): Promise<void>;
  transactionArtifactCreation?<T>(
    input: { organizationId: string; operationKey?: string; jobId?: string; incidentId?: string },
    operation: (document: unknown, artifactCount: number) => { document: unknown; result: T },
  ): Promise<T>;
  transactionArtifactDeletion?<T>(
    input: ArtifactDeletionWorkset,
    operation: (document: unknown) => { document: unknown; result: T },
  ): Promise<T>;
  transaction?<T>(
    operation: (document: unknown) => { document: unknown; result: T },
    scope?: StateTransactionScope,
  ): Promise<T>;
  transactionIncidentWorkset?<T>(
    organizationId: string,
    incidentId: string,
    operation: (document: unknown) => { document: unknown; result: T },
    options?: IncidentWorksetOptions,
  ): Promise<T>;
  transactionJobWorkset?<T>(
    organizationId: string,
    jobId: string,
    incidentId: string,
    includeT3SessionRecords: boolean,
    operation: (document: unknown) => { document: unknown; result: T },
    claimantId?: string,
    includeCommands?: boolean,
  ): Promise<T>;
  transactionIncidentIngestion?<T>(
    input: IncidentIngestionWorksetInput,
    operation: (document: unknown) => { document: unknown; result: T },
  ): Promise<T>;
  close?(): Promise<void>;
  claimOutbox?(
    limit?: number,
  ): Promise<Array<DurableOutboxEvent & { claimToken: string }>>;
  acknowledgeOutbox?(
    claimToken: string,
    sequences: number[],
  ): Promise<void>;
  failOutbox?(
    claimToken: string,
    sequence: number,
    detail: string,
  ): Promise<"retry" | "dead-letter">;
  subscribeOutbox?(
    listener: (event: DurableOutboxEvent) => void,
    onTransportGap?: () => void,
  ): Promise<() => Promise<void>>;
  readOutboxEvents?(
    organizationId: string,
    afterSequence: number,
    limit?: number,
  ): Promise<DurableOutboxReplay>;
  expireStaleAgentSessions?(
    cutoff: string,
    observedAt: string,
  ): Promise<number>;
  closeBrokerAgentSessions?(
    brokerInstanceId: string,
    observedAt: string,
  ): Promise<number>;
  openAgentSession?(
    input: PersistedSessionOpen,
  ): Promise<{
    session: Record<string, unknown>;
    replacedSessionIds: string[];
  }>;
  closeAgentSession?(
    input: PersistedSessionClose,
  ): Promise<Record<string, unknown> | undefined>;
  heartbeatAgentSession(
    input: PersistedSessionHeartbeat,
  ): Promise<{
    session: Record<string, unknown>;
    renewedCommandIds: string[];
  } | undefined>;
  listOrganizationIds(): Promise<string[]>;
  nextDueJevAssessmentRef?(now: string, staleBefore: string): Promise<{
    organizationId: string;
    incidentId: string;
    assessmentId: string;
  } | undefined>;
  listRecentMergedJevCandidates?(limit: number): Promise<Array<{
    organizationId: string;
    incidentId: string;
    job: Record<string, unknown>;
  }>>;
  listDeveloperDispatchOrganizationIds?(): Promise<string[]>;
  listArtifactDeletionOrganizationIds(now: string): Promise<string[]>;
  metricsSnapshot?(
    organizationId?: string,
    now?: Date,
  ): Promise<BrokerMetricsSnapshot>;
  listIncidentDocumentPage?(
    input: IncidentListOptions & { organizationId: string },
  ): Promise<IncidentDocumentPage>;
  listIncidentLinkedDuplicateDocumentPage?(
    input: IncidentLinkedDuplicatePageRequest,
  ): Promise<IncidentLinkedDuplicateDocumentPage | undefined>;
  listJobDocumentPage?(
    input: JobListOptions & { organizationId: string },
  ): Promise<JobDocumentPage>;
  listAuditDocumentsPage?(
    organizationId: string,
    query: AuditPageQuery,
  ): Promise<{ items: Record<string, unknown>[]; total: number }>;
  listEmailIntakeDocuments?(
    organizationId: string,
    limit: number,
    reviewOnly: boolean,
  ): Promise<Record<string, unknown>[]>;
  findCommandLeaseWorkset?(input: {
    organizationId: string;
    agentId: string;
    deviceId?: string;
    agentType: string;
    capabilities: string[];
    enabledCapabilities: string[];
    logicalGroups: string[];
    now: string;
  }): Promise<CommandLeaseWorksetRef>;
  touchObservedState?(
    organizationId: string,
    agentId: string,
    observedAt: string,
  ): Promise<boolean>;
  findAgentById?(
    agentId: string,
  ): Promise<Record<string, unknown> | undefined>;
  authenticateAgentAccessToken?(
    tokenHash: string,
    now: string,
    expected?: { organizationId: string; agentId: string },
  ): Promise<Record<string, unknown> | undefined>;
  findPortalSessionByTokenHash?(
    tokenHash: string,
  ): Promise<Record<string, unknown> | undefined>;
  authenticatePortalSession?(
    tokenHash: string,
    now: string,
  ): Promise<{
    session: Record<string, unknown>;
    membership: Record<string, unknown>;
  } | undefined>;
  findRefreshablePortalSession?(
    tokenHash: string,
    now: string,
  ): Promise<{
    session: Record<string, unknown>;
    membership: Record<string, unknown>;
  } | undefined>;
  renewPortalSession?(input: {
    tokenHash: string;
    now: string;
    replacement: Record<string, unknown>;
  }): Promise<Record<string, unknown> | undefined>;
  listArtifactsPage?(input: ArtifactPageRequest): Promise<ArtifactPage>;
  findArtifactById?(
    organizationId: string,
    artifactId: string,
  ): Promise<Record<string, unknown> | undefined>;
  findArtifactByOperationKey?(
    organizationId: string,
    operationKey: string,
  ): Promise<Record<string, unknown> | undefined>;
  renewInvestigationLeases?(
    input: InvestigationLeaseRenewalInput,
  ): Promise<InvestigationLeaseRenewalResult>;
  findJobById?(
    organizationId: string,
    jobId: string,
  ): Promise<Record<string, unknown> | undefined>;
  findIncidentById?(
    organizationId: string,
    incidentId: string,
  ): Promise<Record<string, unknown> | undefined>;
  findTriageTaskById?(
    taskId: string,
  ): Promise<Record<string, unknown> | undefined>;
  findApprovalById?(
    organizationId: string,
    approvalId: string,
  ): Promise<Record<string, unknown> | undefined>;
  listApprovedParkedApprovalRefs?(
    organizationId: string,
  ): Promise<ApprovedParkedApprovalRef[]>;
  readDeveloperDispatchDocument?(
    organizationId: string,
  ): Promise<Record<string, unknown>>;
  listExpiredJobLeaseRefs?(
    organizationId: string,
    now: string,
  ): Promise<ExpiredJobLeaseRef[]>;
  listStrandedEngineFollowUpJobRefs?(
    organizationId: string,
  ): Promise<ExpiredJobLeaseRef[]>;
  listExpiredTriageTaskLeaseRefs?(
    organizationId: string,
    now: string,
  ): Promise<ExpiredTriageTaskLeaseRef[]>;
  registerMobileDevice?(
    input: MobileRegistrationInput,
  ): Promise<MobileDeviceRegistration>;
  emailReader?: EmailStateReader;
  azureDevOpsReader?: AzureDevOpsStateReader;
}

export interface AzureDevOpsStateReader {
  listDueSourceRefs?(observedAt: string): Promise<DueAzureDevOpsSourceRef[]>;
  listLinksForSource?(organizationId: string, sourceId: string): Promise<Array<{
    link: unknown;
    incident: unknown;
    intake?: unknown;
  }>>;
}

export interface EmailStateReader {
  listDueAccountRefs?(observedAt: string): Promise<DueEmailAccountRef[]>;
  listPendingReclassificationRefs?(): Promise<PendingEmailReclassificationRef[]>;
  findLatestDesiredState(organizationId: string): Promise<Record<string, unknown> | undefined>;
  findIntakeByReceipt(organizationId: string, receiptId: string): Promise<Record<string, unknown> | undefined>;
  findCredentialById(organizationId: string, credentialId: string): Promise<Record<string, unknown> | undefined>;
  findReprocessJobById(organizationId: string, jobId: string): Promise<Record<string, unknown> | undefined>;
  listConversationIncidents?(
    organizationId: string,
    accountId: string,
    lineage: string[],
    repositorySlugs: string[],
  ): Promise<Record<string, unknown>[]>;
  listEmailSemanticCandidates?(
    organizationId: string,
    incidentId: string,
    repositorySlug: string,
    targetId?: string,
  ): Promise<Record<string, unknown>[]>;
  findIncidentEvidence?(
    organizationId: string,
    incidentId: string,
  ): Promise<IncidentEmailEvidenceDocument | undefined>;
}

export type StateLockCollection =
  | "incidents"
  | "triageTasks"
  | "approvals"
  | "agents"
  | "observedStates"
  | "agentSessions"
  | "enrollmentTokens"
  | "jobs"
  | "commands"
  | "commandAttempts"
  | "mutationReceipts"
  | "repositoryDesiredStates"
  | "eventReceipts"
  | "audits"
  | "artifacts"
  | "artifactDeletionJobs"
  | "accessTokens"
  | "usedAgentNonces"
  | "devices"
  | "deviceEndpoints"
  | "pairingKeys"
  | "enrollmentTransactions"
  | "decommissionRequests"
  | "deviceReleaseStates"
  | "tenantMemberships"
  | "oidcAuthorizationTransactions"
  | "portalSessions"
  | "mobileDevices"
  | "t3SessionRecords"
  | "t3SyncDemands"
  | "emailAccountStates"
  | "emailCredentials"
  | "emailDeliveryReceipts"
  | "emailAttachments"
  | "emailConversations"
  | "emailIntakes"
  | "emailReprocessJobs"
  | "odinSources"
  | "odinReceipts"
  | "azureDevOpsCredentials"
  | "azureDevOpsSourceStates"
  | "azureDevOpsIntakes"
  | "azureDevOpsWorkItemLinks";

export interface StateReadScope {
  organizationId?: string;
  collections?: StateLockCollection[];
  /** Read only these rows of a tenant collection; an empty list reads none. Backends without targeted reads may return more, so callers still filter. */
  ids?: Partial<Record<StateLockCollection, readonly string[]>>;
}

export interface StateTransactionScope extends StateReadScope {
  /** Transactions restrict rows through lock ids, which also bound their writes. */
  ids?: never;
  /** Read the current desired state and these revisions instead of the full history. */
  desiredStateRevisionIds?: string[];
  locks?: Array<{
    collection: StateLockCollection;
    ids?: string[];
  }>;
  appendOnlyCollections?: StateLockCollection[];
  replaceCollections?: StateLockCollection[];
}
