import { isDeepStrictEqual } from "node:util";
import { retainPostgresRunActivity } from "./state-backend-run-activity.js";
import { projectOutboxPayload } from "./outbox-events.js";
import { EMAIL_ENTITY_COLLECTIONS } from "./state-backend-email-schema.js";
import { AZURE_DEVOPS_ENTITY_COLLECTIONS } from "./state-backend-azure-devops-schema.js";
import { assertTenantDocument } from "./state-backend-tenant-document.js";
import { deleteMissing, type SqlClient } from "./state-backend-transaction-scope.js";

const ENTITY_COLLECTIONS = [
  { property: "odinSources", table: "faultline_odin_sources", id: (item: any) => item.id, updated: (item: any) => item.updatedAt, publish: false },
  { property: "odinReceipts", table: "faultline_odin_receipts", id: (item: any) => item.id, updated: (item: any) => item.updatedAt, publish: false },
  { property: "incidents", table: "faultline_incidents", id: (item: any) => item.id, updated: (item: any) => item.updatedAt ?? item.lastSeenAt ?? item.firstSeenAt },
  { property: "jobs", table: "faultline_jobs", id: (item: any) => item.id, updated: (item: any) => item.updatedAt ?? item.createdAt },
  { property: "triageTasks", table: "faultline_triage_tasks", id: (item: any) => item.id, updated: (item: any) => item.updatedAt ?? item.createdAt },
  { property: "agents", table: "faultline_agents", id: (item: any) => item.id, updated: (item: any) => item.lastHeartbeatAt ?? item.enrolledAt },
  { property: "observedStates", table: "faultline_observed_states", id: (item: any) => item.agentId, updated: (item: any) => item.observedAt },
  { property: "agentSessions", table: "faultline_agent_sessions", id: (item: any) => item.sessionId, updated: (item: any) => item.closedAt ?? item.lastHeartbeatAt ?? item.openedAt },
  { property: "tenantMemberships", table: "faultline_tenant_memberships", id: (item: any) => item.membershipId, updated: (item: any) => item.updatedAt, publish: false },
  { property: "oidcAuthorizationTransactions", table: "faultline_oidc_authorizations", id: (item: any) => item.authorizationId, updated: (item: any) => item.consumedAt ?? item.createdAt, publish: false },
  { property: "portalSessions", table: "faultline_portal_sessions", id: (item: any) => item.sessionId, updated: (item: any) => item.revokedAt ?? item.lastSeenAt ?? item.createdAt, publish: false },
  { property: "commands", table: "faultline_commands", id: (item: any) => item.envelope?.commandId, updated: (item: any) => item.updatedAt },
  { property: "approvals", table: "faultline_approvals", id: (item: any) => item.id, updated: (item: any) => item.decidedAt ?? item.requestedAt },
  { property: "repositoryDesiredStates", table: "faultline_desired_states", id: (item: any) => item.revisionId, updated: (item: any) => item.authoredAt },
  { property: "devices", table: "faultline_devices", id: (item: any) => item.deviceId, updated: (item: any) => item.lastSeenAt ?? item.enrolledAt },
  { property: "deviceEndpoints", table: "faultline_device_endpoints", id: (item: any) => item.endpointId, updated: (item: any) => item.lastSeenAt },
  { property: "pairingKeys", table: "faultline_pairing_keys", id: (item: any) => item.pairingKeyId, updated: (item: any) => item.consumedAt ?? item.revokedAt ?? item.createdAt },
  { property: "enrollmentTransactions", table: "faultline_enrollment_transactions", id: (item: any) => item.enrollmentTransactionId, updated: (item: any) => item.completedAt ?? item.cancelledAt ?? item.lastRenewedAt },
  { property: "decommissionRequests", table: "faultline_decommission_requests", id: (item: any) => item.decommissionRequestId, updated: (item: any) => item.updatedAt },
  { property: "deviceReleaseStates", table: "faultline_device_release_states", id: (item: any) => item.deviceId, updated: (item: any) => item.completedAt ?? item.startedAt ?? item.requestedAt },
  { property: "artifactDeletionJobs", table: "faultline_artifact_deletion_jobs", id: (item: any) => item.id, updated: (item: any) => item.updatedAt },
  { property: "t3SessionRecords", table: "faultline_t3_session_records", id: (item: any) => String(item.jobId) + ":" + String(item.session?.sessionId), updated: (item: any) => item.updatedAt },
  { property: "t3SyncDemands", table: "faultline_t3_sync_demands", id: (item: any) => item.runId, updated: (item: any) => item.updatedAt, publish: false },
  ...EMAIL_ENTITY_COLLECTIONS,
  ...AZURE_DEVOPS_ENTITY_COLLECTIONS,
] as const;

export const TENANT_TABLES = [
  "faultline_run_activity",
  ...ENTITY_COLLECTIONS.map((collection) => collection.table),
  "faultline_audits", "faultline_artifacts", "faultline_mobile_devices", "faultline_outbox",
  "faultline_event_receipts",
  "faultline_command_attempts",
  "faultline_mutation_receipts",
  "faultline_enrollment_tokens",
  "faultline_access_tokens",
  "faultline_agent_nonces",
  "faultline_t3_session_records",
  "faultline_t3_sync_demands",
];

export async function syncNormalizedTables(
  client: SqlClient,
  document: unknown,
  organizationId?: string,
  previousDocument?: unknown,
  selectedCollections?: ReadonlySet<string>,
  appendOnlyCollections: ReadonlySet<string> = new Set(),
  restrictedIds?: ReadonlyMap<string, ReadonlySet<string>>,
): Promise<void> {
  const root = record(document);
  const previous = previousDocument === undefined
    ? undefined
    : record(previousDocument);
  if (organizationId) assertTenantDocument(root, organizationId);
  for (const collection of ENTITY_COLLECTIONS) {
    if (selectedCollections && !selectedCollections.has(collection.property)) continue;
    const ids = restrictedIds?.get(collection.property);
    const values = filterRestricted(array(root[collection.property]), ids, collection.id);
    const previousValues = filterRestricted(array(previous?.[collection.property]), ids, collection.id);
    if (previous !== undefined && isDeepStrictEqual(previousValues, values)) continue;
    const previousByKey = previous === undefined
      ? undefined
      : new Map(previousValues.map((item) => [
          `${string(item.organizationId) ?? ""}:${string(collection.id(item)) ?? ""}`,
          item,
        ]));
    const keys: Array<[string, string]> = [];
    const currentKeys = new Set<string>();
    for (const item of values) {
      const organizationId = string(item.organizationId);
      const id = string(collection.id(item));
      if (!organizationId || !id) continue;
      keys.push([organizationId, id]);
      const key = `${organizationId}:${id}`;
      currentKeys.add(key);
      if (isDeepStrictEqual(previousByKey?.get(key), item)) {
        continue;
      }
      await client.query(
        `INSERT INTO ${collection.table} (organization_id, id, document, updated_at) VALUES ($1, $2, $3::jsonb, $4::timestamptz)
         ON CONFLICT (organization_id, id) DO UPDATE SET document = EXCLUDED.document, updated_at = EXCLUDED.updated_at
         WHERE ${collection.table}.document IS DISTINCT FROM EXCLUDED.document
            OR ${collection.table}.updated_at IS DISTINCT FROM EXCLUDED.updated_at`,
        [organizationId, id, JSON.stringify(item), collection.updated(item) ?? new Date().toISOString()],
      );
      if (collection.property === "jobs") await retainPostgresRunActivity(client, item, previousByKey?.get(key));
    }
    const hasDeletion = previous === undefined || previousValues.some((item) =>
      !currentKeys.has(
        `${string(item.organizationId) ?? ""}:${string(collection.id(item)) ?? ""}`,
      ));
    if (hasDeletion) {
      await deleteMissing(client, collection.table, keys, organizationId, ids);
    }
  }

  if (
    (!selectedCollections || selectedCollections.has("audits"))
    && collectionChanged(previous, "audits", array(root.audits))
  ) {
    const previousAuditKeys = previous === undefined
      ? undefined
      : new Set(array(previous.audits).map((item) =>
        `${string(item.organizationId) ?? ""}:${string(item.id) ?? ""}`));
    const auditKeys: Array<[string, string]> = [];
    for (const item of array(root.audits)) {
      const organizationId = string(item.organizationId); const id = string(item.id);
      if (organizationId && id) {
        auditKeys.push([organizationId, id]);
        if (previousAuditKeys?.has(`${organizationId}:${id}`)) continue;
        await client.query(
          `INSERT INTO faultline_audits (organization_id, id, document, created_at) VALUES ($1, $2, $3::jsonb, $4::timestamptz) ON CONFLICT DO NOTHING`,
          [organizationId, id, JSON.stringify(item), item.at ?? new Date().toISOString()],
        );
      }
    }
    if (!appendOnlyCollections.has("audits")) {
      await deleteMissing(client, "faultline_audits", auditKeys, organizationId);
    }
  }
  if (
    (!selectedCollections || selectedCollections.has("artifacts"))
    && collectionChanged(previous, "artifacts", array(root.artifacts))
  ) {
    const ids = restrictedIds?.get("artifacts");
    const values = filterRestricted(array(root.artifacts), ids, (item) => item.id);
    const previousValues = filterRestricted(array(previous?.artifacts), ids, (item) => item.id);
    const previousByKey = previous === undefined
      ? undefined
      : new Map(previousValues.map((item) => [
          `${string(item.organizationId) ?? ""}:${string(item.id) ?? ""}`,
          item,
        ]));
    const artifactKeys: Array<[string, string]> = [];
    for (const item of values) {
      const organizationId = string(item.organizationId); const id = string(item.id);
      if (!organizationId || !id || !item.expiresAt) continue;
      artifactKeys.push([organizationId, id]);
      if (isDeepStrictEqual(previousByKey?.get(`${organizationId}:${id}`), item)) continue;
      await client.query(
        `INSERT INTO faultline_artifacts (organization_id, id, document, expires_at) VALUES ($1, $2, $3::jsonb, $4::timestamptz)
         ON CONFLICT (organization_id, id) DO UPDATE SET document = EXCLUDED.document, expires_at = EXCLUDED.expires_at
         WHERE faultline_artifacts.document IS DISTINCT FROM EXCLUDED.document
            OR faultline_artifacts.expires_at IS DISTINCT FROM EXCLUDED.expires_at`,
        [organizationId, id, JSON.stringify(item), item.expiresAt],
      );
    }
    if (previous === undefined) {
      await deleteMissing(client, "faultline_artifacts", artifactKeys, organizationId, ids);
    } else {
      const retained = new Set(artifactKeys.map(([tenant, id]) => `${tenant}:${id}`));
      const removed = previousValues.filter((item) =>
        !retained.has(`${item.organizationId}:${item.id}`));
      if (removed.length) {
        await client.query(
          `DELETE FROM faultline_artifacts
           WHERE (organization_id, id) IN (
             SELECT * FROM unnest($1::text[], $2::text[])
           )`,
          [removed.map((item) => item.organizationId), removed.map((item) => item.id)],
        );
      }
    }
  }

  const simpleCollections = [
    ["mobileDevices", "faultline_mobile_devices", (item: any) => item.id, (item: any) => item.lastSeenAt ?? item.registeredAt],
    ["eventReceipts", "faultline_event_receipts", (item: any) => item.deliveryId, (item: any) => item.receivedAt],
    ["commandAttempts", "faultline_command_attempts", (item: any) => `${item.commandId}:${item.attempt}:${item.state}:${item.updatedAt}`, (item: any) => item.updatedAt],
    ["mutationReceipts", "faultline_mutation_receipts", (item: any) => item.key, (item: any) => item.completedAt ?? item.createdAt],
    ["enrollmentTokens", "faultline_enrollment_tokens", (item: any) => item.id, (item: any) => item.usedAt ?? item.createdAt],
    ["accessTokens", "faultline_access_tokens", (item: any) => `${item.agentId}:${item.tokenHash}`, (item: any) => item.createdAt],
    ["usedAgentNonces", "faultline_agent_nonces", (item: any) => `${item.agentId}:${item.nonceHash}`, (item: any) => item.usedAt],
  ] as const;
  for (const [property, table, identify, updated] of simpleCollections) {
    if (selectedCollections && !selectedCollections.has(property)) continue;
    const ids = restrictedIds?.get(property);
    const values = filterRestricted(array(root[property]), ids, identify);
    const previousValues = filterRestricted(array(previous?.[property]), ids, identify);
    if (previous !== undefined && isDeepStrictEqual(previousValues, values)) continue;
    await syncSimpleCollection(
      client,
      table,
      values,
      identify,
      updated,
      organizationId,
      appendOnlyCollections.has(property),
      ids,
    );
  }
}

function collectionChanged(
  previous: Record<string, any> | undefined,
  property: string,
  values: Array<Record<string, any>>,
): boolean {
  return previous === undefined
    || !isDeepStrictEqual(array(previous[property]), values);
}

async function syncSimpleCollection(
  client: SqlClient,
  table: string,
  values: Array<Record<string, any>>,
  identify: (item: Record<string, any>) => unknown,
  updated: (item: Record<string, any>) => unknown,
  organizationId?: string,
  appendOnly = false,
  restrictedIds?: ReadonlySet<string>,
): Promise<void> {
  const keys: Array<[string, string]> = [];
  for (const item of values) {
    const organizationId = string(item.organizationId); const id = string(identify(item));
    if (!organizationId || !id) continue;
    keys.push([organizationId, id]);
    await client.query(
      `INSERT INTO ${table} (organization_id, id, document, updated_at) VALUES ($1, $2, $3::jsonb, $4::timestamptz)
       ON CONFLICT (organization_id, id) DO UPDATE SET document = EXCLUDED.document, updated_at = EXCLUDED.updated_at
       WHERE ${table}.document IS DISTINCT FROM EXCLUDED.document
          OR ${table}.updated_at IS DISTINCT FROM EXCLUDED.updated_at`,
      [organizationId, id, JSON.stringify(item), updated(item) ?? new Date().toISOString()],
    );
  }
  if (!appendOnly) await deleteMissing(client, table, keys, organizationId, restrictedIds);
}

function filterRestricted(
  values: Array<Record<string, any>>,
  restrictedIds: ReadonlySet<string> | undefined,
  identify: (item: Record<string, any>) => unknown,
): Array<Record<string, any>> {
  if (!restrictedIds) return values;
  return values.filter((item) => restrictedIds.has(String(identify(item))));
}

export async function appendOutboxChanges(
  client: SqlClient,
  before: unknown,
  after: unknown,
  instanceId: string,
  selectedCollections?: ReadonlySet<string>,
  restrictedIds?: ReadonlyMap<string, ReadonlySet<string>>,
): Promise<void> {
  const previous = record(before); const next = record(after);
  for (const collection of ENTITY_COLLECTIONS) {
    if (selectedCollections && !selectedCollections.has(collection.property)) continue;
    if ("publish" in collection && collection.publish === false) continue;
    const ids = restrictedIds?.get(collection.property);
    const oldById = new Map(filterRestricted(array(previous[collection.property]), ids, collection.id).map((item) => [
      `${item.organizationId}:${collection.id(item)}`,
      item,
    ]));
    const retainedIds = new Set<string>();
    for (const item of filterRestricted(array(next[collection.property]), ids, collection.id)) {
      const organizationId = string(item.organizationId); const id = string(collection.id(item));
      if (!organizationId || !id) continue;
      const key = `${organizationId}:${id}`;
      retainedIds.add(key);
      const prior = oldById.get(key);
      if (prior && storesIdentically(prior, item)) continue;
      await insertOutboxEvent(
        client,
        organizationId,
        `${collection.property}.${prior === undefined ? "created" : "changed"}`,
        id,
        projectOutboxPayload(item),
        instanceId,
      );
    }
    for (const [key, prior] of oldById) {
      if (retainedIds.has(key)) continue;
      const organizationId = string(prior.organizationId);
      const id = string(collection.id(prior));
      if (!organizationId || !id) continue;
      await insertOutboxEvent(
        client,
        organizationId,
        `${collection.property}.deleted`,
        id,
        { ...projectOutboxPayload(prior), removed: true },
        instanceId,
      );
    }
  }
}

/**
 * A property set to undefined is absent from the stored JSON, so it is not a
 * change. Mutations such as `incident.pullRequestUrl = update.pullRequestUrl
 * ?? incident.pullRequestUrl` add such properties on every run progress
 * report, and each one would otherwise publish a change nobody can observe.
 */
function storesIdentically(
  prior: Record<string, any>,
  item: Record<string, any>,
): boolean {
  return isDeepStrictEqual(prior, item)
    || JSON.stringify(prior) === JSON.stringify(item);
}

async function insertOutboxEvent(
  client: SqlClient,
  organizationId: string,
  topic: string,
  entityId: string,
  payload: Record<string, unknown>,
  instanceId: string,
): Promise<void> {
  const inserted = await client.query<{ sequence: string }>(
    "INSERT INTO faultline_outbox (organization_id, topic, entity_id, payload) VALUES ($1, $2, $3, $4::jsonb) RETURNING sequence",
    [organizationId, topic, entityId, JSON.stringify(payload)],
  );
  const sequence = inserted.rows[0]?.sequence;
  if (sequence) {
    await client.query(
      "SELECT pg_notify('faultline_outbox_events', $1)",
      [JSON.stringify({ instanceId, sequence })],
    );
  }
}

function record(value: unknown): Record<string, any> { return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, any> : {}; }
function array(value: unknown): Array<Record<string, any>> { return Array.isArray(value) ? value.filter((item) => typeof item === "object" && item !== null) : []; }
function string(value: unknown): string | undefined { return typeof value === "string" && value ? value : undefined; }
