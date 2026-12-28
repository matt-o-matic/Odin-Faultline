import type { BrokerData } from "./store-data.js";

export type RetentionTier = "detailed" | "high-level" | "split";

export interface RetentionCategoryRule {
  tier: RetentionTier;
  detailed?: string;
  highLevel?: string;
}

type RetainedCollection = Exclude<keyof BrokerData, "schemaVersion">;

/**
 * Normative category map for the in-process broker document. Keeping this
 * exhaustive makes a newly persisted collection fail typechecking until its
 * retention behavior is chosen deliberately.
 */
export const BROKER_RETENTION_MAP = {
  incidents: {
    tier: "split",
    detailed: "raw error text, stack, attributes, classifier result, and occurrence timeline detail",
    highLevel: "incident fingerprint, title, status, priority, counts, provider links, and summary timeline",
  },
  jobs: {
    tier: "split",
    detailed: "engine session references, manifest, verification output, provider audit detail, and duplicate candidates",
    highLevel: "investigation state, outcome, priority, promotion reason, and provider object references",
  },
  t3SessionRecords: {
    tier: "high-level",
    highLevel: "complete normalized T3 session lineage, route identity, cursor, status, and timestamps",
  },
  t3SyncDemands: {
    tier: "detailed",
    detailed: "short-lived run-page viewer demand and agent synchronization lease",
  },
  triageTasks: {
    tier: "detailed",
    detailed: "classifier inputs, outputs, leases, and attempts",
  },
  agents: {
    tier: "high-level",
    highLevel: "endpoint identity, lifecycle, capability, version, activation, and revocation history",
  },
  observedStates: {
    tier: "split",
    detailed: "source, checkout, repository, connection-error, engine-limit, and consumption snapshots",
    highLevel: "last applied configuration, health, capacity, update state, and credential protection",
  },
  agentSessions: {
    tier: "detailed",
    detailed: "broker-owned transport session, replacement, heartbeat, and close metadata",
  },
  enrollmentTokens: {
    tier: "detailed",
    detailed: "expired or consumed legacy enrollment-token validation records",
  },
  accessTokens: {
    tier: "detailed",
    detailed: "expired endpoint access-token validation records",
  },
  usedAgentNonces: {
    tier: "detailed",
    detailed: "replay-prevention nonce hashes after their acceptance window",
  },
  commands: {
    tier: "split",
    detailed: "command result payload and detailed message",
    highLevel: "requested action, target, lifecycle, requester, timestamps, and terminal outcome",
  },
  commandAttempts: {
    tier: "detailed",
    detailed: "per-attempt lease and failure detail",
  },
  approvals: {
    tier: "high-level",
    highLevel: "request, decision, actor, and timestamps",
  },
  artifacts: {
    tier: "detailed",
    detailed: "raw logs, events, engine streams, limits, consumption, diffs, patches, manifests, and verification objects",
  },
  artifactDeletionJobs: {
    tier: "split",
    detailed: "object key and retry lease until deletion succeeds",
    highLevel: "content-free deletion outcome tombstone",
  },
  audits: {
    tier: "high-level",
    highLevel: "all authentication, configuration, approval, lifecycle, and user-action audit events",
  },
  repositoryDesiredStates: {
    tier: "high-level",
    highLevel: "configuration revision history, always retaining the current revision",
  },
  eventReceipts: {
    tier: "detailed",
    detailed: "ingress delivery deduplication receipts",
  },
  mobileDevices: {
    tier: "high-level",
    highLevel: "active mobile registration and notification preference state",
  },
  mutationReceipts: {
    tier: "split",
    detailed: "replay response payload",
    highLevel: "idempotency key, operation, actor, state, timestamps, and status",
  },
  devices: {
    tier: "high-level",
    highLevel: "Device identity, assurance, replacement, release, decommission, and revocation tombstone",
  },
  deviceEndpoints: {
    tier: "high-level",
    highLevel: "role identity, credential metadata, capability, version, health, and lifecycle tombstone",
  },
  pairingKeys: {
    tier: "split",
    detailed: "secret hash and sealed redisplay material",
    highLevel: "pairing authorization lifecycle after sealed redisplay material is destroyed",
  },
  enrollmentTransactions: {
    tier: "split",
    detailed: "setup hashes, proof nonces, step failures, and installer detail",
    highLevel: "authorized roles, assurance, Device binding, terminal state, and lifecycle timestamps",
  },
  decommissionRequests: {
    tier: "high-level",
    highLevel: "force/drain request, cleanup choices, actor, outcome, and tombstone",
  },
  deviceReleaseStates: {
    tier: "high-level",
    highLevel: "desired/current/previous release, rollout ring, health, rollback, and outcome",
  },
  tenantMemberships: {
    tier: "high-level",
    highLevel: "tenant identity, role source, status, and authentication lifecycle",
  },
  oidcAuthorizationTransactions: {
    tier: "detailed",
    detailed: "single-use authorization hashes and consumed or expired callback state",
  },
  portalSessions: {
    tier: "high-level",
    highLevel: "opaque session hash, bounded lifetime, rotation, revocation, and logout lifecycle",
  },
  emailAccountStates: {
    tier: "high-level",
    highLevel: "mailbox identity, cursor health, poll timestamps, and bounded failure state",
  },
  emailCredentials: {
    tier: "detailed",
    detailed: "encrypted tenant-scoped mailbox credentials and verification metadata",
  },
  emailDeliveryReceipts: {
    tier: "detailed",
    detailed: "provider/RFC identity aliases and delivery dedupe status",
  },
  emailAttachments: {
    tier: "split",
    detailed: "quarantine, scan, decode, and bounded evidence metadata",
    highLevel: "clean attachment identity, hash, and retention outcome",
  },
  emailConversations: {
    tier: "split",
    detailed: "provider thread lineage, authored activity, and incident links",
    highLevel: "conversation identity, activity count, and linked incidents",
  },
  emailIntakes: {
    tier: "split",
    detailed: "normalized message, classifier evidence, issue spans, and bounded failures",
    highLevel: "sender, subject, disposition, issue/incident links, and classification summary",
  },
  emailReprocessJobs: {
    tier: "detailed",
    detailed: "bounded mailbox reprocessing request, progress counters, and terminal outcome",
  },
  azureDevOpsCredentials: {
    tier: "detailed",
    detailed: "encrypted tenant-scoped Azure DevOps credentials and verification metadata",
  },
  odinSources: { tier: "high-level", highLevel: "Odin project routing and hashed service credentials until disabled" },
  odinReceipts: { tier: "high-level", highLevel: "Report identity and incident link retained to prevent duplicate submissions" },
  azureDevOpsSourceStates: {
    tier: "high-level",
    highLevel: "project monitor cursor, lease, health, and bounded failure state",
  },
  azureDevOpsIntakes: {
    tier: "split",
    detailed: "work item routing decision, matched filter, and bounded failure detail",
    highLevel: "work item identity, project, incident link, and ingestion outcome",
  },
  azureDevOpsWorkItemLinks: {
    tier: "high-level",
    highLevel: "incident and Azure DevOps work item identity, revision, and synchronization state",
  },
} satisfies Record<RetainedCollection, RetentionCategoryRule>;
