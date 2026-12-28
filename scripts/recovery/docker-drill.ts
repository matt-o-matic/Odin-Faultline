import { createHash } from "node:crypto";
import { spawn, type ChildProcess } from "node:child_process";
import {
  mkdir,
  readFile,
  writeFile,
} from "node:fs/promises";
import { join, resolve } from "node:path";
import {
  ApprovalRecordSchema,
  ArtifactRecordSchema,
  AuditEventSchema,
  CommandRecordSchema,
  CONTRACT_VERSION,
  IncidentSchema,
  InvestigationJobSchema,
  PortalSessionRecordSchema,
  RepositoryConfigurationSchema,
  TenantMembershipSchema,
} from "@faultline/contracts";
import { Pool } from "pg";
import { runBackupOperation } from "./backup-operation.js";
import { runRestoreOperation } from "./restore-operation.js";
import {
  createRepositoryRevision,
  emptyData,
} from "../../services/broker/src/store-data.js";
import { PostgresStateBackend } from "../../services/broker/src/state-backend.js";

const databaseUrl = requiredEnvironment("DATABASE_URL");
const unrelatedDatabaseUrl = requiredEnvironment("UNRELATED_DATABASE_URL");
const workRoot = resolve(requiredEnvironment("RECOVERY_WORK_ROOT"));
const artifactRoot = resolve(workRoot, "artifacts");
const backupRoot = resolve(workRoot, "backups");
const originalBackup = resolve(backupRoot, "original");
const successRollback = resolve(backupRoot, "pre-success");
const failedRollback = resolve(backupRoot, "pre-failed");
const organizationId = "org_recovery_drill";
const databaseName = "faultline_recovery_test";
const now = "2026-07-24T12:00:00.000Z";
const artifactObjectKey =
  `${organizationId}/2026-07-24/recovery-evidence.txt`;
const artifactPath = resolve(artifactRoot, artifactObjectKey);

await mkdir(join(workRoot, "broker"), { recursive: true });
await mkdir(resolve(artifactPath, ".."), { recursive: true });
await mkdir(backupRoot, { recursive: true });
await initializeAndSeed();
await seedUnrelatedDatabase();

let broker: ChildProcess | undefined = await startBroker();
await stopBroker(broker);
broker = undefined;

const recoveryEnvironment = {
  ...process.env,
  NODE_ENV: "production",
  FAULTLINE_COMPATIBILITY_MODE: "false",
  FAULTLINE_ARTIFACT_DIR: artifactRoot,
  DATABASE_URL: databaseUrl,
  DATABASE_URL_FILE: undefined,
  FAULTLINE_DATA_FILE: undefined,
};
const original = await runBackupOperation({
  output: originalBackup,
  environment: recoveryEnvironment,
  cwd: workRoot,
});
const serializedManifest = await readFile(
  resolve(originalBackup, "manifest.json"),
  "utf8",
);
if (serializedManifest.includes(new URL(databaseUrl).password)) {
  throw new Error("Recovery manifest exposed the database credential.");
}
await expectFailure(
  runBackupOperation({
    output: originalBackup,
    environment: recoveryEnvironment,
    cwd: workRoot,
  }),
  "immutable backup no-overwrite",
);
await destructiveFixtureMutation("mutated-before-success");
await runRestoreOperation({
  source: originalBackup,
  rollbackOutput: successRollback,
  expectedDatabase: databaseName,
  expectedArtifactRoot: artifactRoot,
  confirmedOverwrite: true,
  environment: recoveryEnvironment,
  cwd: workRoot,
});

broker = await startBroker();
await verifyRecoveredState(false);
await stopBroker(broker);
broker = undefined;

await addSurvivorState();
await writeFile(artifactPath, "artifact-before-failed-health");
await expectFailure(runRestoreOperation({
  source: originalBackup,
  rollbackOutput: failedRollback,
  expectedDatabase: databaseName,
  expectedArtifactRoot: artifactRoot,
  confirmedOverwrite: true,
  healthUrl: "http://127.0.0.1:9680/health",
  environment: recoveryEnvironment,
  cwd: workRoot,
}), "automatic health rollback");
broker = await startBroker();
await verifyRecoveredState(true);
await stopBroker(broker);
broker = undefined;

await verifyMigrationTransactionRollback();
await verifyUnrelatedDatabase();

process.stdout.write([
  "Disposable Faultline recovery drill passed:",
  `- backup ${original.manifest.backupId} used PostgreSQL custom format and hashed local artifacts`,
  "- no-overwrite, manifest secrecy, and pre-mutation integrity gates passed",
  "- incidents, queued work, commands, approvals, configuration, identity/session state, audit, and artifact metadata survived",
  "- artifact bytes survived and broker health passed after restart",
  "- a failed post-restore health probe restored the prior database and artifact tree",
  "- a forced schema migration failure rolled back its transaction",
  "- the unrelated database marker remained unchanged",
].join("\n") + "\n");

async function initializeAndSeed(): Promise<void> {
  const artifactContent = Buffer.from("artifact-original", "utf8");
  await writeFile(artifactPath, artifactContent);
  const backend = new PostgresStateBackend(databaseUrl);
  await backend.initialize(emptyData());
  const data = emptyData();
  const error = {
    organizationId,
    source: "flat-file" as const,
    service: "recovery-api",
    environment: "production",
    severity: "error" as const,
    message: "Recovery drill production error",
    occurredAt: now,
    repository: { slug: "acme/recovery" },
    attributes: {},
  };
  data.incidents.push(IncidentSchema.parse({
    id: "inc_recovery",
    organizationId,
    correlationId: "cor_recovery",
    traceId: "trace_recovery",
    fingerprint: "recovery-fingerprint",
    status: "investigating",
    severity: "error",
    title: "Recovery drill error",
    error,
    occurrences: 2,
    firstSeenAt: now,
    lastSeenAt: now,
    timeline: [],
  }));
  data.jobs.push(InvestigationJobSchema.parse({
    id: "job_recovery",
    organizationId,
    correlationId: "cor_recovery",
    traceId: "trace_recovery",
    incidentId: "inc_recovery",
    state: "queued",
    createdAt: now,
    updatedAt: now,
  }));
  data.commands.push(CommandRecordSchema.parse({
    organizationId,
    envelope: {
      schemaVersion: CONTRACT_VERSION,
      commandId: "cmd_recovery",
      organizationId,
      target: {
        kind: "pool",
        agentType: "developer",
        requiredCapabilities: [],
      },
      type: "agent.status.refresh",
      payload: { type: "agent.status.refresh", data: {} },
      requestedBy: "oidc:recovery-admin",
      requestedAt: now,
      idempotencyKey: "recovery-command-idempotency",
      correlationId: "cor_recovery",
      traceId: "trace_recovery",
      approvalIds: [],
    },
    state: "queued",
    attempts: 0,
    updatedAt: now,
  }));
  data.approvals.push(ApprovalRecordSchema.parse({
    id: "apr_recovery",
    organizationId,
    jobId: "job_recovery",
    incidentId: "inc_recovery",
    repositorySlug: "acme/recovery",
    type: "change-request-publication",
    status: "pending",
    requestedBy: "dev_recovery_developer",
    requestedAt: now,
    summary: "Publish the recovery drill change request.",
  }));
  data.repositoryDesiredStates.push(createRepositoryRevision(
    RepositoryConfigurationSchema.parse({ repositories: [] }),
    "oidc:recovery-admin",
    organizationId,
    undefined,
    "Recovery drill configuration",
  ));
  data.tenantMemberships.push(TenantMembershipSchema.parse({
    membershipId: "mem_recoverydrillmembership0001",
    organizationId,
    issuer: "https://identity.recovery.invalid",
    subject: "recovery-admin",
    displayName: "Recovery Admin",
    email: "recovery@example.invalid",
    roles: ["tenant-admin"],
    providerRoles: ["tenant-admin"],
    roleSource: "provider",
    status: "active",
    createdAt: now,
    updatedAt: now,
    lastAuthenticatedAt: now,
  }));
  data.portalSessions.push(PortalSessionRecordSchema.parse({
    sessionId: "pss_recoverydrillportalsession0001",
    organizationId,
    membershipId: "mem_recoverydrillmembership0001",
    tokenHash: "a".repeat(43),
    createdAt: now,
    lastSeenAt: now,
    idleTimeoutSeconds: 3_600,
    idleExpiresAt: "2026-07-24T13:00:00.000Z",
    absoluteExpiresAt: "2026-07-25T12:00:00.000Z",
  }));
  data.artifacts.push(ArtifactRecordSchema.parse({
    id: "art_recovery",
    organizationId,
    category: "verification-output",
    operationKey: "recovery-artifact-operation",
    incidentId: "inc_recovery",
    jobId: "job_recovery",
    objectKey: artifactObjectKey,
    contentType: "text/plain",
    byteLength: artifactContent.byteLength,
    sha256: createHash("sha256").update(artifactContent).digest("hex"),
    createdAt: now,
    expiresAt: "2026-08-23T12:00:00.000Z",
  }));
  data.audits.push(AuditEventSchema.parse({
    id: "aud_recovery",
    organizationId,
    actor: "oidc:recovery-admin",
    action: "recovery.fixture.seed",
    targetType: "organization",
    targetId: organizationId,
    outcome: "succeeded",
    at: now,
  }));
  await backend.write(data);
  await backend.close?.();
}

async function destructiveFixtureMutation(marker: string): Promise<void> {
  const pool = new Pool({ connectionString: databaseUrl });
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT set_config('faultline.organization_id', '*', true)");
    for (const table of tenantTables()) {
      await client.query(
        `DELETE FROM ${table} WHERE organization_id = $1`,
        [organizationId],
      );
    }
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
    await pool.end();
  }
  await writeFile(artifactPath, marker);
}

async function addSurvivorState(): Promise<void> {
  const pool = new Pool({ connectionString: databaseUrl });
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT set_config('faultline.organization_id', '*', true)");
    await client.query(
      "INSERT INTO faultline_audits (organization_id, id, document, created_at) VALUES ($1, $2, $3::jsonb, $4::timestamptz)",
      [
        organizationId,
        "aud_survives_failed_restore",
        JSON.stringify({
          id: "aud_survives_failed_restore",
          organizationId,
          actor: "oidc:recovery-admin",
          action: "recovery.rollback.survivor",
          targetType: "organization",
          targetId: organizationId,
          outcome: "succeeded",
          at: now,
        }),
        now,
      ],
    );
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
    await pool.end();
  }
}

async function verifyRecoveredState(expectSurvivor: boolean): Promise<void> {
  const backend = new PostgresStateBackend(databaseUrl);
  const data = await backend.read({ organizationId });
  await backend.close?.();
  const document = data as ReturnType<typeof emptyData>;
  const required = [
    ["incidents", "inc_recovery"],
    ["jobs", "job_recovery"],
    ["commands", "cmd_recovery"],
    ["approvals", "apr_recovery"],
    ["repositoryDesiredStates", organizationId],
    ["tenantMemberships", "mem_recoverydrillmembership0001"],
    ["portalSessions", "pss_recoverydrillportalsession0001"],
    ["artifacts", "art_recovery"],
    ["audits", "aud_recovery"],
  ] as const;
  for (const [collection, id] of required) {
    const values = document[collection] as Array<Record<string, unknown>>;
    const present = values.some((value) =>
      Object.values(value).includes(id)
      || (collection === "commands"
        && (value.envelope as { commandId?: string })?.commandId === id));
    if (!present) {
      throw new Error(`Recovered state is missing ${collection}/${id}.`);
    }
  }
  const survivor = document.audits.some((audit) =>
    audit.id === "aud_survives_failed_restore");
  if (survivor !== expectSurvivor) {
    throw new Error("Failed-health rollback survivor state is incorrect.");
  }
  const expectedArtifact = expectSurvivor
    ? "artifact-before-failed-health"
    : "artifact-original";
  if (await readFile(artifactPath, "utf8") !== expectedArtifact) {
    throw new Error("Recovered artifact bytes are incorrect.");
  }
}

async function verifyMigrationTransactionRollback(): Promise<void> {
  const schema = "faultline_migration_failure";
  const pool = new Pool({ connectionString: databaseUrl });
  await pool.query(`CREATE SCHEMA ${schema}`);
  await pool.query(`CREATE TABLE ${schema}.faultline_jobs (broken text)`);
  const url = new URL(databaseUrl);
  url.searchParams.set("options", `-c search_path=${schema}`);
  const backend = new PostgresStateBackend(url.toString());
  await expectFailure(
    backend.initialize(emptyData()),
    "transactional migration failure",
  );
  await backend.close?.();
  const result = await pool.query<{ migrations: string | null; jobs: string | null }>(
    "SELECT to_regclass($1)::text AS migrations, to_regclass($2)::text AS jobs",
    [
      `${schema}.faultline_schema_migrations`,
      `${schema}.faultline_jobs`,
    ],
  );
  if (result.rows[0]?.migrations !== null
    || result.rows[0]?.jobs !== `${schema}.faultline_jobs`) {
    throw new Error("Failed schema migration did not roll its transaction back.");
  }
  await pool.query(`DROP SCHEMA ${schema} CASCADE`);
  await pool.end();
}

async function seedUnrelatedDatabase(): Promise<void> {
  const pool = new Pool({ connectionString: unrelatedDatabaseUrl });
  await pool.query("CREATE TABLE unrelated_marker (value text PRIMARY KEY)");
  await pool.query(
    "INSERT INTO unrelated_marker (value) VALUES ('must-survive')",
  );
  await pool.end();
}

async function verifyUnrelatedDatabase(): Promise<void> {
  const pool = new Pool({ connectionString: unrelatedDatabaseUrl });
  const result = await pool.query<{ value: string }>(
    "SELECT value FROM unrelated_marker",
  );
  await pool.end();
  if (result.rows[0]?.value !== "must-survive") {
    throw new Error("Recovery modified the unrelated database.");
  }
}

async function startBroker(): Promise<ChildProcess> {
  const child = spawn(
    process.execPath,
    [resolve("services/broker/dist/index.js")],
    {
      cwd: resolve("."),
      env: {
        ...process.env,
        NODE_ENV: "test",
        DATABASE_URL: databaseUrl,
        DATABASE_URL_FILE: undefined,
        FAULTLINE_COMPATIBILITY_MODE: "false",
        FAULTLINE_BROKER_PORT: "9680",
        FAULTLINE_BIND_HOST: "127.0.0.1",
        FAULTLINE_PROJECT_ROOT: resolve(workRoot, "broker"),
        FAULTLINE_ARTIFACT_DIR: artifactRoot,
        LOG_LEVEL: "silent",
      },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  let output = "";
  child.stdout?.on("data", (chunk: Buffer) => {
    output += chunk.toString();
  });
  child.stderr?.on("data", (chunk: Buffer) => {
    output += chunk.toString();
  });
  const deadline = Date.now() + 120_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(
        `Broker exited during recovery drill startup: ${output.slice(-4_000)}`,
      );
    }
    try {
      const response = await fetch("http://127.0.0.1:9680/health");
      if (response.ok) return child;
    } catch {
      // Startup is still in progress.
    }
    await delay(100);
  }
  await stopBroker(child);
  throw new Error(`Broker recovery health timed out: ${output.slice(-4_000)}`);
}

async function stopBroker(child: ChildProcess | undefined): Promise<void> {
  if (!child || child.exitCode !== null) return;
  child.kill("SIGTERM");
  const exited = await Promise.race([
    new Promise<boolean>((resolveExit) =>
      child.once("exit", () => resolveExit(true))),
    delay(10_000).then(() => false),
  ]);
  if (!exited && child.exitCode === null) {
    child.kill("SIGKILL");
    await new Promise<void>((resolveExit) =>
      child.once("exit", () => resolveExit()));
  }
}

function tenantTables(): string[] {
  return [
    "faultline_incidents",
    "faultline_jobs",
    "faultline_commands",
    "faultline_approvals",
    "faultline_desired_states",
    "faultline_tenant_memberships",
    "faultline_portal_sessions",
    "faultline_artifacts",
    "faultline_audits",
  ];
}

async function expectFailure(
  operation: Promise<unknown>,
  label: string,
): Promise<void> {
  try {
    await operation;
  } catch {
    return;
  }
  throw new Error(`${label} unexpectedly succeeded.`);
}

function requiredEnvironment(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`${name} is required by the recovery drill.`);
  return value;
}

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolveDelay) => setTimeout(resolveDelay, milliseconds));
}
