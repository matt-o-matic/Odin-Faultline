import type {
  AzureDevOpsAccount,
  AzureDevOpsCredentialSummary,
  AzureDevOpsFilter,
  AzureDevOpsIntakeRecord,
  AzureDevOpsSource,
  AzureDevOpsSourceState,
  AzureDevOpsWorkItemSnapshot,
  RepositoryDesiredState,
} from "@faultline/contracts";
import { request } from "./api.js";

export interface AzureDevOpsIngestionResponse {
  revisionId: string;
  accounts: AzureDevOpsAccount[];
  sources: AzureDevOpsSource[];
  filters: AzureDevOpsFilter[];
  repositories: RepositoryDesiredState["configuration"]["repositories"];
  states: AzureDevOpsSourceState[];
  credentials: AzureDevOpsCredentialSummary[];
  intakes: AzureDevOpsIntakeRecord[];
}

export interface AzureDevOpsMetadataResponse {
  users: Array<{ displayName: string; identity: string }>;
  projects: Array<{
    project: string;
    workItemTypes: Array<{ name: string; states: string[] }>;
  }>;
}

export function fetchAzureDevOpsIngestion(): Promise<AzureDevOpsIngestionResponse> {
  return request("/api/azure-devops");
}

export function publishAzureDevOpsIngestion(input: {
  expectedRevisionId: string;
  auditReason: string;
  azureDevOpsIngestion: {
    accounts: AzureDevOpsAccount[];
    sources: AzureDevOpsSource[];
    filters: AzureDevOpsFilter[];
  };
}): Promise<RepositoryDesiredState> {
  return request("/api/azure-devops/configuration", {
    method: "PUT",
    body: JSON.stringify(input),
  });
}

export function saveAzureDevOpsCredential(input: {
  id: string;
  accountId: string;
  pat: string;
}): Promise<AzureDevOpsCredentialSummary> {
  return request("/api/azure-devops/credentials", {
    method: "POST",
    body: JSON.stringify(input),
  });
}

export function revokeAzureDevOpsCredential(id: string): Promise<AzureDevOpsCredentialSummary> {
  return request(`/api/azure-devops/credentials/${encodeURIComponent(id)}`, {
    method: "DELETE",
  });
}

export function testAzureDevOpsConnection(input: {
  organization: string;
  credentialId: string;
}): Promise<{ ok: boolean; detail: string; projects: Array<{ id: string; name: string }> }> {
  return request("/api/azure-devops/connection-test", {
    method: "POST",
    body: JSON.stringify(input),
  });
}

export function fetchAzureDevOpsMetadata(input: {
  organization: string;
  credentialId: string;
  projects: string[];
  includeUsers: boolean;
}): Promise<AzureDevOpsMetadataResponse> {
  return request("/api/azure-devops/metadata", {
    method: "POST",
    body: JSON.stringify(input),
  });
}

export function testAzureDevOpsFilter(input: {
  filter: AzureDevOpsFilter;
  workItem: Pick<AzureDevOpsWorkItemSnapshot, "title" | "body" | "workItemType" | "state" | "assignedTo" | "tags">;
}): Promise<{ matched: boolean }> {
  return request("/api/azure-devops/filters/test", {
    method: "POST",
    body: JSON.stringify(input),
  });
}
