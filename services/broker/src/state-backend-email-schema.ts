export const EMAIL_ENTITY_COLLECTIONS = [
  { property: "emailAccountStates", table: "faultline_email_account_states", id: (item: any) => item.accountId, updated: (item: any) => item.updatedAt, publish: false },
  { property: "emailCredentials", table: "faultline_email_credentials", id: (item: any) => item.id, updated: (item: any) => item.updatedAt, publish: false },
  { property: "emailDeliveryReceipts", table: "faultline_email_delivery_receipts", id: (item: any) => item.id, updated: (item: any) => item.receivedAt, publish: false },
  { property: "emailAttachments", table: "faultline_email_attachments", id: (item: any) => item.id, updated: (item: any) => item.createdAt, publish: false },
  { property: "emailConversations", table: "faultline_email_conversations", id: (item: any) => item.id, updated: (item: any) => item.lastActivityAt, publish: false },
  { property: "emailIntakes", table: "faultline_email_intakes", id: (item: any) => item.id, updated: (item: any) => item.updatedAt },
  { property: "emailReprocessJobs", table: "faultline_email_reprocess_jobs", id: (item: any) => item.id, updated: (item: any) => item.updatedAt },
] as const;

export const EMAIL_STATE_TABLES_SQL = `
        CREATE TABLE IF NOT EXISTS faultline_email_account_states (organization_id text NOT NULL, id text NOT NULL, document jsonb NOT NULL, updated_at timestamptz NOT NULL, PRIMARY KEY (organization_id, id));
        CREATE TABLE IF NOT EXISTS faultline_email_credentials (organization_id text NOT NULL, id text NOT NULL, document jsonb NOT NULL, updated_at timestamptz NOT NULL, PRIMARY KEY (organization_id, id));
        CREATE TABLE IF NOT EXISTS faultline_email_delivery_receipts (organization_id text NOT NULL, id text NOT NULL, document jsonb NOT NULL, updated_at timestamptz NOT NULL, PRIMARY KEY (organization_id, id));
        CREATE TABLE IF NOT EXISTS faultline_email_attachments (organization_id text NOT NULL, id text NOT NULL, document jsonb NOT NULL, updated_at timestamptz NOT NULL, PRIMARY KEY (organization_id, id));
        CREATE TABLE IF NOT EXISTS faultline_email_conversations (organization_id text NOT NULL, id text NOT NULL, document jsonb NOT NULL, updated_at timestamptz NOT NULL, PRIMARY KEY (organization_id, id));
        CREATE TABLE IF NOT EXISTS faultline_email_intakes (organization_id text NOT NULL, id text NOT NULL, document jsonb NOT NULL, updated_at timestamptz NOT NULL, PRIMARY KEY (organization_id, id));
        CREATE INDEX IF NOT EXISTS faultline_email_intakes_receipt_id_idx ON faultline_email_intakes (organization_id, (document->>'receiptId'));
        CREATE TABLE IF NOT EXISTS faultline_email_reprocess_jobs (organization_id text NOT NULL, id text NOT NULL, document jsonb NOT NULL, updated_at timestamptz NOT NULL, PRIMARY KEY (organization_id, id));`;
