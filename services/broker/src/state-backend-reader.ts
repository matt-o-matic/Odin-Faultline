import type { PoolClient } from "pg";
import type { StateLockCollection, StateReadScope } from "./state-backend-types.js";

const collectionTables: Record<StateLockCollection, string> = {
  incidents: "faultline_incidents",
  triageTasks: "faultline_triage_tasks",
  approvals: "faultline_approvals",
  agents: "faultline_agents",
  observedStates: "faultline_observed_states",
  agentSessions: "faultline_agent_sessions",
  enrollmentTokens: "faultline_enrollment_tokens",
  jobs: "faultline_jobs",
  commands: "faultline_commands",
  commandAttempts: "faultline_command_attempts",
  mutationReceipts: "faultline_mutation_receipts",
  repositoryDesiredStates: "faultline_desired_states",
  eventReceipts: "faultline_event_receipts",
  audits: "faultline_audits",
  artifacts: "faultline_artifacts",
  artifactDeletionJobs: "faultline_artifact_deletion_jobs",
  accessTokens: "faultline_access_tokens",
  usedAgentNonces: "faultline_agent_nonces",
  devices: "faultline_devices",
  deviceEndpoints: "faultline_device_endpoints",
  pairingKeys: "faultline_pairing_keys",
  enrollmentTransactions: "faultline_enrollment_transactions",
  decommissionRequests: "faultline_decommission_requests",
  deviceReleaseStates: "faultline_device_release_states",
  tenantMemberships: "faultline_tenant_memberships",
  oidcAuthorizationTransactions: "faultline_oidc_authorizations",
  portalSessions: "faultline_portal_sessions",
  mobileDevices: "faultline_mobile_devices",
  t3SessionRecords: "faultline_t3_session_records",
  t3SyncDemands: "faultline_t3_sync_demands",
  emailAccountStates: "faultline_email_account_states",
  emailCredentials: "faultline_email_credentials",
  emailDeliveryReceipts: "faultline_email_delivery_receipts",
  emailAttachments: "faultline_email_attachments",
  emailConversations: "faultline_email_conversations",
  emailIntakes: "faultline_email_intakes",
  emailReprocessJobs: "faultline_email_reprocess_jobs",
  odinSources: "faultline_odin_sources",
  odinReceipts: "faultline_odin_receipts",
  azureDevOpsCredentials: "faultline_azure_devops_credentials",
  azureDevOpsSourceStates: "faultline_azure_devops_source_states",
  azureDevOpsIntakes: "faultline_azure_devops_intakes",
  azureDevOpsWorkItemLinks: "faultline_azure_devops_work_item_links",
};

export function readScopeIds(
  scope?: StateReadScope,
): ReadonlyMap<string, ReadonlySet<string>> | undefined {
  if (!scope?.organizationId || !scope.ids) return undefined;
  return new Map(Object.entries(scope.ids).map(([collection, ids]) => [collection, new Set(ids)]));
}

export async function readNormalizedDocument(
  client: Pick<PoolClient, "query">,
  organizationId?: string,
  selectedCollections?: readonly StateLockCollection[],
  restrictedIds?: ReadonlyMap<string, ReadonlySet<string>>,
  desiredStateRevisionIds?: readonly string[],
): Promise<unknown> {
  if (selectedCollections) {
    const document: Record<string, unknown> = { schemaVersion: 13 };
    for (const collection of selectedCollections) {
      if (collection === "repositoryDesiredStates" && organizationId && desiredStateRevisionIds !== undefined) {
        const revisions = await client.query<{ document: Record<string, unknown> }>(`
          SELECT document FROM faultline_desired_states
          WHERE organization_id = $1 AND (
            id = (SELECT id FROM faultline_desired_states WHERE organization_id = $1
                  ORDER BY updated_at DESC, id DESC LIMIT 1)
            OR id = ANY($2::text[])
          )
        `, [organizationId, desiredStateRevisionIds]);
        document[collection] = revisions.rows.map(row => row.document);
        continue;
      }
      document[collection] = await documents(
        client,
        collectionTables[collection],
        organizationId,
        restrictedIds?.get(collection),
      );
    }
    return document;
  }
  const collections: Array<Array<Record<string, unknown>>> = [];
  for (const table of [
    "faultline_incidents",
    "faultline_jobs",
    "faultline_triage_tasks",
    "faultline_agents",
    "faultline_observed_states",
    "faultline_agent_sessions",
    "faultline_tenant_memberships",
    "faultline_oidc_authorizations",
    "faultline_portal_sessions",
    "faultline_commands",
    "faultline_approvals",
    "faultline_artifacts",
    "faultline_artifact_deletion_jobs",
    "faultline_audits",
    "faultline_desired_states",
    "faultline_event_receipts",
    "faultline_mobile_devices",
    "faultline_mutation_receipts",
    "faultline_enrollment_tokens",
    "faultline_access_tokens",
    "faultline_agent_nonces",
    "faultline_command_attempts",
    "faultline_devices",
    "faultline_device_endpoints",
    "faultline_pairing_keys",
    "faultline_enrollment_transactions",
    "faultline_decommission_requests",
    "faultline_device_release_states",
    "faultline_t3_session_records",
    "faultline_t3_sync_demands",
    "faultline_email_account_states",
    "faultline_email_credentials",
    "faultline_email_delivery_receipts",
    "faultline_email_attachments",
    "faultline_email_conversations",
    "faultline_email_intakes",
    "faultline_email_reprocess_jobs",
    "faultline_azure_devops_credentials",
    "faultline_azure_devops_source_states",
    "faultline_azure_devops_intakes",
    "faultline_azure_devops_work_item_links",
    "faultline_odin_sources",
    "faultline_odin_receipts",
  ]) {
    collections.push(await documents(client, table, organizationId));
  }
  const [
    incidents,
    jobs,
    triageTasks,
    agents,
    observedStates,
    agentSessions,
    tenantMemberships,
    oidcAuthorizationTransactions,
    portalSessions,
    commands,
    approvals,
    artifacts,
    artifactDeletionJobs,
    audits,
    repositoryDesiredStates,
    eventReceipts,
    mobileDevices,
    mutationReceipts,
    enrollmentTokens,
    accessTokens,
    usedAgentNonces,
    commandAttempts,
    devices,
    deviceEndpoints,
    pairingKeys,
    enrollmentTransactions,
    decommissionRequests,
    deviceReleaseStates,
    t3SessionRecords,
    t3SyncDemands,
    emailAccountStates,
    emailCredentials,
    emailDeliveryReceipts,
    emailAttachments,
    emailConversations,
    emailIntakes,
    emailReprocessJobs,
    azureDevOpsCredentials,
    azureDevOpsSourceStates,
    azureDevOpsIntakes,
    azureDevOpsWorkItemLinks,
    odinSources, odinReceipts,
  ] = collections;
  return {
    schemaVersion: 13,
    incidents,
    jobs,
    triageTasks,
    agents,
    observedStates,
    agentSessions,
    tenantMemberships,
    oidcAuthorizationTransactions,
    portalSessions,
    enrollmentTokens,
    accessTokens,
    usedAgentNonces,
    commands,
    commandAttempts,
    approvals,
    artifacts,
    artifactDeletionJobs,
    audits,
    repositoryDesiredStates,
    eventReceipts,
    mobileDevices,
    mutationReceipts,
    devices,
    deviceEndpoints,
    pairingKeys,
    enrollmentTransactions,
    decommissionRequests,
    deviceReleaseStates,
    t3SessionRecords,
    t3SyncDemands,
    emailAccountStates,
    emailCredentials,
    emailDeliveryReceipts,
    emailAttachments,
    emailConversations,
    emailIntakes,
    emailReprocessJobs,
    azureDevOpsCredentials,
    azureDevOpsSourceStates,
    azureDevOpsIntakes,
    azureDevOpsWorkItemLinks,
    odinSources, odinReceipts,
  };
}

async function documents(
  client: Pick<PoolClient, "query">,
  table: string,
  organizationId?: string,
  ids?: ReadonlySet<string>,
): Promise<Array<Record<string, unknown>>> {
  const result = organizationId && ids
    ? await client.query<{ document: Record<string, unknown> }>(
        `SELECT document FROM ${table}
         WHERE organization_id = $1 AND id = ANY($2::text[])`,
        [organizationId, [...ids]],
      )
    : organizationId
    ? await client.query<{ document: Record<string, unknown> }>(
        `SELECT document FROM ${table} WHERE organization_id = $1`,
        [organizationId],
      )
    : await client.query<{ document: Record<string, unknown> }>(
        `SELECT document FROM ${table}`,
      );
  return result.rows.map((row) => row.document);
}
