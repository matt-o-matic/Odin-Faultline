import { normalizeOdinData, type OdinSource, type OdinReceipt } from "./odin-ingestion-data.js";
import { hasOdinReportIdentity, odinReportFingerprint } from "./odin-report-identity.js";
import type { HubRun } from "./run-activity.js";
import {
  createHash,
  randomUUID,
} from "node:crypto";
import { win32 } from "node:path";
import {
  CONTRACT_VERSION,
  AUTHENTICATION_ORGANIZATION_ID,
  AgentInventorySchema,
  ArtifactRecordSchema,
  AuditEventSchema,
  CommandAttemptSchema,
  DecommissionRequestSchema,
  DEFAULT_ORGANIZATION_ID,
  DeviceEndpointRecordSchema,
  DeviceRecordSchema,
  DeviceReleaseStateSchema,
  EnrollmentTransactionRecordSchema,
  AgentSessionRecordSchema,
  OidcAuthorizationTransactionSchema,
  PortalSessionRecordSchema,
  TenantMembershipSchema,
  fingerprintError,
  incidentTitle,
  emailCategoryPriority,
  RepositoryConfigurationSchema,
  RepositoryDesiredStateSchema,
  MobileDeviceRegistrationSchema,
  PairingKeyRecordSchema,
  type AgentInventory,
  type AgentObservedState,
  type AgentType,
  type AgentSessionRecord,
  type ArtifactRecord,
  type ApprovalRecord,
  type AuditEvent,
  type CommandEnvelope,
  type CommandAttempt,
  type CommandRecord,
  type CommandState,
  type DecommissionRequest,
  type DeviceEndpointRecord,
  type DeviceRecord,
  type DeviceReleaseState,
  type EnrollmentTransactionRecord,
  type Incident,
  type IncidentPriority,
  type InvestigationJob,
  type ObservedError,
  type MobileDeviceRegistration,
  type NanoClassificationResult,
  type OidcAuthorizationTransaction,
  type PairingKeyRecord,
  type PortalSessionRecord,
  type RepositoryConfiguration,
  type RepositoryDesiredState,
  type RepositoryPolicy,
  type TriageTask,
  type TriageTaskResult,
  type TenantMembership,
} from "@faultline/contracts";
export type { BrokerMetricsSnapshot } from "@faultline/contracts";
export type { IncidentListOptions, JobListOptions } from "./store-list-options.js";
import {
  normalizeArtifactDeletionJobs,
  type ArtifactDeletionJob,
} from "./retention-data.js";
import {
  backfillLegacyAgentDevices,
  migrateLegacyProviderRegistrations,
} from "./legacy-data-migration.js";
import { assertTenantQuota } from "./tenant-limits.js";
import {
  migrateClusterFingerprint,
  needsDuplicateClassification,
  resolvePrimaryIncident,
  selectDuplicateCandidates,
} from "./store-duplicate-classification.js";
import {
  parseT3SessionRecords,
  type T3SessionRecord,
} from "./store-t3-sessions.js";
import {
  parseT3SyncDemandRecords,
  type T3SyncDemandRecord,
} from "./store-t3-sync-data.js";
import { emptyEmailData, normalizeEmailData, type EmailData } from "./store-email-data.js";
import {
  emptyAzureDevOpsData,
  normalizeAzureDevOpsData,
  type AzureDevOpsData,
} from "./store-azure-devops-data.js";
import { normalizeIncident } from "./incident-state-normalization.js";
import { jevMode } from "./jev-mode.js";
import { persistedDesiredStates } from "./store-desired-state-normalization.js";
import {
  parseCollection,
  preserveInvalidRow,
} from "./store-data-collection-parser.js";

export {
  humanizeJobState,
  isOpenInvestigationForQuota,
  isTerminalJob,
  recordJobTimelineEvent,
  stateForJob,
  statusForJob,
} from "./job-state.js";
import {
  findActiveEventSignatureSuppression,
  recordSuppressedOccurrence,
  type ErrorRecordResult,
} from "./store-event-suppression.js";
export type { T3SessionRecord } from "./store-t3-sessions.js";


export interface BrokerData extends EmailData, AzureDevOpsData {
  odinSources: OdinSource[];
  odinReceipts: OdinReceipt[];
  schemaVersion: 13;
  incidents: Incident[];
  jobs: HubRun[];
  triageTasks: TriageTask[];
  agents: AgentRecord[];
  observedStates: AgentObservedState[];
  agentSessions: AgentSessionRecord[];
  enrollmentTokens: EnrollmentTokenRecord[];
  accessTokens: AgentAccessTokenRecord[];
  usedAgentNonces: UsedAgentNonce[];
  commands: CommandRecord[];
  commandAttempts: CommandAttempt[];
  approvals: ApprovalRecord[];
  artifacts: ArtifactRecord[];
  artifactDeletionJobs: ArtifactDeletionJob[];
  audits: AuditEvent[];
  repositoryDesiredStates: RepositoryDesiredState[];
  eventReceipts: Array<{ organizationId: string; deliveryId: string; receivedAt: string }>;
  mobileDevices: MobileDeviceRegistration[];
  mutationReceipts: MutationReceipt[];
  devices: DeviceRecord[];
  deviceEndpoints: DeviceEndpointRecord[];
  pairingKeys: PairingKeyRecord[];
  enrollmentTransactions: EnrollmentTransactionRecord[];
  decommissionRequests: DecommissionRequest[];
  deviceReleaseStates: DeviceReleaseState[];
  tenantMemberships: TenantMembership[];
  oidcAuthorizationTransactions: OidcAuthorizationTransaction[];
  portalSessions: PortalSessionRecord[];
  t3SessionRecords: T3SessionRecord[];
  t3SyncDemands: T3SyncDemandRecord[];
}

export interface MutationReceipt {
  organizationId: string;
  key: string;
  operation: string;
  requestHash: string;
  actor: string;
  state: "in-progress" | "complete";
  createdAt: string;
  completedAt?: string;
  statusCode?: number;
  contentType?: string;
  payload?: string;
}

export interface MutationReceiptSummary {
  key: string;
  operation: string;
  actor: string;
  state: "in-progress" | "complete";
  createdAt: string;
  completedAt?: string;
  statusCode?: number;
}

export interface AgentRecord extends AgentInventory {
  publicKeyJwk: JsonWebKey;
  keyAlgorithm?: "ES256" | "EdDSA";
  keyId?: string;
  previousPublicKeys?: Array<{
    publicKeyJwk: JsonWebKey;
    algorithm?: "ES256" | "EdDSA";
    keyId?: string;
    validUntil: string;
  }>;
  activatedAt?: string;
  revokedAt?: string;
}

export interface EnrollmentTokenRecord {
  id: string;
  organizationId: string;
  agentType: AgentType;
  tokenHash: string;
  createdAt: string;
  expiresAt: string;
  createdBy: string;
  usedAt?: string;
}

export interface AgentAccessTokenRecord {
  agentId: string;
  organizationId: string;
  tokenHash: string;
  expiresAt: string;
  createdAt: string;
}

export interface UsedAgentNonce {
  organizationId: string;
  agentId: string;
  nonceHash: string;
  usedAt: string;
}

export const emptyData = (): BrokerData => ({
  schemaVersion: 13,
  incidents: [],
  jobs: [],
  triageTasks: [],
  agents: [],
  observedStates: [],
  agentSessions: [],
  enrollmentTokens: [],
  accessTokens: [],
  usedAgentNonces: [],
  commands: [],
  commandAttempts: [],
  approvals: [],
  artifacts: [],
  artifactDeletionJobs: [],
  audits: [],
  repositoryDesiredStates: [createRepositoryRevision(
    RepositoryConfigurationSchema.parse({ repositories: [] }),
    "system:bootstrap",
    DEFAULT_ORGANIZATION_ID,
    undefined,
    "Initial tenant configuration",
  )],
  eventReceipts: [],
  mobileDevices: [],
  mutationReceipts: [],
  devices: [],
  deviceEndpoints: [],
  pairingKeys: [],
  enrollmentTransactions: [],
  decommissionRequests: [],
  deviceReleaseStates: [],
  tenantMemberships: [],
  oidcAuthorizationTransactions: [],
  portalSessions: [],
  t3SessionRecords: [],
  t3SyncDemands: [],
  ...emptyEmailData(),
  ...emptyAzureDevOpsData(),
  odinSources: [], odinReceipts: [],
});

export interface BrokerQuotaSnapshot {
  agents: number;
  pendingCommands: number;
  openInvestigations: number;
  artifacts: number;
  pendingTriage: number;
}

export function createRepositoryRevision(
  configuration: RepositoryConfiguration,
  author: string,
  organizationId = DEFAULT_ORGANIZATION_ID,
  after?: string,
  auditReason = "Configuration updated",
): RepositoryDesiredState {
  const authoredAt = new Date(Math.max(Date.now(), after ? new Date(after).getTime() + 1 : 0)).toISOString();
  return RepositoryDesiredStateSchema.parse({
    contractVersion: CONTRACT_VERSION,
    organizationId,
    revisionId: `rev_${randomUUID()}`,
    authoredAt,
    authoredBy: author,
    auditReason,
    configuration,
  });
}

export function desiredStateFor(data: BrokerData, organizationId: string): RepositoryDesiredState {
  const existing = latestDesiredState(data.repositoryDesiredStates, organizationId);
  if (existing) return existing;
  const created = createRepositoryRevision(
    RepositoryConfigurationSchema.parse({ repositories: [] }),
    "system:bootstrap",
    organizationId,
    undefined,
    "Initial tenant configuration",
  );
  data.repositoryDesiredStates.push(created);
  return created;
}

export function appendDesiredState(data: BrokerData, desiredState: RepositoryDesiredState): void {
  if (data.repositoryDesiredStates.some((state) => state.organizationId === desiredState.organizationId && state.revisionId === desiredState.revisionId)) {
    throw new Error(`Desired-state revision ${desiredState.revisionId} already exists.`);
  }
  data.repositoryDesiredStates.push(desiredState);
}

export function appendCommandAttempt(
  data: BrokerData,
  command: CommandRecord,
  state: CommandState,
  message?: string,
  outcomeCode = command.outcomeCode,
): void {
  if (command.attempts < 1) return;
  data.commandAttempts.push(CommandAttemptSchema.parse({
    organizationId: command.organizationId,
    commandId: command.envelope.commandId,
    attempt: command.attempts,
    state,
    agentId: command.leasedBy,
    leaseExpiresAt: command.leaseExpiresAt,
    updatedAt: command.updatedAt,
    message,
    outcomeCode,
  }));
}

export function latestDesiredState(
  revisions: RepositoryDesiredState[],
  organizationId: string,
): RepositoryDesiredState | undefined {
  return revisions.filter((state) => state.organizationId === organizationId).sort(compareDesiredStateNewestFirst)[0];
}

export function compareDesiredStateNewestFirst(left: RepositoryDesiredState, right: RepositoryDesiredState): number {
  const authored = right.authoredAt.localeCompare(left.authoredAt);
  return authored || right.revisionId.localeCompare(left.revisionId);
}

export function upsertRepositoryPolicy(configuration: RepositoryConfiguration, policy: RepositoryPolicy): RepositoryConfiguration {
  const claimedServices = new Set(policy.associations.services);
  const claimedProcesses = new Set(policy.associations.processes);
  const claimedLogPaths = new Set(policy.associations.logPaths.map(normalizeBinding));
  const repositories = configuration.repositories
    .filter((item) => item.slug !== policy.slug)
    .map((item) => ({
      ...item,
      associations: {
        services: item.associations.services.filter((service) => !claimedServices.has(service)),
        processes: item.associations.processes.filter((processName) => !claimedProcesses.has(processName)),
        logPaths: item.associations.logPaths.filter((logPath) => !claimedLogPaths.has(normalizeBinding(logPath))),
      },
    }));
  repositories.push(policy);
  repositories.sort((left, right) => left.slug.localeCompare(right.slug));
  return RepositoryConfigurationSchema.parse({ ...configuration, repositories });
}

export function normalizeData(
  input: unknown,
  fallbackOrganizationId = DEFAULT_ORGANIZATION_ID,
  createMissingDesiredState = true,
): BrokerData {
  const candidate = typeof input === "object" && input !== null ? input as Record<string, unknown> : {};
  const desiredStates = persistedDesiredStates(candidate);
  const incidents: Incident[] = Array.isArray(candidate.incidents)
    ? candidate.incidents.map((value) =>
        normalizeIncident(value, fallbackOrganizationId))
    : [];
  const jobs = Array.isArray(candidate.jobs) ? candidate.jobs.map((value) => {
    const job = value as InvestigationJob;
    const incident = incidents.find((item) => item.id === job.incidentId);
    return {
      ...job,
      organizationId: job.organizationId ?? incident?.organizationId ?? fallbackOrganizationId,
      correlationId: job.correlationId ?? incident?.correlationId ?? `cor_${job.id}`,
      traceId: job.traceId ?? incident?.traceId ?? `trace_${job.id}`,
      attempts: job.attempts ?? 0,
      providerReferences: job.providerReferences ?? [],
      duplicateCandidates: job.duplicateCandidates ?? [],
    };
  }) : [];
  const triageTasks = Array.isArray(candidate.triageTasks) ? candidate.triageTasks.map((value) => {
    const task = value as TriageTask;
    const incident = incidents.find((item) => item.id === task.incidentId);
    return {
      ...task,
      organizationId: task.organizationId ?? incident?.organizationId ?? fallbackOrganizationId,
      attempts: task.attempts ?? 0,
    };
  }) : [];
  const agents = Array.isArray(candidate.agents) ? candidate.agents as AgentRecord[] : [];
  const observedStates = Array.isArray(candidate.observedStates) ? candidate.observedStates as AgentObservedState[] : [];
  const agentSessions = parseCollection(
    candidate.agentSessions,
    AgentSessionRecordSchema,
    "agentSessions",
  );
  const enrollmentTokens = Array.isArray(candidate.enrollmentTokens) ? candidate.enrollmentTokens as EnrollmentTokenRecord[] : [];
  const accessTokens = Array.isArray(candidate.accessTokens) ? candidate.accessTokens as AgentAccessTokenRecord[] : [];
  const usedAgentNonces = Array.isArray(candidate.usedAgentNonces) ? (candidate.usedAgentNonces as Array<UsedAgentNonce & { organizationId?: string }>).map((nonce) => ({
    ...nonce,
    organizationId: nonce.organizationId ?? agents.find((agent) => agent.id === nonce.agentId)?.organizationId ?? fallbackOrganizationId,
  })) : [];
  const commands = Array.isArray(candidate.commands) ? candidate.commands as CommandRecord[] : [];
  const commandAttempts = parseCollection(
    candidate.commandAttempts,
    CommandAttemptSchema,
    "commandAttempts",
  );
  const approvals = Array.isArray(candidate.approvals) ? candidate.approvals as ApprovalRecord[] : [];
  const artifacts = parseCollection(
    candidate.artifacts,
    ArtifactRecordSchema,
    "artifacts",
  );
  const artifactDeletionJobs = normalizeArtifactDeletionJobs(candidate.artifactDeletionJobs);
  const audits = Array.isArray(candidate.audits) ? candidate.audits as AuditEvent[] : [];
  const eventReceipts = Array.isArray(candidate.eventReceipts) ? candidate.eventReceipts.map((value) => {
    const item = value as Record<string, unknown>;
    return typeof item.organizationId === "string" && typeof item.deliveryId === "string" && typeof item.receivedAt === "string"
      ? { organizationId: item.organizationId, deliveryId: item.deliveryId, receivedAt: item.receivedAt }
      : preserveInvalidRow(value, "eventReceipts") as {
          organizationId: string;
          deliveryId: string;
          receivedAt: string;
        };
  }) : [];
  const mobileDevices = parseCollection(
    candidate.mobileDevices,
    MobileDeviceRegistrationSchema,
    "mobileDevices",
  );
  const mutationReceipts = Array.isArray(candidate.mutationReceipts) ? candidate.mutationReceipts as MutationReceipt[] : [];
  const devices = parseCollection(candidate.devices, DeviceRecordSchema, "devices");
  const deviceEndpoints = parseCollection(candidate.deviceEndpoints, DeviceEndpointRecordSchema, "deviceEndpoints");
  backfillLegacyAgentDevices(agents, devices, deviceEndpoints);
  const pairingKeys = parseCollection(candidate.pairingKeys, PairingKeyRecordSchema, "pairingKeys");
  const enrollmentTransactions = parseCollection(candidate.enrollmentTransactions, EnrollmentTransactionRecordSchema, "enrollmentTransactions");
  const decommissionRequests = parseCollection(candidate.decommissionRequests, DecommissionRequestSchema, "decommissionRequests");
  const deviceReleaseStates = parseCollection(candidate.deviceReleaseStates, DeviceReleaseStateSchema, "deviceReleaseStates");
  const tenantMemberships = parseCollection(candidate.tenantMemberships, TenantMembershipSchema, "tenantMemberships");
  const oidcAuthorizationTransactions = parseCollection(
    candidate.oidcAuthorizationTransactions,
    OidcAuthorizationTransactionSchema,
    "oidcAuthorizationTransactions",
  );
  const portalSessions = parseCollection(candidate.portalSessions, PortalSessionRecordSchema, "portalSessions");
  const t3SessionRecords = parseT3SessionRecords(candidate.t3SessionRecords);
  const t3SyncDemands = parseT3SyncDemandRecords(candidate.t3SyncDemands);
  const emailData = normalizeEmailData(candidate);
  const azureDevOpsData = normalizeAzureDevOpsData(candidate);
  const repositoryDesiredStates = (
    desiredStates.length
      ? desiredStates
      : !createMissingDesiredState
        || fallbackOrganizationId === AUTHENTICATION_ORGANIZATION_ID
        ? []
        : [createRepositoryRevision(
          RepositoryConfigurationSchema.parse(
            candidate.repositoryConfiguration ?? {},
          ),
          "system:migration",
          fallbackOrganizationId,
          undefined,
          "Migrated legacy tenant configuration",
        )]
  ).map(migrateLegacyProviderRegistrations);
  return {
    schemaVersion: 13,
    incidents,
    jobs,
    triageTasks,
    agents,
    observedStates,
    agentSessions,
    enrollmentTokens,
    accessTokens,
    usedAgentNonces,
    commands,
    commandAttempts,
    approvals,
    artifacts,
    artifactDeletionJobs,
    audits,
    eventReceipts,
    mobileDevices,
    mutationReceipts,
    devices,
    deviceEndpoints,
    pairingKeys,
    enrollmentTransactions,
    decommissionRequests,
    deviceReleaseStates,
    tenantMemberships,
    oidcAuthorizationTransactions,
    portalSessions,
    t3SessionRecords,
    t3SyncDemands,
    ...emailData,
    ...azureDevOpsData,
    ...normalizeOdinData(candidate),
    repositoryDesiredStates,
  };
}

export function secretHash(value: string): string {
  return createHash("sha256").update(value).digest("base64url");
}

export function average(values: number[]): number {
  return values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : 0;
}

export function publicAgent(agent: AgentRecord): AgentInventory {
  return AgentInventorySchema.parse(agent);
}

export function appendAudit(
  data: BrokerData,
  input: Omit<AuditEvent, "id" | "at">,
): AuditEvent {
  const event = AuditEventSchema.parse({
    id: `aud_${randomUUID()}`,
    at: new Date().toISOString(),
    ...input,
  });
  data.audits.push(event);
  return event;
}

export function targetMatches(data: BrokerData, envelope: CommandEnvelope, agent: AgentInventory, capabilities: Set<string>): boolean {
  const endpoint = data.deviceEndpoints.find((candidate) => candidate.endpointId === agent.id);
  const lifecycleAllowed = envelope.type.startsWith("device.") || envelope.type === "agent.status.refresh";
  if (endpoint?.lifecycleState === "decommission_pending" && !lifecycleAllowed) return false;
  if (endpoint && ["decommissioned", "revoked"].includes(endpoint.lifecycleState)) return false;
  if (envelope.target.kind === "agent") return envelope.target.agentId === agent.id;
  if (envelope.target.kind === "device") {
    return envelope.target.deviceId === agent.deviceId
      && (!envelope.target.endpointId || envelope.target.endpointId === agent.id);
  }
  const policy = desiredStateFor(data, agent.organizationId).configuration.stations.find((candidate) => candidate.stationId === agent.id);
  const enabled = policy?.enabledCapabilities.length ? new Set(policy.enabledCapabilities) : capabilities;
  if (envelope.target.kind === "group" && !policy?.logicalGroups.includes(envelope.target.group)) return false;
  return (!envelope.target.agentType || envelope.target.agentType === agent.type)
    && envelope.target.requiredCapabilities.every((capability) => capabilities.has(capability) && enabled.has(capability));
}

export function createTriageTask(incident: Incident, error: ObservedError, includeMini: boolean): TriageTask {
  const now = new Date().toISOString();
  return {
    id: `tri_${randomUUID()}`,
    organizationId: incident.organizationId,
    incidentId: incident.id,
    state: "queued",
    attempts: 0,
    error,
    includeMini,
    createdAt: now,
    updatedAt: now,
  };
}

export function recordErrorInDocument(
  data: BrokerData,
  error: ObservedError,
  fallbackRecurrenceWindowMinutes: number,
  context: { correlationId: string; traceId: string; odinReceiptId?: string },
  maximumPendingTriage = Number.MAX_SAFE_INTEGER,
  currentPendingTriageCount?: number,
): ErrorRecordResult {
  const fingerprint = context.odinReceiptId
    ? odinReportFingerprint(context.odinReceiptId) : fingerprintError(error);
  const triagePolicy = desiredStateFor(data, error.organizationId).configuration.triage;
  const recurrenceWindowMinutes = triagePolicy.recurrenceWindowMinutes
    || fallbackRecurrenceWindowMinutes;
  // Grouping keeps one incident open per signature; it does not silence a
  // signature. Closing an incident ends its grouping, so a later recurrence
  // opens a new incident. Only an explicit signature suppression keeps
  // absorbing occurrences into a closed incident. A Bug Reporter receipt
  // keeps its own incident, which reopens through its own path.
  const groupable = (incident: Incident) => context.odinReceiptId !== undefined
    || (resolvePrimaryIncident(data, incident) ?? incident).state !== "closed";
  // Aliased fingerprints route to the primary of a merged cluster; a
  // fingerprint carried by both a linked duplicate and its primary's
  // alias list prefers the primary so future occurrences accrue there.
  const matches = data.incidents.filter((incident) =>
    incident.organizationId === error.organizationId
    && (incident.fingerprint === fingerprint
      || incident.fingerprintAliases?.includes(fingerprint)));
  const openMatches = matches.filter(groupable);
  const matched = openMatches.find((incident) => !incident.duplicateOfIncidentId)
    ?? openMatches[0];
  const legacyMatch = matched || context.odinReceiptId
    ? undefined
    : data.incidents.find((incident) =>
        incident.organizationId === error.organizationId
        && !hasOdinReportIdentity(incident)
        && groupable(incident)
        && fingerprintError({ ...incident.error, organizationId: incident.organizationId }) === fingerprint);
  if (legacyMatch) {
    // Re-normalizing a legacy fingerprint must migrate the cluster
    // metadata keyed by the old value, or a later separation would
    // remove the wrong alias/variant.
    const previousFingerprint = legacyMatch.fingerprint;
    legacyMatch.fingerprint = fingerprint;
    if (legacyMatch.duplicateOfIncidentId) {
      const clusterPrimary = resolvePrimaryIncident(data, legacyMatch);
      if (clusterPrimary && clusterPrimary.id !== legacyMatch.id) {
        migrateClusterFingerprint(
          clusterPrimary,
          previousFingerprint,
          fingerprint,
        );
      }
    }
  }
  const suppressionMatch = context.odinReceiptId ? undefined : findActiveEventSignatureSuppression(
    data.incidents.filter((incident) => !hasOdinReportIdentity(incident)),
    error,
  );
  let existing = suppressionMatch?.incident ?? matched ?? legacyMatch;
  if (existing?.duplicateOfIncidentId) {
    existing = resolvePrimaryIncident(data, existing) ?? existing;
  }
  const now = new Date().toISOString();

  if (existing) {
    existing.occurrences += 1;
    if (existing.fingerprint !== fingerprint) {
      const variant = existing.variants?.find((candidate) =>
        candidate.fingerprint === fingerprint);
      if (variant) {
        variant.occurrences += 1;
        if (error.occurredAt > variant.lastSeenAt) {
          variant.lastSeenAt = error.occurredAt;
        }
      }
    }
    if (
      Date.parse(error.occurredAt) > Date.parse(existing.lastSeenAt)
    ) {
      existing.lastSeenAt = error.occurredAt;
    }
    existing.recurrence = advanceRecurrence(existing.recurrence, error.occurredAt, recurrenceWindowMinutes);
    if (suppressionMatch) {
      return recordSuppressedOccurrence(
        existing,
        suppressionMatch.suppression,
        error,
        now,
      );
    }
    existing.severity = strongerSeverity(existing.severity, error.severity);
    if (existing.priority) existing.priority = computePriority(existing);
    existing.timeline.unshift({ id: randomUUID(), at: now, kind: "deduplicated", label: `Occurrence ${existing.occurrences} grouped`, detail: `${error.source} · ${error.service}` });
    existing.timeline = existing.timeline.slice(0, 60);
    if (existing.state === "closed") {
      return { incident: existing, created: false };
    }
    const triageTask = isEnvironmentEligible(error.environment)
      ? createTriageTask(existing, error, shouldIncludeMini(data, existing))
      : undefined;
    if (triageTask) {
      assertTenantQuota(
        "pendingTriage",
        currentPendingTriageCount
          ?? pendingTriageCount(data, error.organizationId),
        1,
        maximumPendingTriage,
      );
      if (triagePolicy.semanticClustering && needsDuplicateClassification(existing)) {
        triageTask.duplicateCandidates = selectDuplicateCandidates(data, existing, error);
      }
      data.triageTasks.push(triageTask);
    }
    return { incident: existing, created: false, triageTask };
  }

  const closedPredecessor = matches
    .map((incident) => resolvePrimaryIncident(data, incident) ?? incident)
    .filter((incident) => incident.state === "closed")
    .sort((left, right) => right.lastSeenAt.localeCompare(left.lastSeenAt))[0];
  const recommendationMode = jevMode();
  const incident: Incident = {
    id: `inc_${randomUUID()}`,
    organizationId: error.organizationId,
    correlationId: context.correlationId,
    traceId: context.traceId,
    fingerprint,
    state: "open",
    status: "new",
    severity: error.severity,
    title: incidentTitle(error),
    error,
    occurrences: 1,
    firstSeenAt: error.occurredAt,
    lastSeenAt: error.occurredAt,
    timeline: [
      ...(closedPredecessor ? [{ id: randomUUID(), at: now, kind: "observed" as const, label: "Recurrence of a closed incident", detail: closedPredecessor.id }] : []),
      { id: randomUUID(), at: now, kind: "observed", label: "Incident opened", detail: `${error.source} · ${error.environment}` },
    ],
    recurrence: {
      durationMinutes: recurrenceWindowMinutes,
      startedAt: error.occurredAt,
      lastOccurrenceAt: error.occurredAt,
      occurrences: 1,
      recentOccurrences: [error.occurredAt],
    },
    triage: isEnvironmentEligible(error.environment) ? { state: "pending" } : undefined,
    ...(recommendationMode !== "off" ? { jevAssessments: [{
      id: `jev_${randomUUID()}`,
      source: "automatic",
      rubricVersion: 2,
      mode: recommendationMode,
      status: "pending",
      createdAt: now,
      updatedAt: now,
      attempts: 0,
    }] } : {}),
  };
  data.incidents.unshift(incident);
  const triageTask = isEnvironmentEligible(error.environment)
    ? createTriageTask(incident, error, true)
    : undefined;
  if (triageTask) {
    assertTenantQuota(
      "pendingTriage",
      currentPendingTriageCount
        ?? pendingTriageCount(data, error.organizationId),
      1,
      maximumPendingTriage,
    );
    if (triagePolicy.semanticClustering) {
      triageTask.duplicateCandidates = selectDuplicateCandidates(data, incident, error);
    }
    data.triageTasks.push(triageTask);
  }
  return { incident, created: true, triageTask };
}

function pendingTriageCount(
  data: BrokerData,
  organizationId: string,
): number {
  return data.triageTasks.filter((task) =>
    task.organizationId === organizationId
    && (task.state === "queued" || task.state === "claimed")).length;
}

function shouldIncludeMini(data: BrokerData, incident: Incident): boolean {
  if (incident.triage?.mini) return false;
  return !data.triageTasks.some(
    (task) =>
      task.incidentId === incident.id
      && task.includeMini
      && (task.state === "queued" || task.state === "claimed"),
  );
}

export function advanceRecurrence(
  current: Incident["recurrence"],
  occurredAt: string,
  durationMinutes: number,
): NonNullable<Incident["recurrence"]> {
  if (!current) {
    return {
      durationMinutes,
      startedAt: occurredAt,
      lastOccurrenceAt: occurredAt,
      occurrences: 1,
      recentOccurrences: [occurredAt],
    };
  }
  const known = current.recentOccurrences?.length
    ? current.recentOccurrences
    : current.occurrences > 1
      ? [current.startedAt, current.lastOccurrenceAt]
      : [current.lastOccurrenceAt];
  const candidateTimes = [...known, occurredAt]
    .map((value) => ({ value, time: Date.parse(value) }))
    .filter((value) => Number.isFinite(value.time));
  const anchor = Math.max(...candidateTimes.map((value) => value.time));
  const cutoff = anchor - durationMinutes * 60_000;
  const recent = candidateTimes
    .filter((value) => value.time >= cutoff && value.time <= anchor)
    .sort((left, right) => left.time - right.time)
    .slice(-32)
    .map((value) => value.value);
  const startedAt = recent[0] ?? occurredAt;
  const lastOccurrenceAt = recent.at(-1) ?? occurredAt;
  const qualifiedAt = current.qualifiedAt
    ?? (recent.length >= 2 ? lastOccurrenceAt : undefined);
  return {
    durationMinutes,
    startedAt,
    lastOccurrenceAt,
    occurrences: Math.max(1, recent.length),
    qualifiedAt,
    recentOccurrences: recent,
  };
}

export function computePriority(incident: Incident): IncidentPriority {
  const severity = incident.triage?.mini?.severity ?? incident.severity;
  const severityScore = severity === "critical" ? 60 : severity === "error" ? 35 : 15;
  const recurrenceScore = Math.min(30, Math.max(0, (incident.recurrence?.occurrences ?? 1) - 1) * 10);
  const impact = incident.triage?.mini?.userImpact ?? "unknown";
  const impactScore = impact === "high" ? 30 : impact === "moderate" ? 20 : impact === "low" ? 10 : impact === "unknown" ? 5 : 0;
  const recovery = incident.triage?.mini?.recovery;
  const recoveryAdjustment = recovery === "suppressed" || recovery === "recovered" ? -20 : 0;
  const fatalAdjustment = incident.triage?.nano?.classification === "fatal" || incident.triage?.nano?.classification === "crash-like" ? 50 : 0;
  const emailCategoryScore = incident.origin === "email" && incident.email
    ? emailCategoryPriority(incident.email.category) * 10
    : 0;
  return {
    ...(incident.priority?.manual ? { manual: incident.priority.manual } : {}),
    computed: Math.max(1, severityScore + recurrenceScore + impactScore + recoveryAdjustment + fatalAdjustment + emailCategoryScore),
    severityScore,
    recurrenceScore,
    impactScore,
  };
}

export function strongerSeverity(
  current: Incident["severity"],
  candidate: Incident["severity"],
): Incident["severity"] {
  const rank = { warning: 0, error: 1, critical: 2 } as const;
  return rank[candidate] > rank[current] ? candidate : current;
}

export function triageSummary(result: TriageTaskResult): string {
  const nano = `${result.nano.classification} (${Math.round(result.nano.confidence * 100)}%)`;
  if (!result.mini) return nano;
  return `${nano} · ${result.mini.severity} · ${result.mini.recovery} · ${result.mini.userImpact} impact`;
}

export function strongestNanoClassification(
  current: NanoClassificationResult | undefined,
  candidate: NanoClassificationResult,
): NanoClassificationResult {
  if (!current) return candidate;
  const rank = {
    "non-fatal": 0,
    uncertain: 1,
    "crash-like": 2,
    fatal: 3,
  } as const;
  const currentRank = rank[current.classification];
  const candidateRank = rank[candidate.classification];
  if (candidateRank > currentRank) return candidate;
  if (candidateRank < currentRank) return current;
  return candidate.confidence > current.confidence ? candidate : current;
}

export function isEnvironmentEligible(environment: string): boolean {
  return ["production", "prod", "staging", "stage"].includes(environment.trim().toLowerCase());
}

export function compareJobs(left: InvestigationJob, right: InvestigationJob): number {
  const leftManual = left.priority?.manual;
  const rightManual = right.priority?.manual;
  if (leftManual !== undefined || rightManual !== undefined) {
    if (leftManual === undefined) return 1;
    if (rightManual === undefined) return -1;
    if (leftManual !== rightManual) return rightManual - leftManual;
  }
  const computed = (right.priority?.computed ?? 1) - (left.priority?.computed ?? 1);
  return computed || left.createdAt.localeCompare(right.createdAt);
}

export function compareIncidentPriority(left: Incident, right: Incident): number {
  const leftManual = left.priority?.manual;
  const rightManual = right.priority?.manual;
  if (leftManual !== undefined || rightManual !== undefined) {
    if (leftManual === undefined) return 1;
    if (rightManual === undefined) return -1;
    if (leftManual !== rightManual) return rightManual - leftManual;
  }
  const computed =
    (right.priority?.computed ?? 0) - (left.priority?.computed ?? 0);
  if (computed) return computed;
  return left.firstSeenAt.localeCompare(right.firstSeenAt);
}

export function normalizeBinding(value: string): string {
  return win32.isAbsolute(value)
    ? win32.normalize(value).replace(/\\/g, "/").toLowerCase()
    : value;
}
