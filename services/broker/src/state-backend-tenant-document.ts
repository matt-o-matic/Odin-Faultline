const TENANT_DOCUMENT_COLLECTIONS = [
  "odinSources",
  "odinReceipts",
  "incidents",
  "jobs",
  "triageTasks",
  "agents",
  "observedStates",
  "agentSessions",
  "tenantMemberships",
  "oidcAuthorizationTransactions",
  "portalSessions",
  "commands",
  "approvals",
  "repositoryDesiredStates",
  "devices",
  "deviceEndpoints",
  "pairingKeys",
  "enrollmentTransactions",
  "decommissionRequests",
  "deviceReleaseStates",
  "artifactDeletionJobs",
  "audits",
  "artifacts",
  "mobileDevices",
  "eventReceipts",
  "commandAttempts",
  "mutationReceipts",
  "enrollmentTokens",
  "accessTokens",
  "usedAgentNonces",
  "t3SessionRecords",
  "runActivityHistory",
  "t3SyncDemands",
  "emailAccountStates",
  "emailCredentials",
  "emailDeliveryReceipts",
  "emailAttachments",
  "emailConversations",
  "emailIntakes",
  "emailReprocessJobs",
  "azureDevOpsCredentials",
  "azureDevOpsSourceStates",
  "azureDevOpsIntakes",
  "azureDevOpsWorkItemLinks",
] as const;

export function filterTenantDocument(
  document: unknown,
  organizationId: string,
  collections?: readonly string[],
): unknown {
  const source = record(document);
  const filtered: Record<string, unknown> = { ...source };
  const selected = collections ? new Set(collections) : undefined;
  for (const property of TENANT_DOCUMENT_COLLECTIONS) {
    if (selected && !selected.has(property)) {
      delete filtered[property];
    } else {
      filtered[property] = array(source[property]).filter((item) =>
        item.organizationId === organizationId);
    }
  }
  return filtered;
}

export function projectDocumentCollections(
  document: unknown,
  collections: readonly string[],
): unknown {
  const source = record(document);
  const projected: Record<string, unknown> = {
    schemaVersion: source.schemaVersion,
  };
  for (const property of collections) projected[property] = source[property];
  return projected;
}

export function mergeTenantDocument(
  existing: unknown,
  tenantDocument: unknown,
  organizationId: string,
  collections?: readonly string[],
): unknown {
  const persisted = record(existing);
  const tenant = record(tenantDocument);
  assertTenantDocument(tenant, organizationId);
  const merged: Record<string, unknown> = {
    ...persisted,
    schemaVersion: tenant.schemaVersion ?? persisted.schemaVersion,
  };
  const selected = collections ? new Set(collections) : undefined;
  for (const property of TENANT_DOCUMENT_COLLECTIONS) {
    if (selected && !selected.has(property)) continue;
    merged[property] = array(persisted[property])
      .filter((item) => item.organizationId !== organizationId)
      .concat(array(tenant[property]));
  }
  return merged;
}

export function assertTenantDocument(
  document: Record<string, unknown>,
  organizationId: string,
): void {
  for (const property of TENANT_DOCUMENT_COLLECTIONS) {
    const foreign = array(document[property]).find((item) =>
      item.organizationId !== organizationId);
    if (foreign) {
      throw new Error(
        `Tenant-scoped persistence rejected a ${property} record for another organization.`,
      );
    }
  }
}

function record(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

function array(value: unknown): Array<Record<string, unknown>> {
  return Array.isArray(value)
    ? value.filter((item) => typeof item === "object" && item !== null)
    : [];
}
