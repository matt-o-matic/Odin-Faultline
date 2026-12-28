import {
  AzureDevOpsCredentialRecordSchema,
  AzureDevOpsIntakeRecordSchema,
  AzureDevOpsSourceStateSchema,
  AzureDevOpsWorkItemLinkSchema,
  type AzureDevOpsCredentialRecord,
  type AzureDevOpsIntakeRecord,
  type AzureDevOpsSourceState,
  type AzureDevOpsWorkItemLink,
} from "@faultline/contracts";

export interface AzureDevOpsData {
  azureDevOpsCredentials: AzureDevOpsCredentialRecord[];
  azureDevOpsSourceStates: AzureDevOpsSourceState[];
  azureDevOpsIntakes: AzureDevOpsIntakeRecord[];
  azureDevOpsWorkItemLinks: AzureDevOpsWorkItemLink[];
}

export function emptyAzureDevOpsData(): AzureDevOpsData {
  return {
    azureDevOpsCredentials: [],
    azureDevOpsSourceStates: [],
    azureDevOpsIntakes: [],
    azureDevOpsWorkItemLinks: [],
  };
}

export function normalizeAzureDevOpsData(
  candidate: Record<string, unknown>,
): AzureDevOpsData {
  return {
    azureDevOpsCredentials: parse(
      candidate.azureDevOpsCredentials,
      AzureDevOpsCredentialRecordSchema,
    ),
    azureDevOpsSourceStates: parse(
      candidate.azureDevOpsSourceStates,
      AzureDevOpsSourceStateSchema,
    ),
    azureDevOpsIntakes: parse(
      candidate.azureDevOpsIntakes,
      AzureDevOpsIntakeRecordSchema,
    ),
    azureDevOpsWorkItemLinks: parse(
      candidate.azureDevOpsWorkItemLinks,
      AzureDevOpsWorkItemLinkSchema,
    ),
  };
}

function parse<T>(
  value: unknown,
  schema: {
    safeParse(input: unknown):
      | { success: true; data: T }
      | { success: false };
  },
): T[] {
  return Array.isArray(value)
    ? value.flatMap((item) => {
        const parsed = schema.safeParse(item);
        return parsed.success ? [parsed.data] : [];
      })
    : [];
}
