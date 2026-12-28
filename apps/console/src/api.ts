import { sortParameters } from "./list-sort-params.js";
import { openApiStream } from "./api-stream.js";
import type {
  Incident,
  IncidentEmailSiblingListResponse,
  IncidentLinkedDuplicateListResponse,
  IncidentListResponse,
  IncidentDetail,
  IncidentBulkUpdateRequest,
  IncidentBulkUpdateResult,
  EventSignatureSuppression,
  EventSignatureSuppressionPreview,
  InvestigationJob,
  RunDetail,
  JobState,
  EngineAccountReport,
  RepositoryCatalogResponse,
  RepositoryPolicy,
  RepositoryCheckoutState,
  SourceHealth,
  AgentInventory,
  AgentObservedState,
  AgentType,
  CommandPayload,
  CommandRecord,
  CommandAttempt,
  CommandHistoryPage,
  CommandHistoryQuery,
  CommandTarget,
  ConfigurationPublicationRequest,
  ApprovalDecision,
  ApprovalDetail,
  ApprovalRecord,
  AuditEvent,
  MonitorSourceDefinition,
  ProviderRegistrationInput,
  RepositoryDesiredState,
  StationPolicy,
  ArtifactRecord,
  AgentReleaseCanaryRequest,
  DecommissionCreateRequest,
  DecommissionRequest,
  DeviceEndpointRecord,
  DeviceInstallerCatalog,
  DeviceReleaseOverrideRequest,
  DeviceLifecycleDetail,
  DeviceRecord,
  EnrollmentTransactionList,
  PairingKeyCreateRequest,
  PairingKeyCreateResponse,
  PairingKeySummary,
  T3SessionReference,
  EmailAccountConfig,
  EmailAccountState,
  EmailFilter,
  EmailAttachmentLimits,
  EmailIntakeRecord,
  EmailAttachmentRecord,
  EmailConversationRecord,
  EmailIssueCandidate,
  InvestigationLaunchRequest,
} from "@faultline/contracts";
import {
  PORTAL_CONFIGURATION_CONTRACT_VERSION,
  REALTIME_DOMAIN_EVENTS,
  RealtimeEventEnvelopeSchema,
  type RealtimeEventEnvelope,
} from "@faultline/contracts";
import {
  BrokerRequestError,
  clientUuid,
} from "@faultline/broker-client";
import { ConsoleBrokerClient } from "./console-broker-client.js";
import { withApiActivity, type ApiRequestInit } from "./api-activity.js";

const sharedBrokerClient = new ConsoleBrokerClient({
  baseUrl: "",
  credentials: "include",
  onUnauthorized: () => window.dispatchEvent(new Event("faultline:unauthorized")),
});

export type AuthState =
  | { state: "loading" }
  | { state: "unavailable"; method?: "local" | "oidc" }
  | { state: "setup" }
  | { state: "login"; method: "local" | "oidc" }
  | { state: "authenticated"; method: "local" | "oidc"; user: { displayName: string; organizationId?: string; roles?: string[] } };

export interface RunRecord extends InvestigationJob {
  mode?: import("@faultline/contracts").RunMode;
  attention?: import("@faultline/contracts").IncidentAttention[];
  lastActivityAt?: string;
  lastActivityLabel?: string;
  workspaceOwner?: { stationId: string; label: string; deviceId?: string; machine?: string; healthState?: string };
  incident: { id: string; title: string; service: string; repository?: string; severity: string };
}

export function isT3Run(run: Pick<InvestigationJob, "engineId">): boolean {
  return run.engineId === "t3";
}

export function runEngineLabel(
  run: Pick<InvestigationJob, "engineId">,
): "T3" | "Codex" | "Engine" {
  if (run.engineId === "t3") return "T3";
  if (run.engineId === "codex") return "Codex";
  return "Engine";
}

export interface RunListResponse {
  items: RunRecord[];
  page: number;
  pageSize: number;
  total: number;
}

export interface SystemHealth {
  overall: "healthy" | "degraded";
  services: SourceHealth[];
  checkedAt: string;
  device?: {
    id: string;
    label: string;
    status: string;
    codex: { authenticated: boolean; detail: string };
    engineAccounts: EngineAccountReport;
    desiredState?: {
      revisionId: string;
      authoredAt: string;
      authoredBy: string;
      checkouts: RepositoryCheckoutState[];
    };
    worker: {
      activeJob?: string;
      lastRunAt?: string;
      lastFailure?: string;
      repositoryPolicies: number;
      eligibleRepositories: number;
      writeMode: "live" | "dry-run";
    };
  };
}

export interface AgentListResponse {
  agents: AgentInventory[];
  observedStates: AgentObservedState[];
}

export type DeviceWithEndpoints = DeviceRecord & {
  endpoints: DeviceEndpointRecord[];
  engineAttention?: {
    agentId: string;
    adapterId: string;
    code: "needs-auth" | "unavailable" | "not-reported";
    message: string;
    observedAt?: string;
  };
};

export interface MonitorTarget {
  id: string;
  displayName: string;
  kind: "fabric" | "local";
  status: "online" | "offline" | "pending";
  detail: string;
  platform?: AgentInventory["platform"];
  supportedAdapterIds: Array<MonitorSourceDefinition["adapterId"]>;
  desiredRevisionId: string;
  appliedRevisionId?: string;
  rejectedRevisionId?: string;
  rejectionReason?: string;
  observedAt?: string;
  sourceHealth: Array<Omit<SourceHealth, "label">>;
}

export type MonitorSourceCommand = Extract<
  CommandPayload,
  {
    type:
      | "monitor.source.test"
      | "monitor.source.pause"
      | "monitor.source.resume";
  }
>;

export interface MutationReceiptSummary {
  key: string;
  operation: string;
  actor: string;
  state: "in-progress" | "complete";
  createdAt: string;
  completedAt?: string;
  statusCode?: number;
}

export async function fetchAuthState(apiOptions: ApiRequestInit = {}): Promise<AuthState> {
  return request<AuthState>("/api/auth/session", apiOptions, false);
}

export function setupPortal(displayName: string, password: string): Promise<AuthState> {
  return request<AuthState>("/api/auth/setup", { method: "POST", body: JSON.stringify({ displayName, password }), workingMode: "blocking" }, false);
}

export function loginPortal(password: string): Promise<AuthState> {
  return request<AuthState>("/api/auth/login", { method: "POST", body: JSON.stringify({ password }), workingMode: "blocking" }, false);
}

export async function logoutPortal(): Promise<void> {
  await request("/api/auth/logout", { method: "POST", workingMode: "blocking" }, false, true);
}

export function fetchIncidentAttention(apiOptions: ApiRequestInit = {}): Promise<{ total: number; operatorHolds: number }> {
  return request("/api/incidents/attention", apiOptions);
}

export function fetchIncidents(options: {
  attention?: boolean;
  attentionReason?: string;
  sourceId?: string;
  repositoryId?: string;
  query: string;
  states: string[];
  statuses: string[];
  sort: string;
  page: number;
  from: string;
  to: string;
}, apiOptions: ApiRequestInit = {}): Promise<IncidentListResponse> {
  const params = new URLSearchParams({ q: options.query, ...sortParameters(options.sort), page: String(options.page), pageSize: "12" });
  if (options.states.length) params.set("state", options.states.join(","));
  if (options.statuses.length) params.set("status", options.statuses.join(","));
  if (options.attention) params.set("attention", "true");
  if (options.attentionReason) params.set("attentionReason", options.attentionReason);
  if (options.sourceId) params.set("sourceId", options.sourceId);
  if (options.repositoryId) params.set("repositoryId", options.repositoryId);
  if (options.from) params.set("from", options.from);
  if (options.to) params.set("to", options.to);
  return request<IncidentListResponse>(`/api/incidents?${params}`, apiOptions);
}

export function fetchIncident(id: string, apiOptions: ApiRequestInit = {}): Promise<IncidentDetail> {
  return request<IncidentDetail>(`/api/incidents/${id}`, apiOptions);
}

export function fetchIncidentLinkedDuplicates(
  id: string,
  page: number,
  apiOptions: ApiRequestInit = {}): Promise<IncidentLinkedDuplicateListResponse> {
  const params = new URLSearchParams({
    page: String(page),
    pageSize: "25",
  });
  return request<IncidentLinkedDuplicateListResponse>(
    `/api/incidents/${encodeURIComponent(id)}/duplicates?${params}`, apiOptions,
  );
}

export function fetchIncidentCombinedChildren(
  id: string,
  page: number,
  apiOptions: ApiRequestInit = {},
): Promise<IncidentLinkedDuplicateListResponse> {
  const params = new URLSearchParams({ page: String(page), pageSize: "25" });
  return request(`/api/incidents/${encodeURIComponent(id)}/combined?${params}`, apiOptions);
}

export function fetchIncidentEmailSiblings(
  id: string,
  apiOptions: ApiRequestInit = {}): Promise<IncidentEmailSiblingListResponse> {
  return request<IncidentEmailSiblingListResponse>(
    `/api/incidents/${encodeURIComponent(id)}/email-siblings`, apiOptions,
  );
}

export function acknowledgeIncident(incidentId: string): Promise<Incident> {
  return request(`/api/incidents/${encodeURIComponent(incidentId)}/acknowledge`, { method: "POST" });
}

export function closeIncident(
  incidentId: string,
  input: { code: "irrelevant" | "not-an-issue" | "already-addressed"; note?: string },
): Promise<Incident> {
  return request(`/api/incidents/${encodeURIComponent(incidentId)}/close`, {
    method: "POST",
    body: JSON.stringify(input),
  });
}

export function reopenIncident(incidentId: string): Promise<Incident> {
  return request(`/api/incidents/${encodeURIComponent(incidentId)}/reopen`, {
    method: "POST",
  });
}

export function bulkUpdateIncidents(
  input: IncidentBulkUpdateRequest,
): Promise<IncidentBulkUpdateResult> {
  return request("/api/incidents/bulk-update", {
    method: "POST",
    body: JSON.stringify(input),
  });
}

export function fetchEventSignatureSuppressionPreview(
  incidentId: string,
  apiOptions: ApiRequestInit = {}): Promise<EventSignatureSuppressionPreview> {
  return request(
    `/api/incidents/${encodeURIComponent(incidentId)}/suppression-preview`, apiOptions,
  );
}

export function suppressEventSignature(
  incidentId: string,
  input: {
    signature: string;
    reason: string;
    owner: string;
    expiresAt?: string;
  },
): Promise<{ incident: Incident; suppression: EventSignatureSuppression }> {
  return request(
    `/api/incidents/${encodeURIComponent(incidentId)}/suppressions`,
    { method: "POST", body: JSON.stringify(input) },
  );
}

export function revokeEventSignatureSuppression(
  incidentId: string,
  suppressionId: string,
  reason: string,
): Promise<{ incident: Incident; suppression: EventSignatureSuppression }> {
  return request(
    `/api/incidents/${encodeURIComponent(incidentId)}/suppressions/${encodeURIComponent(suppressionId)}/revoke`,
    { method: "POST", body: JSON.stringify({ reason }) },
  );
}

export function mergeIncident(
  incidentId: string,
  otherIncidentId: string,
): Promise<Incident> {
  return request(`/api/incidents/${encodeURIComponent(incidentId)}/merge`, {
    method: "POST",
    body: JSON.stringify({ otherIncidentId }),
  });
}

export function markIncidentDuplicate(
  incidentId: string,
  otherIncidentId: string,
): Promise<Incident> {
  return request(`/api/incidents/${encodeURIComponent(incidentId)}/mark-duplicate`, {
    method: "POST",
    body: JSON.stringify({ otherIncidentId }),
  });
}

export function separateIncident(
  incidentId: string,
  fingerprint?: string,
): Promise<Incident> {
  return request(`/api/incidents/${encodeURIComponent(incidentId)}/separate`, {
    method: "POST",
    body: JSON.stringify(fingerprint ? { fingerprint } : {}),
  });
}

export function dismissIncidentSuggestion(incidentId: string): Promise<Incident> {
  return request(`/api/incidents/${encodeURIComponent(incidentId)}/dismiss-suggestion`, { method: "POST" });
}

export function fetchRuns(options: {
  modes?: string[];
  incidentId?: string;
  developerId?: string;
  repositoryId?: string;
  ids?: string[];
  workspace?: string;
  pageSize?: number;
  query: string;
  states: string[];
  sort: string;
  page: number;
  archived: "exclude" | "only" | "include";
  unstarted?: "include";
}, apiOptions: ApiRequestInit = {}): Promise<RunListResponse> {
  const params = new URLSearchParams({ q: options.query, ...sortParameters(options.sort), page: String(options.page), pageSize: String(options.pageSize ?? 12) });
  if (options.states.length) params.set("state", options.states.join(","));
  params.set("archived", options.archived);
  if (options.workspace) params.set("workspace", options.workspace);
  if (options.ids) params.set("ids", options.ids.join(","));
  if (options.modes?.length) params.set("mode", options.modes.join(","));
  if (options.incidentId) params.set("incidentId", options.incidentId);
  if (options.developerId) params.set("developerId", options.developerId);
  if (options.repositoryId) params.set("repositoryId", options.repositoryId);
  if (options.unstarted) params.set("unstarted", options.unstarted);
  return request<RunListResponse>(`/api/jobs?${params}`, apiOptions);
}

export function fetchRun(runId: string, apiOptions: ApiRequestInit = {}): Promise<RunDetail> {
  return request<RunDetail>(`/api/jobs/${encodeURIComponent(runId)}`, apiOptions);
}

export interface RunActivityPage {
  items: NonNullable<InvestigationJob["engineActivity"]>;
  positions?: Record<string, number>;
  nextCursor?: string;
  liveCursor: string;
  hasMore: boolean;
}

export function fetchRunActivity(runId: string, options: { threadId?: string; before?: string; after?: string } = {}, apiOptions: ApiRequestInit = {}): Promise<RunActivityPage> {
  const query = new URLSearchParams({ limit: "100" });
  for (const [key, value] of Object.entries(options)) if (value) query.set(key, value);
  return request<RunActivityPage>(`/api/jobs/${encodeURIComponent(runId)}/activity?${query}`, apiOptions);
}

export interface T3SessionPage {
  items: T3SessionReference[];
  nextCursor?: string;
}

export function fetchT3Sessions(
  runId: string,
  cursor?: string,
  apiOptions: ApiRequestInit = {}): Promise<T3SessionPage> {
  const params = new URLSearchParams({ limit: "25" });
  if (cursor) params.set("cursor", cursor);
  return request<T3SessionPage>(
    `/api/jobs/${encodeURIComponent(runId)}/t3-sessions?${params}`, apiOptions,
  );
}

export function setRunPriority(runId: string, priority?: number): Promise<InvestigationJob> {
  return request(`/api/jobs/${encodeURIComponent(runId)}/priority`, { method: "PATCH", body: JSON.stringify({ priority: priority ?? null }) });
}

export function cancelRun(runId: string): Promise<InvestigationJob> {
  return request(`/api/jobs/${encodeURIComponent(runId)}/cancel`, { method: "POST" });
}

export function cleanupRunWorkspace(
  runId: string,
  apiOptions: ApiRequestInit = {},
): Promise<{ accepted: true }> {
  return request(
    `/api/jobs/${encodeURIComponent(runId)}/workspace/cleanup`,
    { ...apiOptions, method: "POST", body: JSON.stringify({}) },
  );
}

export function resolvePossibleDuplicate(
  runId: string,
  decision: "novel" | "duplicate" | "reopen" | "new-issue",
  selectedReference?: InvestigationJob["duplicateCandidates"][number],
): Promise<InvestigationJob> {
  return request(`/api/jobs/${encodeURIComponent(runId)}/duplicate-resolution`, { method: "POST", body: JSON.stringify({ decision, selectedReference }) });
}

export function cleanupQueuedRuns(
  cleanup:
    | { scope: "all" }
    | { scope: "selected"; jobIds: string[] },
): Promise<{ removed: number }> {
  return request("/api/jobs/queue/cleanup", {
    method: "POST",
    body: JSON.stringify(cleanup),
  });
}

export function setRunArchived(
  runId: string,
  archived: boolean,
): Promise<InvestigationJob> {
  return request(`/api/jobs/${encodeURIComponent(runId)}/archive`, {
    method: "PATCH",
    body: JSON.stringify({ archived }),
  });
}

export function deleteRun(
  runId: string,
): Promise<{ deleted: boolean; artifactsQueued: number }> {
  return request(`/api/jobs/${encodeURIComponent(runId)}`, {
    method: "DELETE",
  });
}

export function fetchSystemHealth(apiOptions: ApiRequestInit = {}): Promise<SystemHealth> {
  return request<SystemHealth>("/api/system/health", apiOptions);
}

export function fetchArtifacts(jobId: string, apiOptions: ApiRequestInit = {}): Promise<ArtifactRecord[]> {
  return request(`/api/artifacts?jobId=${encodeURIComponent(jobId)}`, apiOptions);
}

export function artifactContentUrl(artifactId: string): string {
  return `/api/v1/artifacts/${encodeURIComponent(artifactId)}/content`;
}

export function emitTestError(): Promise<{ accepted: boolean }> {
  return request("/api/system/test-event", { method: "POST" });
}

export function refreshCodexAuth(): Promise<{ authenticated: boolean; detail: string }> {
  return request("/api/system/codex-auth/refresh", { method: "POST" });
}

export function fetchAgents(apiOptions: ApiRequestInit = {}): Promise<AgentListResponse> {
  return request("/api/agents", apiOptions);
}

export function fetchDevices(apiOptions: ApiRequestInit = {}): Promise<DeviceWithEndpoints[]> {
  return request("/api/devices", apiOptions);
}

export function fetchDeviceReleases(apiOptions: ApiRequestInit = {}): Promise<DeviceInstallerCatalog> {
  return request("/api/device-releases", apiOptions);
}

export function saveDeviceReleaseOverride(
  input: DeviceReleaseOverrideRequest,
  expectedRevisionId: string,
): Promise<RepositoryDesiredState> {
  return request("/api/device-release-overrides", {
    method: "PUT",
    headers: { "if-match": expectedRevisionId },
    body: JSON.stringify(input),
  });
}

export function fetchDeviceLifecycle(
  deviceId: string,
  apiOptions: ApiRequestInit = {}): Promise<DeviceLifecycleDetail> {
  return request(`/api/devices/${encodeURIComponent(deviceId)}/lifecycle`, apiOptions);
}

export function renameDevice(deviceId: string, friendlyName: string): Promise<DeviceRecord> {
  return sharedBrokerClient.renameDevice(deviceId, friendlyName);
}

export function fetchPairingKeys(apiOptions: ApiRequestInit = {}): Promise<PairingKeySummary[]> {
  return request("/api/pairing-keys", apiOptions);
}

export function fetchEnrollmentTransactions(apiOptions: ApiRequestInit = {}): Promise<EnrollmentTransactionList> {
  return request("/api/enrollment-transactions", apiOptions);
}

export function createPairingKey(input: PairingKeyCreateRequest): Promise<PairingKeyCreateResponse> {
  return sharedBrokerClient.createPairingKey(input);
}

export function revealPairingKey(pairingKeyId: string): Promise<PairingKeyCreateResponse> {
  return sharedBrokerClient.revealPairingKey(pairingKeyId);
}

export function revokePairingKey(pairingKeyId: string): Promise<PairingKeySummary> {
  return sharedBrokerClient.revokePairingKey(pairingKeyId);
}

export function decommissionDevice(
  deviceId: string,
  input: DecommissionCreateRequest,
): Promise<{ decommission: DecommissionRequest; command: CommandRecord }> {
  return sharedBrokerClient.decommissionDevice(deviceId, input);
}

export function cancelDeviceDecommission(
  decommissionRequestId: string,
): Promise<{ decommission: DecommissionRequest; command: CommandRecord }> {
  return sharedBrokerClient.cancelDecommission(decommissionRequestId);
}

export function forceRemoveDevice(deviceId: string): Promise<DeviceRecord> {
  return sharedBrokerClient.forceRemoveDevice(deviceId);
}

export function fetchMonitorTargets(apiOptions: ApiRequestInit = {}): Promise<{ targets: MonitorTarget[] }> {
  return request("/api/monitor-targets", apiOptions);
}

export function createEnrollmentToken(agentType: AgentType): Promise<{ token: string; expiresAt: string }> {
  return request("/api/agents/enrollment-tokens", { method: "POST", body: JSON.stringify({ agentType, lifetimeMinutes: 10 }) });
}

export function setAgentStatus(agentId: string, status: "active" | "revoked"): Promise<AgentInventory> {
  return request(`/api/agents/${encodeURIComponent(agentId)}`, { method: "PATCH", body: JSON.stringify({ status }) });
}

export function createAgentCommand(input: {
  target: CommandTarget;
  payload: CommandPayload;
  policyRevisionId?: string;
}): Promise<CommandRecord> {
  return request("/api/commands", {
    method: "POST",
    headers: { "idempotency-key": clientUuid() },
    body: JSON.stringify({ ...input, type: input.payload.type }),
  });
}

export function createMonitorSourceCommand(
  target: MonitorTarget,
  payload: MonitorSourceCommand,
): Promise<{ message?: string }> {
  if (target.kind === "local") {
    return request("/api/system/monitor/commands", {
      method: "POST",
      body: JSON.stringify({ targetId: target.id, payload }),
    });
  }
  return createAgentCommand({
    target: { kind: "agent", agentId: target.id },
    payload,
  });
}

export function fetchCommands(apiOptions: ApiRequestInit = {}): Promise<CommandRecord[]> {
  return fetchCommandHistory({ page: 1, pageSize: 100 }, apiOptions)
    .then((page) => page.items.map((item) => item.command));
}

export function fetchCommandAttempts(commandId: string, apiOptions: ApiRequestInit = {}): Promise<CommandAttempt[]> {
  return request(`/api/commands/${encodeURIComponent(commandId)}/attempts`, apiOptions);
}

export function fetchCommandHistory(
  query: Partial<CommandHistoryQuery> = {},
  apiOptions: ApiRequestInit = {}): Promise<CommandHistoryPage> {
  const parameters = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    if (value !== undefined) parameters.set(key, String(value));
  }
  const suffix = parameters.size ? `?${parameters.toString()}` : "";
  return request(`/api/commands/history${suffix}`, apiOptions);
}

export function fetchAudit(apiOptions: ApiRequestInit = {}): Promise<AuditEvent[]> {
  return request("/api/audit", apiOptions);
}

export function fetchMutationReceipts(apiOptions: ApiRequestInit = {}): Promise<MutationReceiptSummary[]> {
  return request("/api/mutations", apiOptions);
}

export function releaseAmbiguousMutation(key: string, reason: string): Promise<void> {
  return request(`/api/mutations/${encodeURIComponent(key)}/release`, { method: "POST", body: JSON.stringify({ reason }) }, true, true);
}

export function fetchConfiguration(apiOptions: ApiRequestInit = {}): Promise<RepositoryDesiredState> {
  return request("/api/configuration", apiOptions);
}

export function publishConfiguration(
  input: ConfigurationPublicationRequest,
): Promise<RepositoryDesiredState> {
  return request("/api/configuration", {
    method: "PUT",
    body: JSON.stringify(input),
  });
}

export function fetchConfigurationRevisions(limit = 100, apiOptions: ApiRequestInit = {}): Promise<RepositoryDesiredState[]> {
  return request(`/api/configuration/revisions?limit=${encodeURIComponent(String(limit))}`, apiOptions);
}

export function rollbackConfiguration(
  revisionId: string,
  expectedRevisionId: string,
): Promise<RepositoryDesiredState> {
  return request(
    `/api/configuration/revisions/${encodeURIComponent(revisionId)}/rollback`,
    {
      method: "POST",
      headers: { "if-match": expectedRevisionId },
    },
  );
}

export function saveProviderRegistration(
  input: ProviderRegistrationInput,
  expectedRevisionId: string,
): Promise<RepositoryDesiredState> {
  return request("/api/configuration/providers", {
    method: "PUT",
    headers: { "if-match": expectedRevisionId },
    body: JSON.stringify(input),
  });
}

export function removeProviderRegistration(
  id: string,
  expectedRevisionId: string,
): Promise<RepositoryDesiredState> {
  return request(`/api/configuration/providers/${encodeURIComponent(id)}`, {
    method: "DELETE",
    headers: { "if-match": expectedRevisionId },
  });
}

export function saveMonitorSource(
  input: MonitorSourceDefinition,
  expectedRevisionId: string,
): Promise<RepositoryDesiredState> {
  return request("/api/configuration/sources", {
    method: "PUT",
    headers: { "if-match": expectedRevisionId },
    body: JSON.stringify(input),
  });
}

export function removeMonitorSource(
  id: string,
  expectedRevisionId: string,
): Promise<RepositoryDesiredState> {
  return request(`/api/configuration/sources/${encodeURIComponent(id)}`, {
    method: "DELETE",
    headers: { "if-match": expectedRevisionId },
  });
}

export function saveStationPolicy(
  input: StationPolicy,
  expectedRevisionId: string,
): Promise<RepositoryDesiredState> {
  return request("/api/configuration/stations", {
    method: "PUT",
    headers: { "if-match": expectedRevisionId },
    body: JSON.stringify(input),
  });
}

export function stageAgentRelease(
  input: AgentReleaseCanaryRequest,
  expectedRevisionId: string,
): Promise<RepositoryDesiredState> {
  return request("/api/agent-releases/canary", {
    method: "POST",
    headers: { "if-match": expectedRevisionId },
    body: JSON.stringify(input),
  });
}

export function promoteAgentRelease(
  version: string,
  expectedRevisionId: string,
): Promise<RepositoryDesiredState> {
  return request("/api/agent-releases/stable", {
    method: "POST",
    headers: { "if-match": expectedRevisionId },
    body: JSON.stringify({ version }),
  });
}

export interface EmailIngestionResponse {
  accounts: EmailAccountConfig[];
  filters: EmailFilter[];
  repositories: RepositoryDesiredState["configuration"]["repositories"];
  confidenceThreshold: number;
  attachmentLimits: EmailAttachmentLimits;
  states: EmailAccountState[];
  credentials: Array<{
    id: string;
    adapterId: string;
    identity: string;
    createdAt: string;
    updatedAt: string;
    revokedAt?: string;
    lastVerifiedAt?: string;
  }>;
}

export function fetchEmailIngestion(apiOptions: ApiRequestInit = {}): Promise<EmailIngestionResponse> {
  return request("/api/email-ingestion", apiOptions);
}

export function publishEmailIngestion(
  input: { expectedRevisionId: string; auditReason: string; emailIngestion: unknown },
  apiOptions: ApiRequestInit = {},
): Promise<RepositoryDesiredState> {
  return request("/api/email-ingestion/configuration", {
    ...apiOptions,
    method: "PUT",
    body: JSON.stringify(input),
  });
}

export function saveEmailCredential(input: { id: string; adapterId: string; identity: string; secret: string }): Promise<EmailIngestionResponse["credentials"][number]> {
  return request("/api/email-ingestion/credentials", { method: "POST", body: JSON.stringify(input) });
}

export function revokeEmailCredential(id: string, apiOptions: ApiRequestInit = {}): Promise<EmailIngestionResponse["credentials"][number]> {
  return request(`/api/email-ingestion/credentials/${encodeURIComponent(id)}`, { ...apiOptions, method: "DELETE" });
}

export function testEmailCredential(id: string): Promise<{ ok: boolean; detail: string }> {
  return request(`/api/email-ingestion/credentials/${encodeURIComponent(id)}/test`, { method: "POST" });
}

export function beginEmailOAuth(credentialId: string, redirectUri: string, account?: EmailAccountConfig, expectedRevisionId?: string): Promise<{ state: string; authorizationUrl: string; scopes: readonly string[] }> {
  return request(`/api/email-ingestion/credentials/${encodeURIComponent(credentialId)}/oauth/start`, { method: "POST", body: JSON.stringify({ redirectUri, ...(account ? { account } : {}), ...(expectedRevisionId ? { expectedRevisionId } : {}) }) });
}

export function completeEmailOAuth(state: string, code: string): Promise<{ ok: true; accountId?: string; credentialId: string; identity: string }> {
  return request("/api/email-ingestion/credentials/oauth/callback", { method: "POST", body: JSON.stringify({ state, code }) });
}

export function testEmailFilters(input: { filters: EmailFilter[]; senders: string[]; recipients: string[]; subject: string; body: string }): Promise<{ matches: Array<{ filterId: string; targetId: string; label: string }> }> {
  return request("/api/email-ingestion/filters/test", { method: "POST", body: JSON.stringify(input) });
}

export function fetchEmailIntakes(limit = 50, apiOptions: ApiRequestInit = {}): Promise<EmailIntakeRecord[]> {
  return request(`/api/email-ingestion/intakes?limit=${encodeURIComponent(String(limit))}`, apiOptions);
}

export function overrideEmailIntake(intakeId: string, reason = "Reviewed by tenant administrator"): Promise<EmailIntakeRecord> {
  return request(`/api/email-ingestion/intakes/${encodeURIComponent(intakeId)}/override`, { method: "POST", body: JSON.stringify({ reason }) });
}

export function promoteEmailIntake(intakeId: string, input: { issueId: string; prompt: string; selectedAttachmentIds: string[]; combinedIncidentIds?: string[] } & Pick<InvestigationLaunchRequest, "repositorySlug" | "engineRouteOverride" | "autoBabysitPr">): Promise<{ job: InvestigationJob; snapshotArtifactId: string; created?: boolean }> {
  return request(`/api/email-ingestion/intakes/${encodeURIComponent(intakeId)}/promote`, { method: "POST", body: JSON.stringify(input) });
}

export interface EmailIntakeDetailResponse {
  intake: EmailIntakeRecord;
  attachments: EmailAttachmentRecord[];
  conversation?: EmailConversationRecord;
}

export function fetchEmailIntakeDetail(intakeId: string, apiOptions: ApiRequestInit = {}): Promise<EmailIntakeDetailResponse> {
  return request(`/api/email-ingestion/intakes/${encodeURIComponent(intakeId)}`, apiOptions);
}

export interface EmailPromotionPreviewResponse extends EmailIntakeDetailResponse {
  issue?: EmailIssueCandidate;
}

export function fetchEmailPromotionPreview(incidentId: string, issueId: string, apiOptions: ApiRequestInit = {}): Promise<EmailPromotionPreviewResponse> {
  return request(`/api/email-ingestion/incidents/${encodeURIComponent(incidentId)}/issues/${encodeURIComponent(issueId)}/promotion-preview`, apiOptions);
}

export function fetchApprovals(status = "", apiOptions: ApiRequestInit = {}): Promise<ApprovalRecord[]> {
  const query = status ? `?status=${encodeURIComponent(status)}` : "";
  return request(`/api/approvals${query}`, apiOptions);
}

export function fetchApproval(approvalId: string, apiOptions: ApiRequestInit = {}): Promise<ApprovalDetail> {
  return request(`/api/approvals/${encodeURIComponent(approvalId)}`, apiOptions);
}

export function decideApproval(approvalId: string, decision: ApprovalDecision["decision"], reason?: string, deleteWorkspaceAfterPublication?: boolean): Promise<ApprovalRecord> {
  return request(`/api/approvals/${encodeURIComponent(approvalId)}`, {
    method: "PATCH",
    body: JSON.stringify({ decision, reason, deleteWorkspaceAfterPublication }),
  });
}

export function fetchRepositoryCatalog(stationId?: string, apiOptions: ApiRequestInit = {}): Promise<RepositoryCatalogResponse> {
  const query = stationId ? `?stationId=${encodeURIComponent(stationId)}` : "";
  return request(`/api/system/repositories${query}`, apiOptions);
}

export function refreshRepositoryCatalog(stationId?: string, apiOptions: ApiRequestInit = {}): Promise<RepositoryCatalogResponse> {
  const query = stationId ? `?stationId=${encodeURIComponent(stationId)}` : "";
  return request(`/api/system/repositories/refresh${query}`, { ...apiOptions, ...{ method: "POST" } });
}

export function saveRepositoryConfiguration(
  policy: RepositoryPolicy,
  expectedRevisionId: string,
): Promise<RepositoryDesiredState> {
  return request("/api/system/repositories/configuration", {
    method: "PUT",
    headers: { "if-match": expectedRevisionId },
    body: JSON.stringify(policy),
  });
}

export function removeRepositoryConfiguration(
  slug: string,
  expectedRevisionId: string,
): Promise<RepositoryDesiredState> {
  return request("/api/system/repositories/configuration", {
    method: "DELETE",
    headers: { "if-match": expectedRevisionId },
    body: JSON.stringify({ slug }),
  });
}

export function cloneRepositoryCheckout(input: {
  stationId: string;
  repositorySlug: string;
  destinationRoot: string;
}, expectedRevisionId: string): Promise<RepositoryCheckoutState> {
  return request("/api/system/repositories/clone", {
    method: "POST",
    headers: { "if-match": expectedRevisionId },
    body: JSON.stringify(input),
  });
}

export function openSystemStream(
  onChange: (eventName: string, event?: RealtimeEventEnvelope) => void,
  onConnection: (connected: boolean) => void,
  onAttention?: (summary: { total: number; operatorHolds: number }) => void,
): () => void {
  const stream = openApiStream("/api/v1/stream");
  stream.onopen = () => onConnection(true);
  stream.onerror = () => onConnection(false);
  stream.addEventListener("attention.updated", (event) => {
    try {
      const value = JSON.parse((event as MessageEvent<string>).data);
      if (Number.isSafeInteger(value?.total) && value.total >= 0
        && Number.isSafeInteger(value?.operatorHolds) && value.operatorHolds >= 0
        && value.operatorHolds <= value.total) {
        onAttention?.({ total: value.total, operatorHolds: value.operatorHolds });
      }
    } catch {
      // A malformed summary must not trigger an HTTP refresh.
    }
  });
  stream.addEventListener("stream.connected", (event) => {
    try {
      const state = JSON.parse((event as MessageEvent<string>).data) as {
        resetRequired?: boolean;
      };
      if (state.resetRequired) onChange("stream.reset");
    } catch {
      // A malformed control event is not a domain revision and must not create
      // a request loop. The next real domain event or manual refresh recovers.
    }
  });
  for (const eventName of REALTIME_DOMAIN_EVENTS) {
    stream.addEventListener(eventName, (event) => {
      try {
        const parsed = RealtimeEventEnvelopeSchema.safeParse(
          JSON.parse((event as MessageEvent<string>).data),
        );
        if (parsed.success && parsed.data.event === eventName) {
          onChange(eventName, parsed.data);
          return;
        }
      } catch {
        // Older servers may send events without an envelope.
      }
      onChange(eventName);
    });
  }
  return () => stream.close();
}

export { openT3Sync, type T3SyncConnectionState } from "./api-t3-sync.js";

export { incidentStates, incidentStatuses } from "./incident-options.js";
export const runStates: JobState[] = ["queued", "claimed", "checking-duplicates", "preparing-worktree", "checkout-required", "running-engine", "running-codex", "verifying", "awaiting-issue-approval", "awaiting-publication-approval", "opening-pr", "duplicate", "possible-duplicate", "blocked", "cancelled", "failed", "complete"];

export async function request<T = void>(path: string, init: ApiRequestInit = {}, dispatchUnauthorized = true, allowEmpty = false): Promise<T> {
  if (dispatchUnauthorized) return sharedBrokerClient.request<T>(path, init, allowEmpty);
  return withApiActivity(async (signal) => {
    const { workingMode: _workingMode, ...fetchOptions } = init;
    const method = (init.method ?? "GET").toUpperCase();
    const headers = new Headers(init.headers);
    if (init.body && !headers.has("content-type")) headers.set("content-type", "application/json");
    if (!["GET", "HEAD", "OPTIONS"].includes(method) && !headers.has("idempotency-key")) headers.set("idempotency-key", clientUuid());
    if (!["GET", "HEAD", "OPTIONS"].includes(method)) {
      headers.set(
        "x-faultline-portal-configuration-version",
        String(PORTAL_CONFIGURATION_CONTRACT_VERSION),
      );
    }
    const versionedPath = path.startsWith("/api/") && !path.startsWith("/api/v1/") ? `/api/v1/${path.slice(5)}` : path;
    const response = await fetch(versionedPath, {
      ...fetchOptions, signal,
      credentials: "include",
      headers,
    });
    if (response.status === 401 && dispatchUnauthorized) window.dispatchEvent(new Event("faultline:unauthorized"));
    if (!response.ok) {
      const body = await response.json().catch(() => ({})) as {
        error?: string;
        currentRevisionId?: string;
      };
      throw new BrokerRequestError(
        body.error ?? `Request failed (${response.status})`,
        response.status,
        body,
        response.headers.get("retry-after"),
      );
    }
    if (allowEmpty || response.status === 204) return undefined as T;
    return response.json() as Promise<T>;
  }, init);
}
