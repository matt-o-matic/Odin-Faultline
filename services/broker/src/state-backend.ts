import { ODIN_STATE_TABLES_SQL } from "./odin-ingestion-data.js";
import { POSTGRES_IDLE_POOL_OPTIONS } from "./postgres-pool.js";
import { readPostgresReports } from "./state-backend-reports.js";
import { RUN_ACTIVITY_SCHEMA_SQL, listPostgresRunActivity, prunePostgresRunActivity } from "./state-backend-run-activity.js";
import { findPostgresIncidentById, readPostgresConsoleDetail, type ConsoleDetailRequest } from "./state-backend-console-detail.js";
import { ensurePostgresHotPathIndexes } from "./state-backend-indexes.js";
import { randomUUID } from "node:crypto";
import { backfillPublicationOutcomes } from "./state-backend-publication-outcome.js";
import { Pool } from "pg";
import {
  authenticatePostgresPortalSession,
  findRefreshablePostgresPortalSession,
  findPostgresPortalSessionByTokenHash,
  renewPostgresPortalSession,
} from "./state-backend-portal-sessions.js";
import {
  closePostgresBrokerAgentSessions,
  closePostgresAgentSession,
  expireStalePostgresAgentSessions,
  heartbeatPostgresAgentSession,
  openPostgresAgentSession,
  type PersistedSessionClose,
  type PersistedSessionHeartbeat,
  type PersistedSessionOpen,
} from "./state-backend-agent-sessions.js";
import { touchPostgresObservedState } from "./state-backend-observed-state.js";
import { readNormalizedDocument, readScopeIds } from "./state-backend-reader.js";
import { readPostgresTicketClosureDocument } from "./state-backend-ticket-closure.js";
import { listPostgresPrBabysittingJobIds, readPostgresSessionCleanupDocument } from "./state-backend-review-polling.js";
import {
  findPostgresJobById,
  renewPostgresInvestigationLeases,
} from "./state-backend-jobs.js";
import {
  authenticatePostgresAgentAccessToken,
  findPostgresAgentById,
} from "./state-backend-agent-auth.js";
import { findPostgresTriageTaskById } from "./state-backend-triage.js";
import {
  findPostgresApprovalById,
  listPostgresApprovedParkedApprovalRefs,
} from "./state-backend-approvals.js";
import {
  registerPostgresMobileDevice,
  type MobileRegistrationInput,
} from "./state-backend-mobile.js";
import { safeErrorMessage, type MobileDeviceRegistration } from "@faultline/contracts";
import { lockTransaction, restrictedWriteIds, setTenantScope, writeCollections } from "./state-backend-transaction-scope.js";
import {
  findPostgresArtifactById,
  listPostgresArtifactsPage,
} from "./state-backend-artifact-page.js";
import { transactionPostgresArtifactCreation } from "./state-backend-artifact-write.js";
import { transactionPostgresArtifactDeletion } from "./state-backend-artifact-deletion.js";
import type {
  DurableOutboxEvent,
  DurableOutboxReplay,
  IncidentWorksetOptions,
  InvestigationLeaseRenewalInput,
  InvestigationLeaseRenewalResult,
  StateBackend,
  StateLockCollection,
  StateReadScope,
  StateTransactionScope,
} from "./state-backend-types.js";
import {
  type ArtifactPage,
  type ArtifactPageRequest,
} from "./state-backend-artifacts.js";
import { EMAIL_STATE_TABLES_SQL } from "./state-backend-email-schema.js";
import { AZURE_DEVOPS_STATE_TABLES_SQL } from "./state-backend-azure-devops-schema.js";
import { createPostgresEmailReader } from "./state-backend-email-read.js";
import { createPostgresAzureDevOpsReader } from "./state-backend-azure-devops-read.js";
import {
  appendOutboxChanges,
  syncNormalizedTables,
  TENANT_TABLES,
} from "./state-backend-sync.js";
import { optionalSequence, timestamp } from "./state-backend-values.js";
import {
  claimPostgresOutbox,
  OUTBOX_INDEXES_SQL,
  prunePostgresOutbox,
  readPostgresOutboxEvent,
} from "./state-backend-outbox.js";
import { retryPostgresTransaction } from "./postgres-transaction-retry.js";
import { transactionPostgresJobWorkset } from "./state-backend-job-workset.js";
import {
  listPostgresDeveloperDispatchOrganizationIds,
  listPostgresExpiredJobLeaseRefs,
  listPostgresStrandedEngineFollowUpJobRefs,
  listPostgresExpiredTriageTaskLeaseRefs,
  readPostgresDeveloperDispatchDocument,
} from "./state-backend-developer-dispatch.js";
import {
  listPostgresAuditDocumentsPage,
  listPostgresEmailIntakeDocuments,
  listPostgresIncidentDocumentPage,
  listPostgresIncidentLinkedDuplicateDocumentPage,
  listPostgresJobDocumentPage,
} from "./state-backend-pages.js";
import { findPostgresCommandLeaseWorkset } from "./state-backend-command-leasing.js";
import { transactionPostgresIncidentIngestion } from "./state-backend-incident-ingestion.js";
import { transactionPostgresIncidentWorkset } from "./state-backend-incident-workset.js";
import { readPostgresMetricsSnapshot } from "./state-backend-metrics.js";
import {
  listPostgresArtifactDeletionOrganizationIds,
  listPostgresOrganizationIds,
  nextPostgresDueJevAssessmentRef,
  listPostgresRecentMergedJevCandidates,
} from "./state-backend-organization-discovery.js";
export { FileStateBackend } from "./file-state-backend.js";
export type {
  DurableOutboxEvent,
  DurableOutboxReplay,
  StateBackend,
  StateLockCollection,
  StateReadScope,
  StateTransactionScope,
} from "./state-backend-types.js";
const CURRENT_SCHEMA_VERSION = 24;
const OUTBOX_PRUNE_INTERVAL_MS = 60_000;
const OUTBOX_PRUNE_BATCH_SIZE = 10_000;
export class PostgresStateBackend implements StateBackend {
  async pruneRunActivity(organizationId: string, cutoff: string) {
    return prunePostgresRunActivity(this.pool, organizationId, cutoff);
  }
  async listRunActivity(input: import("./run-activity-history.js").RunActivityRequest) {
    return listPostgresRunActivity(this.pool, input);
  }
  async readConsoleDetail(input: ConsoleDetailRequest): Promise<unknown> {
    return readPostgresConsoleDetail(this.pool, input);
  }
  async findIncidentById(organizationId: string, incidentId: string) { return findPostgresIncidentById(this.pool, organizationId, incidentId); }
  private readonly pool: Pool;
  readonly emailReader;
  readonly azureDevOpsReader;
  private readonly instanceId = randomUUID();
  private lastOutboxPruneAt = 0;

  constructor(connectionString: string) {
    this.pool = new Pool({
      connectionString,
      max: Number(process.env.FAULTLINE_POSTGRES_POOL_SIZE ?? 10),
      ...POSTGRES_IDLE_POOL_OPTIONS,
      statement_timeout: Number(process.env.FAULTLINE_POSTGRES_STATEMENT_TIMEOUT_MS ?? 15_000),
      application_name: "faultline-broker",
    });
    this.emailReader = createPostgresEmailReader(this.pool, setTenantScope);
    this.azureDevOpsReader = createPostgresAzureDevOpsReader(
      this.pool,
      setTenantScope,
    );
  }

  async initialize(initialDocument: unknown): Promise<void> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      await setTenantScope(client);
      await client.query("SELECT pg_advisory_xact_lock(hashtext('faultline-schema-migration'))");
      const migrationRelation = await client.query<{ exists: boolean }>(
        "SELECT to_regclass('faultline_schema_migrations') IS NOT NULL AS exists",
      );
      const currentSchema = migrationRelation.rows[0]?.exists
        ? await client.query<{ version: number }>(
            "SELECT COALESCE(MAX(version), 0)::int AS version FROM faultline_schema_migrations",
          )
        : { rows: [] as Array<{ version: number }> };
      const schemaVersion = currentSchema.rows[0]?.version ?? 0;
      if (schemaVersion > CURRENT_SCHEMA_VERSION) {
        throw new Error(
          `Database schema ${schemaVersion} is newer than this broker supports (${CURRENT_SCHEMA_VERSION}).`,
        );
      }
      if (schemaVersion < CURRENT_SCHEMA_VERSION) {
        await client.query(`
          DO $$
          BEGIN
            IF to_regclass('faultline_fabric_state') IS NOT NULL
               AND NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'faultline_fabric_state' AND column_name = 'document_id')
               AND to_regclass('faultline_fabric_state_legacy_v0') IS NULL THEN
              ALTER TABLE faultline_fabric_state RENAME TO faultline_fabric_state_legacy_v0;
            END IF;
          END $$;
          CREATE TABLE IF NOT EXISTS faultline_schema_migrations (
            version integer PRIMARY KEY,
            applied_at timestamptz NOT NULL DEFAULT now()
          );
          CREATE TABLE IF NOT EXISTS faultline_fabric_state (
          document_id text PRIMARY KEY,
          schema_version integer NOT NULL,
          document jsonb NOT NULL,
          updated_at timestamptz NOT NULL DEFAULT now()
        );
        CREATE TABLE IF NOT EXISTS faultline_incidents (organization_id text NOT NULL, id text NOT NULL, document jsonb NOT NULL, updated_at timestamptz NOT NULL, PRIMARY KEY (organization_id, id));
        CREATE TABLE IF NOT EXISTS faultline_jobs (organization_id text NOT NULL, id text NOT NULL, document jsonb NOT NULL, updated_at timestamptz NOT NULL, PRIMARY KEY (organization_id, id));
        CREATE TABLE IF NOT EXISTS faultline_triage_tasks (organization_id text NOT NULL, id text NOT NULL, document jsonb NOT NULL, updated_at timestamptz NOT NULL, PRIMARY KEY (organization_id, id));
        CREATE TABLE IF NOT EXISTS faultline_agents (organization_id text NOT NULL, id text NOT NULL, document jsonb NOT NULL, updated_at timestamptz NOT NULL, PRIMARY KEY (organization_id, id));
        CREATE TABLE IF NOT EXISTS faultline_observed_states (organization_id text NOT NULL, id text NOT NULL, document jsonb NOT NULL, updated_at timestamptz NOT NULL, PRIMARY KEY (organization_id, id));
        CREATE TABLE IF NOT EXISTS faultline_agent_sessions (organization_id text NOT NULL, id text NOT NULL, document jsonb NOT NULL, updated_at timestamptz NOT NULL, PRIMARY KEY (organization_id, id));
        CREATE TABLE IF NOT EXISTS faultline_commands (organization_id text NOT NULL, id text NOT NULL, document jsonb NOT NULL, updated_at timestamptz NOT NULL, PRIMARY KEY (organization_id, id));
        CREATE TABLE IF NOT EXISTS faultline_command_attempts (organization_id text NOT NULL, id text NOT NULL, document jsonb NOT NULL, updated_at timestamptz NOT NULL, PRIMARY KEY (organization_id, id));
        CREATE TABLE IF NOT EXISTS faultline_approvals (organization_id text NOT NULL, id text NOT NULL, document jsonb NOT NULL, updated_at timestamptz NOT NULL, PRIMARY KEY (organization_id, id));
        CREATE TABLE IF NOT EXISTS faultline_desired_states (organization_id text NOT NULL, id text NOT NULL, document jsonb NOT NULL, updated_at timestamptz NOT NULL, PRIMARY KEY (organization_id, id));
        CREATE INDEX IF NOT EXISTS faultline_desired_states_latest_idx ON faultline_desired_states (organization_id, updated_at DESC, id DESC);
        CREATE TABLE IF NOT EXISTS faultline_audits (organization_id text NOT NULL, id text NOT NULL, document jsonb NOT NULL, created_at timestamptz NOT NULL, PRIMARY KEY (organization_id, id));
        CREATE TABLE IF NOT EXISTS faultline_artifacts (organization_id text NOT NULL, id text NOT NULL, document jsonb NOT NULL, expires_at timestamptz NOT NULL, PRIMARY KEY (organization_id, id));
        CREATE TABLE IF NOT EXISTS faultline_artifact_deletion_jobs (organization_id text NOT NULL, id text NOT NULL, document jsonb NOT NULL, updated_at timestamptz NOT NULL, PRIMARY KEY (organization_id, id));
        CREATE TABLE IF NOT EXISTS faultline_mobile_devices (organization_id text NOT NULL, id text NOT NULL, document jsonb NOT NULL, updated_at timestamptz NOT NULL, PRIMARY KEY (organization_id, id));
        CREATE TABLE IF NOT EXISTS faultline_event_receipts (organization_id text NOT NULL, id text NOT NULL, document jsonb NOT NULL, updated_at timestamptz NOT NULL, PRIMARY KEY (organization_id, id));
        CREATE TABLE IF NOT EXISTS faultline_mutation_receipts (organization_id text NOT NULL, id text NOT NULL, document jsonb NOT NULL, updated_at timestamptz NOT NULL, PRIMARY KEY (organization_id, id));
        CREATE TABLE IF NOT EXISTS faultline_enrollment_tokens (organization_id text NOT NULL, id text NOT NULL, document jsonb NOT NULL, updated_at timestamptz NOT NULL, PRIMARY KEY (organization_id, id));
        CREATE TABLE IF NOT EXISTS faultline_access_tokens (organization_id text NOT NULL, id text NOT NULL, document jsonb NOT NULL, updated_at timestamptz NOT NULL, PRIMARY KEY (organization_id, id));
        CREATE TABLE IF NOT EXISTS faultline_agent_nonces (organization_id text NOT NULL, id text NOT NULL, document jsonb NOT NULL, updated_at timestamptz NOT NULL, PRIMARY KEY (organization_id, id));
        CREATE TABLE IF NOT EXISTS faultline_devices (organization_id text NOT NULL, id text NOT NULL, document jsonb NOT NULL, updated_at timestamptz NOT NULL, PRIMARY KEY (organization_id, id));
        CREATE TABLE IF NOT EXISTS faultline_device_endpoints (organization_id text NOT NULL, id text NOT NULL, document jsonb NOT NULL, updated_at timestamptz NOT NULL, PRIMARY KEY (organization_id, id));
        CREATE TABLE IF NOT EXISTS faultline_pairing_keys (organization_id text NOT NULL, id text NOT NULL, document jsonb NOT NULL, updated_at timestamptz NOT NULL, PRIMARY KEY (organization_id, id));
        CREATE TABLE IF NOT EXISTS faultline_enrollment_transactions (organization_id text NOT NULL, id text NOT NULL, document jsonb NOT NULL, updated_at timestamptz NOT NULL, PRIMARY KEY (organization_id, id));
        CREATE TABLE IF NOT EXISTS faultline_decommission_requests (organization_id text NOT NULL, id text NOT NULL, document jsonb NOT NULL, updated_at timestamptz NOT NULL, PRIMARY KEY (organization_id, id));
        CREATE TABLE IF NOT EXISTS faultline_device_release_states (organization_id text NOT NULL, id text NOT NULL, document jsonb NOT NULL, updated_at timestamptz NOT NULL, PRIMARY KEY (organization_id, id));
        CREATE TABLE IF NOT EXISTS faultline_tenant_memberships (organization_id text NOT NULL, id text NOT NULL, document jsonb NOT NULL, updated_at timestamptz NOT NULL, PRIMARY KEY (organization_id, id));
        CREATE TABLE IF NOT EXISTS faultline_oidc_authorizations (organization_id text NOT NULL, id text NOT NULL, document jsonb NOT NULL, updated_at timestamptz NOT NULL, PRIMARY KEY (organization_id, id));
        CREATE TABLE IF NOT EXISTS faultline_portal_sessions (organization_id text NOT NULL, id text NOT NULL, document jsonb NOT NULL, updated_at timestamptz NOT NULL, PRIMARY KEY (organization_id, id));
        CREATE TABLE IF NOT EXISTS faultline_t3_session_records (organization_id text NOT NULL, id text NOT NULL, document jsonb NOT NULL, updated_at timestamptz NOT NULL, PRIMARY KEY (organization_id, id));
        CREATE TABLE IF NOT EXISTS faultline_t3_sync_demands (organization_id text NOT NULL, id text NOT NULL, document jsonb NOT NULL, updated_at timestamptz NOT NULL, PRIMARY KEY (organization_id, id));
        ${EMAIL_STATE_TABLES_SQL}
        ${AZURE_DEVOPS_STATE_TABLES_SQL}
        ${ODIN_STATE_TABLES_SQL}
        ${RUN_ACTIVITY_SCHEMA_SQL}
        CREATE TABLE IF NOT EXISTS faultline_outbox (
          sequence bigserial PRIMARY KEY,
          organization_id text NOT NULL,
          topic text NOT NULL,
          entity_id text NOT NULL,
          payload jsonb NOT NULL,
          created_at timestamptz NOT NULL DEFAULT now(),
          published_at timestamptz
        );
        ALTER TABLE faultline_outbox ADD COLUMN IF NOT EXISTS claim_token text;
        ALTER TABLE faultline_outbox ADD COLUMN IF NOT EXISTS claimed_at timestamptz;
        ALTER TABLE faultline_outbox ADD COLUMN IF NOT EXISTS delivery_attempts integer NOT NULL DEFAULT 0;
        ALTER TABLE faultline_outbox ADD COLUMN IF NOT EXISTS last_error text;
        ALTER TABLE faultline_outbox ADD COLUMN IF NOT EXISTS dead_lettered_at timestamptz;
        ${OUTBOX_INDEXES_SQL}
        CREATE INDEX IF NOT EXISTS faultline_jobs_queue_idx ON faultline_jobs (organization_id, ((document->>'state')), ((document->>'leaseExpiresAt')));
        CREATE INDEX IF NOT EXISTS faultline_jobs_expired_lease_idx ON faultline_jobs (organization_id, ((document->>'leaseExpiresAt'))) WHERE document->>'state' NOT IN ('queued', 'duplicate', 'possible-duplicate', 'blocked', 'cancelled', 'failed', 'complete');
        CREATE INDEX IF NOT EXISTS faultline_jobs_incident_idx ON faultline_jobs (organization_id, ((document->>'incidentId')));
        CREATE INDEX IF NOT EXISTS faultline_agents_id_idx ON faultline_agents (id);
        CREATE INDEX IF NOT EXISTS faultline_triage_tasks_id_idx ON faultline_triage_tasks (id);
        CREATE INDEX IF NOT EXISTS faultline_access_tokens_token_hash_idx ON faultline_access_tokens (((document->>'tokenHash')));
        CREATE INDEX IF NOT EXISTS faultline_triage_tasks_incident_idx ON faultline_triage_tasks (organization_id, ((document->>'incidentId')));
        CREATE INDEX IF NOT EXISTS faultline_approvals_job_idx ON faultline_approvals (organization_id, ((document->>'jobId')));
        CREATE INDEX IF NOT EXISTS faultline_commands_queue_idx ON faultline_commands (organization_id, ((document->>'state')), ((document->>'leaseExpiresAt')));
        CREATE INDEX IF NOT EXISTS faultline_agent_sessions_broker_idx ON faultline_agent_sessions (((document->>'brokerInstanceId')), ((document->>'state')));
        CREATE INDEX IF NOT EXISTS faultline_agent_sessions_heartbeat_idx ON faultline_agent_sessions (((document->>'state')), ((document->>'lastHeartbeatAt')));
        CREATE INDEX IF NOT EXISTS faultline_mobile_devices_installation_idx ON faultline_mobile_devices (((document->>'installationId')));
        CREATE INDEX IF NOT EXISTS faultline_mobile_devices_token_idx ON faultline_mobile_devices (((document->>'pushToken')));
        CREATE INDEX IF NOT EXISTS faultline_incidents_fingerprint_idx ON faultline_incidents (organization_id, ((document->>'fingerprint')));
        CREATE INDEX IF NOT EXISTS faultline_incidents_duplicate_idx ON faultline_incidents (organization_id, ((document->>'duplicateOfIncidentId')), id);
        CREATE INDEX IF NOT EXISTS faultline_incidents_combined_idx ON faultline_incidents (organization_id, ((document#>>'{combinedInvestigation,primaryIncidentId}')), id);
        CREATE INDEX IF NOT EXISTS faultline_devices_lifecycle_idx ON faultline_devices (organization_id, ((document->>'lifecycleState')));
        CREATE INDEX IF NOT EXISTS faultline_pairing_keys_status_idx ON faultline_pairing_keys (organization_id, ((document->>'status')), ((document->>'expiresAt')));
        CREATE INDEX IF NOT EXISTS faultline_enrollment_transactions_state_idx ON faultline_enrollment_transactions (organization_id, ((document->>'state')), ((document->>'leaseExpiresAt')));
        CREATE INDEX IF NOT EXISTS faultline_decommission_requests_state_idx ON faultline_decommission_requests (organization_id, ((document->>'state')));
        CREATE INDEX IF NOT EXISTS faultline_artifact_deletion_jobs_queue_idx ON faultline_artifact_deletion_jobs (organization_id, ((document->>'state')), ((document->>'nextAttemptAt')), ((document->>'leaseExpiresAt')));
        CREATE UNIQUE INDEX IF NOT EXISTS faultline_tenant_memberships_identity_idx ON faultline_tenant_memberships (organization_id, ((document->>'issuer')), ((document->>'subject')));
        CREATE UNIQUE INDEX IF NOT EXISTS faultline_oidc_authorizations_state_idx ON faultline_oidc_authorizations (((document->>'stateHash')));
        CREATE UNIQUE INDEX IF NOT EXISTS faultline_portal_sessions_token_idx ON faultline_portal_sessions (((document->>'tokenHash')));
        CREATE INDEX IF NOT EXISTS faultline_oidc_authorizations_expiry_idx ON faultline_oidc_authorizations (((document->>'expiresAt')));
        CREATE INDEX IF NOT EXISTS faultline_portal_sessions_membership_idx ON faultline_portal_sessions (organization_id, ((document->>'membershipId')));
        `);
        for (const table of TENANT_TABLES) {
          await client.query(`ALTER TABLE ${table} ENABLE ROW LEVEL SECURITY`);
          await client.query(`ALTER TABLE ${table} FORCE ROW LEVEL SECURITY`);
          await client.query(`DROP POLICY IF EXISTS faultline_tenant_isolation ON ${table}`);
          await client.query(`CREATE POLICY faultline_tenant_isolation ON ${table}
            USING (
              current_setting('faultline.organization_id', true) = '*'
              OR organization_id = NULLIF(current_setting('faultline.organization_id', true), '')
            )
            WITH CHECK (
              current_setting('faultline.organization_id', true) = '*'
              OR organization_id = NULLIF(current_setting('faultline.organization_id', true), '')
            )`);
        }
        const migrationState = await client.query<{ applied: boolean }>("SELECT EXISTS (SELECT 1 FROM faultline_schema_migrations WHERE version = 2) AS applied");
        const needsCanonicalMigration = !migrationState.rows[0]?.applied;
        await client.query(`
          UPDATE faultline_incidents
          SET document = jsonb_set(document, '{error,environment}', '"production"'::jsonb, true),
              updated_at = now()
          WHERE document->>'origin' = 'azure-devops'
            AND document#>>'{error,environment}' = 'work-item'
        `);
        await client.query(`
          UPDATE faultline_jobs
          SET document = jsonb_set(
                document,
                '{pendingVerificationResume,id}',
                to_jsonb(regexp_replace(
                  document#>>'{pendingVerificationResume,id}',
                  '^approval_resume_',
                  'revalidate_'
                )),
                false
              ),
              updated_at = now()
          WHERE document#>>'{pendingVerificationResume,id}' LIKE 'approval_resume_%'
        `);
        await backfillPublicationOutcomes(client);
        await client.query("INSERT INTO faultline_schema_migrations (version) SELECT generate_series(1, $1) ON CONFLICT DO NOTHING", [CURRENT_SCHEMA_VERSION]);
        const legacyRelation = await client.query<{ name: string | null }>("SELECT to_regclass('faultline_fabric_state_legacy_v0')::text AS name");
        const legacy = legacyRelation.rows[0]?.name
          ? await client.query<{ document: unknown }>("SELECT document FROM faultline_fabric_state_legacy_v0 LIMIT 1")
          : { rows: [] as Array<{ document: unknown }> };
        const compatibility = await client.query<{ document: unknown }>("SELECT document FROM faultline_fabric_state WHERE document_id = 'fabric'");
        const existingCount = await client.query<{ count: string }>("SELECT count(*)::text AS count FROM faultline_desired_states");
        if (needsCanonicalMigration || Number(existingCount.rows[0]?.count ?? 0) === 0) {
          await syncNormalizedTables(client, compatibility.rows[0]?.document ?? legacy.rows[0]?.document ?? initialDocument);
        }
      }
      await ensurePostgresHotPathIndexes(client);
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  async read(scope?: StateReadScope): Promise<unknown> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN READ ONLY");
      await setTenantScope(client, scope?.organizationId);
      const document = await readNormalizedDocument(
        client,
        scope?.organizationId,
        scope?.collections,
        readScopeIds(scope),
      );
      await client.query("COMMIT");
      return document;
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  async readReports(input: import("./reports.js").ReportsRequest) {
    return readPostgresReports(this.pool, input);
  }

  async readTicketClosureDocument(organizationId: string, jobId: string) {
    return readPostgresTicketClosureDocument(this.pool, organizationId, jobId);
  }

  async listPrBabysittingJobIds(organizationId: string, agentId: string) {
    return listPostgresPrBabysittingJobIds(this.pool, organizationId, agentId);
  }

  async readSessionCleanupDocument(organizationId: string, agentId: string, now: string, limit: number) {
    return readPostgresSessionCleanupDocument(this.pool, organizationId, agentId, now, limit);
  }

  async readDeveloperDispatchDocument(
    organizationId: string,
  ): Promise<Record<string, unknown>> {
    return readPostgresDeveloperDispatchDocument(this.pool, organizationId);
  }

  async listDeveloperDispatchOrganizationIds(): Promise<string[]> {
    return listPostgresDeveloperDispatchOrganizationIds(this.pool);
  }

  async listExpiredJobLeaseRefs(
    organizationId: string,
    now: string,
  ) {
    return listPostgresExpiredJobLeaseRefs(this.pool, organizationId, now);
  }

  async listStrandedEngineFollowUpJobRefs(
    organizationId: string,
  ) {
    return listPostgresStrandedEngineFollowUpJobRefs(this.pool, organizationId);
  }

  async listExpiredTriageTaskLeaseRefs(
    organizationId: string,
    now: string,
  ) {
    return listPostgresExpiredTriageTaskLeaseRefs(
      this.pool,
      organizationId,
      now,
    );
  }

  async listArtifactsPage(input: ArtifactPageRequest): Promise<ArtifactPage> {
    return listPostgresArtifactsPage(this.pool, input, setTenantScope);
  }

  async findArtifactById(
    organizationId: string,
    artifactId: string,
  ): Promise<Record<string, unknown> | undefined> {
    return findPostgresArtifactById(
      this.pool,
      organizationId,
      artifactId,
      setTenantScope,
    );
  }

  async renewInvestigationLeases(
    input: InvestigationLeaseRenewalInput,
  ): Promise<InvestigationLeaseRenewalResult> {
    return renewPostgresInvestigationLeases(this.pool, input);
  }

  async findJobById(
    organizationId: string,
    jobId: string,
  ): Promise<Record<string, unknown> | undefined> {
    return findPostgresJobById(this.pool, organizationId, jobId);
  }

  async findTriageTaskById(
    taskId: string,
  ): Promise<Record<string, unknown> | undefined> {
    return findPostgresTriageTaskById(this.pool, taskId);
  }

  async findApprovalById(
    organizationId: string,
    approvalId: string,
  ): Promise<Record<string, unknown> | undefined> {
    return findPostgresApprovalById(this.pool, organizationId, approvalId);
  }

  async listApprovedParkedApprovalRefs(
    organizationId: string,
  ) {
    return listPostgresApprovedParkedApprovalRefs(this.pool, organizationId);
  }

  async registerMobileDevice(
    input: MobileRegistrationInput,
  ): Promise<MobileDeviceRegistration> {
    return registerPostgresMobileDevice(this.pool, input);
  }

  async write(document: unknown, scope?: StateTransactionScope): Promise<void> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      await setTenantScope(client, scope?.organizationId);
      await lockTransaction(client, scope);
      const appendOnly = new Set(scope?.appendOnlyCollections ?? []);
      const selected = writeCollections(scope, appendOnly);
      const restrictedIds = restrictedWriteIds(scope);
      const prior = await readNormalizedDocument(
        client,
        scope?.organizationId,
        selected ? [...selected] as StateLockCollection[] : undefined,
        restrictedIds,
      );
      await syncNormalizedTables(
        client,
        document,
        scope?.organizationId,
        prior,
        selected,
        appendOnly,
        restrictedIds,
      );
      await appendOutboxChanges(
        client,
        prior,
        document,
        this.instanceId,
        selected,
        restrictedIds,
      );
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  async transaction<T>(
    operation: (document: unknown) => { document: unknown; result: T },
    scope?: StateTransactionScope,
  ): Promise<T> {
    return retryPostgresTransaction(async () => {
      const client = await this.pool.connect();
      try {
        await client.query("BEGIN");
        await setTenantScope(client, scope?.organizationId);
        await lockTransaction(client, scope);
        const appendOnly = new Set(scope?.appendOnlyCollections ?? []);
        const readableCollections = scope?.collections?.filter(
          (collection) => !appendOnly.has(collection),
        );
        const restrictedIds = restrictedWriteIds(scope);
        const before = await readNormalizedDocument(
          client,
          scope?.organizationId,
          readableCollections,
          restrictedIds,
          scope?.desiredStateRevisionIds,
        );
        for (const collection of appendOnly) {
          (before as Record<string, unknown>)[collection] = [];
        }
        const beforeSnapshot = structuredClone(before);
        const outcome = operation(before);
        const selected = writeCollections(scope, appendOnly);
        await syncNormalizedTables(
          client,
          outcome.document,
          scope?.organizationId,
          beforeSnapshot,
          selected,
          appendOnly,
          restrictedIds,
        );
        await appendOutboxChanges(
          client,
          beforeSnapshot,
          outcome.document,
          this.instanceId,
          selected,
          restrictedIds,
        );
        await client.query("COMMIT");
        return outcome.result;
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      } finally {
        client.release();
      }
    });
  }

  async transactionArtifactCreation<T>(
    input: Parameters<typeof transactionPostgresArtifactCreation<T>>[2],
    operation: Parameters<typeof transactionPostgresArtifactCreation<T>>[3],
  ): Promise<T> {
    return transactionPostgresArtifactCreation(this.pool, this.instanceId, input, operation);
  }

  async transactionArtifactDeletion<T>(
    input: Parameters<typeof transactionPostgresArtifactDeletion<T>>[2],
    operation: Parameters<typeof transactionPostgresArtifactDeletion<T>>[3],
  ): Promise<T> {
    return transactionPostgresArtifactDeletion(this.pool, this.instanceId, input, operation);
  }

  async findArtifactByOperationKey(organizationId: string, operationKey: string) {
    return findPostgresArtifactById(this.pool, organizationId, operationKey, setTenantScope, "operationKey");
  }

  async transactionJobWorkset<T>(
    organizationId: string,
    jobId: string,
    incidentId: string,
    includeT3SessionRecords: boolean,
    operation: (document: unknown) => { document: unknown; result: T },
    claimantId?: string,
    includeCommands = false,
  ): Promise<T> {
    return transactionPostgresJobWorkset(
      this.pool,
      this.instanceId,
      organizationId,
      jobId,
      incidentId,
      includeT3SessionRecords,
      operation,
      claimantId,
      includeCommands,
    );
  }

  async transactionIncidentIngestion<T>(
    input: Parameters<typeof transactionPostgresIncidentIngestion<T>>[2],
    operation: Parameters<typeof transactionPostgresIncidentIngestion<T>>[3],
  ): Promise<T> {
    return transactionPostgresIncidentIngestion(
      this.pool,
      this.instanceId,
      input,
      operation,
    );
  }

  async transactionIncidentWorkset<T>(
    organizationId: string,
    incidentId: string,
    operation: (document: unknown) => { document: unknown; result: T },
    options?: IncidentWorksetOptions,
  ): Promise<T> {
    return retryPostgresTransaction(() =>
      transactionPostgresIncidentWorkset(
        this.pool,
        this.instanceId,
        organizationId,
        incidentId,
        operation,
        options,
      ),
    );
  }

  async close(): Promise<void> {
    await this.pool.end();
  }

  async closeBrokerAgentSessions(
    brokerInstanceId: string,
    observedAt: string,
  ): Promise<number> {
    return closePostgresBrokerAgentSessions(
      this.pool,
      this.instanceId,
      brokerInstanceId,
      observedAt,
    );
  }

  async expireStaleAgentSessions(
    cutoff: string,
    observedAt: string,
  ): Promise<number> {
    return expireStalePostgresAgentSessions(
      this.pool,
      this.instanceId,
      cutoff,
      observedAt,
    );
  }

  async openAgentSession(input: PersistedSessionOpen) {
    return openPostgresAgentSession(this.pool, this.instanceId, input);
  }

  async closeAgentSession(input: PersistedSessionClose) {
    return closePostgresAgentSession(this.pool, this.instanceId, input);
  }

  async heartbeatAgentSession(
    input: PersistedSessionHeartbeat,
  ) {
    return heartbeatPostgresAgentSession(this.pool, input);
  }

  async listOrganizationIds(): Promise<string[]> {
    return listPostgresOrganizationIds(this.pool);
  }

  async nextDueJevAssessmentRef(now: string, staleBefore: string) {
    return nextPostgresDueJevAssessmentRef(this.pool, now, staleBefore);
  }

  async listRecentMergedJevCandidates(limit: number) {
    return listPostgresRecentMergedJevCandidates(this.pool, limit);
  }

  async metricsSnapshot(organizationId?: string, now?: Date) {
    return readPostgresMetricsSnapshot(this.pool, organizationId, now);
  }

  async listArtifactDeletionOrganizationIds(now: string): Promise<string[]> {
    return listPostgresArtifactDeletionOrganizationIds(this.pool, now);
  }

  async listIncidentDocumentPage(
    input: Parameters<typeof listPostgresIncidentDocumentPage>[1],
  ) {
    return listPostgresIncidentDocumentPage(this.pool, input);
  }

  async listIncidentLinkedDuplicateDocumentPage(
    input: Parameters<typeof listPostgresIncidentLinkedDuplicateDocumentPage>[1],
  ) { return listPostgresIncidentLinkedDuplicateDocumentPage(this.pool, input); }

  async listJobDocumentPage(
    input: Parameters<typeof listPostgresJobDocumentPage>[1],
  ) {
    return listPostgresJobDocumentPage(this.pool, input);
  }

  async listAuditDocumentsPage(
    organizationId: string,
    query: Parameters<typeof listPostgresAuditDocumentsPage>[2],
  ) {
    return listPostgresAuditDocumentsPage(this.pool, organizationId, query);
  }

  async listEmailIntakeDocuments(
    organizationId: string,
    limit: number,
    reviewOnly: boolean,
  ) {
    return listPostgresEmailIntakeDocuments(
      this.pool,
      organizationId,
      limit,
      reviewOnly,
    );
  }

  async findCommandLeaseWorkset(
    input: Parameters<typeof findPostgresCommandLeaseWorkset>[1],
  ) {
    return findPostgresCommandLeaseWorkset(this.pool, input);
  }

  async touchObservedState(
    organizationId: string,
    agentId: string,
    observedAt: string,
  ): Promise<boolean> {
    return touchPostgresObservedState(
      this.pool,
      organizationId,
      agentId,
      observedAt,
    );
  }

  async findAgentById(
    agentId: string,
  ): Promise<Record<string, unknown> | undefined> {
    return findPostgresAgentById(this.pool, agentId);
  }

  async authenticateAgentAccessToken(
    tokenHash: string,
    now: string,
    expected?: { organizationId: string; agentId: string },
  ): Promise<Record<string, unknown> | undefined> {
    return authenticatePostgresAgentAccessToken(
      this.pool,
      tokenHash,
      now,
      expected,
    );
  }

  async findPortalSessionByTokenHash(
    tokenHash: string,
  ): Promise<Record<string, unknown> | undefined> {
    return findPostgresPortalSessionByTokenHash(this.pool, tokenHash);
  }

  async authenticatePortalSession(
    tokenHash: string,
    now: string,
  ): Promise<{
    session: Record<string, unknown>;
    membership: Record<string, unknown>;
  } | undefined> {
    return authenticatePostgresPortalSession(this.pool, tokenHash, now);
  }

  async findRefreshablePortalSession(
    tokenHash: string,
    now: string,
  ) {
    return findRefreshablePostgresPortalSession(
      this.pool,
      tokenHash,
      now,
    );
  }

  async renewPortalSession(input: {
    tokenHash: string;
    now: string;
    replacement: Record<string, unknown>;
  }) {
    return renewPostgresPortalSession(this.pool, input);
  }

  async claimOutbox(limit = 100): Promise<Array<DurableOutboxEvent & { claimToken: string }>> {
    if (Date.now() - this.lastOutboxPruneAt >= OUTBOX_PRUNE_INTERVAL_MS) {
      this.lastOutboxPruneAt = Date.now();
      try {
        const removed = await prunePostgresOutbox(this.pool, OUTBOX_PRUNE_BATCH_SIZE);
        if (removed >= OUTBOX_PRUNE_BATCH_SIZE) this.lastOutboxPruneAt = 0;
      } catch (error) {
        console.warn("Outbox retention failed:", safeErrorMessage(error, "Outbox retention failed."));
      }
    }
    return claimPostgresOutbox(this.pool, limit);
  }

  async acknowledgeOutbox(claimToken: string, sequences: number[]): Promise<void> {
    if (!sequences.length) return;
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      await setTenantScope(client);
      await client.query(
        "UPDATE faultline_outbox SET published_at = now(), claim_token = NULL, claimed_at = NULL WHERE claim_token = $1 AND sequence = ANY($2::bigint[])",
        [claimToken, sequences],
      );
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  async failOutbox(
    claimToken: string,
    sequence: number,
    detail: string,
  ): Promise<"retry" | "dead-letter"> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      await setTenantScope(client);
      const result = await client.query<{ dead_lettered: boolean }>(`
        UPDATE faultline_outbox
        SET delivery_attempts = delivery_attempts + 1,
            last_error = left($3, 1000),
            dead_lettered_at = CASE
              WHEN delivery_attempts + 1 >= 5 THEN now()
              ELSE dead_lettered_at
            END,
            claim_token = NULL,
            claimed_at = NULL
        WHERE claim_token = $1 AND sequence = $2
        RETURNING dead_lettered_at IS NOT NULL AS dead_lettered
      `, [claimToken, sequence, detail]);
      await client.query("COMMIT");
      return result.rows[0]?.dead_lettered ? "dead-letter" : "retry";
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  async subscribeOutbox(
    listener: (event: DurableOutboxEvent) => void,
    onTransportGap?: () => void,
  ): Promise<() => Promise<void>> {
    let stopped = false;
    let subscriber: import("pg").PoolClient | undefined;
    let reconnectTimer: NodeJS.Timeout | undefined;
    let recovering = false;
    const connect = async (): Promise<void> => {
      if (stopped) return;
      try {
        const client = await this.pool.connect();
        subscriber = client;
        client.on("notification", (message) => {
          let notification: { instanceId?: unknown; sequence?: unknown } = {};
          try { notification = JSON.parse(message.payload ?? "") as typeof notification; } catch { return; }
          const sequence = Number(notification.sequence);
          if (!Number.isSafeInteger(sequence) || sequence < 1) return;
          void readPostgresOutboxEvent(this.pool, sequence)
            .then((result) => {
              const row = result;
              if (row) listener({
                sequence: Number(row.sequence),
                organizationId: row.organization_id,
                topic: row.topic,
                entityId: row.entity_id,
                payload: row.payload,
                createdAt: timestamp(row.created_at),
              });
            })
            .catch(() => undefined);
        });
        client.once("error", () => {
          if (subscriber === client) subscriber = undefined;
          client.release(true);
          if (!stopped) {
            recovering = true;
            onTransportGap?.();
            reconnectTimer = setTimeout(() => void connect(), 1_000);
          }
        });
        await client.query("LISTEN faultline_outbox_events");
        if (recovering) {
          recovering = false;
          onTransportGap?.();
        }
      } catch {
        if (subscriber) {
          subscriber.release(true);
          subscriber = undefined;
        }
        if (!stopped) {
          recovering = true;
          onTransportGap?.();
          reconnectTimer = setTimeout(() => void connect(), 1_000);
        }
      }
    };
    await connect();
    return async () => {
      stopped = true;
      if (reconnectTimer) clearTimeout(reconnectTimer);
      const client = subscriber;
      subscriber = undefined;
      if (client) {
        await client.query("UNLISTEN faultline_outbox_events").catch(() => undefined);
        client.release();
      }
    };
  }

  async readOutboxEvents(
    organizationId: string,
    afterSequence: number,
    limit = 500,
  ): Promise<DurableOutboxReplay> {
    const boundedLimit = Math.max(1, Math.min(500, limit));
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      await setTenantScope(client, organizationId);
      const summary = await client.query<{
        latest_sequence: string | null;
        cursor_retained: boolean;
      }>(`
        SELECT
          (SELECT sequence::text FROM faultline_outbox
           WHERE organization_id = $1 ORDER BY faultline_outbox.sequence DESC LIMIT 1) AS latest_sequence,
          EXISTS (SELECT 1 FROM faultline_outbox
                  WHERE organization_id = $1 AND sequence = $2) AS cursor_retained
      `, [organizationId, afterSequence]);
      const rows = await client.query<{
        sequence: string;
        organization_id: string;
        topic: string;
        entity_id: string;
        payload: unknown;
        created_at: Date | string;
      }>(`
        SELECT sequence, organization_id, topic, entity_id, payload, created_at
        FROM faultline_outbox
        WHERE organization_id = $1 AND sequence > $2
        ORDER BY sequence
        LIMIT $3
      `, [organizationId, afterSequence, boundedLimit + 1]);
      await client.query("COMMIT");
      const latestSequence = optionalSequence(
        summary.rows[0]?.latest_sequence,
      );
      const cursorRetained = summary.rows[0]?.cursor_retained ?? false;
      const resetRequired = rows.rows.length > boundedLimit
        || !cursorRetained;
      return {
        events: resetRequired
          ? []
          : rows.rows.map((row) => ({
              sequence: Number(row.sequence),
              organizationId: row.organization_id,
              topic: row.topic,
              entityId: row.entity_id,
              payload: row.payload,
              createdAt: timestamp(row.created_at),
            })),
        resetRequired,
        ...(latestSequence ? { latestSequence } : {}),
      };
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

}
