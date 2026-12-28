export const AZURE_DEVOPS_ENTITY_COLLECTIONS = [
  { property: "azureDevOpsCredentials", table: "faultline_azure_devops_credentials", id: (item: any) => item.id, updated: (item: any) => item.updatedAt, publish: false },
  { property: "azureDevOpsSourceStates", table: "faultline_azure_devops_source_states", id: (item: any) => item.sourceId, updated: (item: any) => item.updatedAt, publish: false },
  { property: "azureDevOpsIntakes", table: "faultline_azure_devops_intakes", id: (item: any) => item.id, updated: (item: any) => item.updatedAt },
  { property: "azureDevOpsWorkItemLinks", table: "faultline_azure_devops_work_item_links", id: (item: any) => item.id, updated: (item: any) => item.updatedAt },
] as const;

export const AZURE_DEVOPS_STATE_TABLES_SQL = `
        CREATE TABLE IF NOT EXISTS faultline_azure_devops_credentials (organization_id text NOT NULL, id text NOT NULL, document jsonb NOT NULL, updated_at timestamptz NOT NULL, PRIMARY KEY (organization_id, id));
        CREATE TABLE IF NOT EXISTS faultline_azure_devops_source_states (organization_id text NOT NULL, id text NOT NULL, document jsonb NOT NULL, updated_at timestamptz NOT NULL, PRIMARY KEY (organization_id, id));
        CREATE TABLE IF NOT EXISTS faultline_azure_devops_intakes (organization_id text NOT NULL, id text NOT NULL, document jsonb NOT NULL, updated_at timestamptz NOT NULL, PRIMARY KEY (organization_id, id));
        CREATE UNIQUE INDEX IF NOT EXISTS faultline_azure_devops_intakes_work_item_idx ON faultline_azure_devops_intakes (organization_id, (document->>'accountId'), (document->>'project'), ((document #>> '{workItem,id}')::integer));
        CREATE INDEX IF NOT EXISTS faultline_azure_devops_intakes_source_work_item_idx ON faultline_azure_devops_intakes (organization_id, (document->>'sourceId'), ((document #>> '{workItem,id}')::integer));
        CREATE TABLE IF NOT EXISTS faultline_azure_devops_work_item_links (organization_id text NOT NULL, id text NOT NULL, document jsonb NOT NULL, updated_at timestamptz NOT NULL, PRIMARY KEY (organization_id, id));
        CREATE UNIQUE INDEX IF NOT EXISTS faultline_azure_devops_links_work_item_idx ON faultline_azure_devops_work_item_links (organization_id, (document->>'accountId'), (document->>'project'), ((document->>'workItemId')::integer));
        CREATE INDEX IF NOT EXISTS faultline_azure_devops_links_source_idx ON faultline_azure_devops_work_item_links (organization_id, (document->>'sourceId'));
        CREATE INDEX IF NOT EXISTS faultline_azure_devops_links_incident_idx ON faultline_azure_devops_work_item_links (organization_id, (document->>'incidentId'));`;
