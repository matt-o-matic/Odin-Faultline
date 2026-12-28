import { generateKeyPairSync, randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { CONTRACT_VERSION, type CommandEnvelope } from "@faultline/contracts";
import { PostgresStateBackend } from "./state-backend.js";
import { BrokerStore } from "./store.js";
import { OPEN_COMMAND_PREDICATE, STRANDED_FOLLOW_UP_PREDICATE } from "./state-backend-indexes.js";
import { DUE_JEV_ASSESSMENT_SQL } from "./state-backend-organization-discovery.js";

// The broker's recurring sweeps run on an idle Hub. Each must find its few
// candidates through an index rather than detoasting every tenant document.
const databaseUrl = process.env.FAULTLINE_TEST_DATABASE_URL;
const tenant = `org_idle_sweeps_${randomUUID()}`;
const settled = 300;
let backend: PostgresStateBackend;
let pool: Pool;

async function plan(sql: string, values: unknown[]): Promise<string> {
  const result = await pool.query<{ "QUERY PLAN": unknown }>(`EXPLAIN (FORMAT JSON) ${sql}`, values);
  return JSON.stringify(result.rows[0]!["QUERY PLAN"]);
}

describe.runIf(Boolean(databaseUrl))("idle broker sweeps on PostgreSQL", () => {
  beforeAll(async () => {
    backend = new PostgresStateBackend(databaseUrl!);
    await backend.initialize({ schemaVersion: 13 });
    // The Jev sweep reads across tenants, so use the broker's all-tenant scope; tenant tables force row-level security.
    pool = new Pool({ connectionString: databaseUrl!, options: "-c faultline.organization_id=*" });
    const insert = (table: string, id: string, document: Record<string, unknown>, updatedAt = "2001-01-01T00:00:00Z") =>
      pool.query(`INSERT INTO ${table} (organization_id, id, document, updated_at) VALUES ($1, $2, $3, $4)`,
        [tenant, id, { id, organizationId: tenant, ...document }, updatedAt]);
    for (let index = 0; index < settled; index += 1) {
      await insert("faultline_incidents", `inc_settled_${index}`, { state: "closed",
        ...(index % 3 ? { jevAssessments: [{ id: `jev_settled_${index}`, status: "complete" }] } : {}) });
      await insert("faultline_jobs", `job_settled_${index}`, { incidentId: `inc_settled_${index}`,
        ...(index % 2 ? { state: "cancelled", pendingEngineFollowUp: { kind: "continue" } } : { state: "complete" }) });
      await insert("faultline_triage_tasks", `tri_settled_${index}`, { incidentId: `inc_settled_${index}`, state: "completed" });
      await insert("faultline_commands", `cmd_settled_${index}`, { state: index % 2 ? "succeeded" : "expired" });
    }
    await insert("faultline_incidents", "inc_exhausted", { jevAssessments: [{ id: "jev_exhausted", status: "pending", attempts: 3 }] }, "2000-01-01T00:00:00Z");
    await insert("faultline_incidents", "inc_later", { jevAssessments: [{ id: "jev_later", status: "pending", attempts: 1, retryAt: "2999-01-01T00:00:00.000Z" }] }, "2000-01-02T00:00:00Z");
    await insert("faultline_incidents", "inc_fresh", { jevAssessments: [{ id: "jev_fresh", status: "running", updatedAt: "2999-01-01T00:00:00.000Z" }] }, "2000-01-03T00:00:00Z");
    await insert("faultline_incidents", "inc_due", { jevAssessments: [{ id: "jev_done", status: "complete" }, { id: "jev_due", status: "pending", attempts: 0 }] }, "2000-01-04T00:00:00Z");
    await insert("faultline_incidents", "inc_stale", { jevAssessments: [{ id: "jev_stale", status: "running", updatedAt: "2000-01-05T00:00:00.000Z" }] }, "2000-01-05T00:00:00Z");
    await insert("faultline_incidents", "inc_open", { state: "open" });
    await insert("faultline_jobs", "job_stranded", { incidentId: "inc_open", state: "failed", pendingEngineFollowUp: { kind: "continue" } });
    await insert("faultline_jobs", "job_claimed", { incidentId: "inc_open", state: "running", claimedBy: "dev_one", pendingEngineFollowUp: { kind: "continue" } });
    await insert("faultline_jobs", "job_queued", { incidentId: "inc_open", state: "queued", pendingEngineFollowUp: { kind: "continue" } });
    await insert("faultline_triage_tasks", "tri_expired", { incidentId: "inc_open", state: "claimed", leaseExpiresAt: "2000-01-01T00:00:00.000Z" });
    await insert("faultline_triage_tasks", "tri_leased", { incidentId: "inc_open", state: "claimed", leaseExpiresAt: "2999-01-01T00:00:00.000Z" });
    await insert("faultline_triage_tasks", "tri_queued", { incidentId: "inc_open", state: "queued", createdAt: "2000-01-01T00:00:00.000Z" });
    await insert("faultline_commands", "cmd_leased", { state: "leased" });
    for (const table of ["faultline_incidents", "faultline_jobs", "faultline_triage_tasks", "faultline_commands"]) {
      await pool.query(`ANALYZE ${table}`);
    }
  });

  afterAll(async () => {
    for (const table of ["faultline_incidents", "faultline_jobs", "faultline_triage_tasks", "faultline_commands"]) {
      await pool?.query(`DELETE FROM ${table} WHERE organization_id = $1`, [tenant]);
    }
    await pool?.end();
    await backend?.close();
  });

  it("claims the oldest due Jev assessment and skips exhausted, deferred, and fresh running ones", async () => {
    const now = new Date().toISOString();
    const staleBefore = new Date(Date.now() - 60_000).toISOString();
    await expect(backend.nextDueJevAssessmentRef(now, staleBefore))
      .resolves.toEqual({ organizationId: tenant, incidentId: "inc_due", assessmentId: "jev_due" });
    await pool.query("UPDATE faultline_incidents SET document = jsonb_set(document, '{jevAssessments,1,status}', '\"complete\"') WHERE organization_id = $1 AND id = 'inc_due'", [tenant]);
    await expect(backend.nextDueJevAssessmentRef(now, staleBefore))
      .resolves.toEqual({ organizationId: tenant, incidentId: "inc_stale", assessmentId: "jev_stale" });
  });

  it("finds stranded follow-ups, expired triage leases, queued triage, and open commands", async () => {
    await expect(backend.listStrandedEngineFollowUpJobRefs(tenant))
      .resolves.toEqual([{ jobId: "job_stranded", incidentId: "inc_open" }]);
    await expect(backend.listExpiredTriageTaskLeaseRefs(tenant, new Date().toISOString()))
      .resolves.toEqual([{ taskId: "tri_expired" }]);
    const dispatch = await backend.readDeveloperDispatchDocument(tenant) as Record<string, Array<{ id: string }>>;
    expect(dispatch.triageTasks!.map((task) => task.id)).toEqual(["tri_queued"]);
    expect(dispatch.commands!.map((command) => command.id)).toEqual(["cmd_leased"]);
  });

  it("reads only the requested rows of a collection", async () => {
    const read = (ids: string[]) => backend.read({ organizationId: tenant, collections: ["commands"], ids: { commands: ids } })
      .then((document) => (document as { commands: Array<{ id: string }> }).commands.map((command) => command.id));
    await expect(read(["cmd_leased", "cmd_settled_1", "cmd_other_tenant"])).resolves.toEqual(expect.arrayContaining(["cmd_leased", "cmd_settled_1"]));
    await expect(read(["cmd_leased", "cmd_settled_1"]).then((ids) => ids.length)).resolves.toBe(2);
    await expect(read([])).resolves.toEqual([]);
  });

  it("leases commands from the current station policy without hydrating configuration history", async () => {
    const organizationId = `org_lease_${randomUUID()}`;
    const store = new BrokerStore(backend);
    await store.getRepositoryDesiredState(organizationId);
    const tenantPool = new Pool({ connectionString: databaseUrl!, options: `-c faultline.organization_id=${organizationId}` });
    try {
      const enrollment = await store.createEnrollmentToken({ organizationId, agentType: "developer", actor: "portal:Admin" });
      const enrolled = await store.enrollAgent({
        enrollmentToken: enrollment.token, displayName: "Lease station",
        publicKeyJwk: generateKeyPairSync("ed25519").publicKey.export({ format: "jwk" }) as Record<string, unknown>,
        platform: { os: "linux", architecture: "x64", version: "test" },
        capabilities: [{ id: "developer.status", version: 1 }], supportedContractVersions: [CONTRACT_VERSION],
      });
      const agent = (await store.setAgentStatus(organizationId, enrolled.id, "active", "portal:Admin"))!;
      await store.createCommand({
        schemaVersion: CONTRACT_VERSION, commandId: `cmd_${randomUUID()}`, organizationId,
        target: { kind: "pool", agentType: "developer", requiredCapabilities: ["developer.status"] },
        type: "developer.status.refresh", payload: { type: "developer.status.refresh", data: {} },
        requestedBy: "portal:Admin", requestedAt: new Date().toISOString(), idempotencyKey: `lease-${randomUUID()}`,
        correlationId: "cor_lease", traceId: "trace_lease", approvalIds: [],
      } satisfies CommandEnvelope);
      // A whole-history read would hydrate this revision and refuse to parse it.
      await tenantPool.query(`INSERT INTO faultline_desired_states (organization_id, id, document, updated_at)
        VALUES ($1, 'historical-invalid', $2, '2000-01-01')`,
      [organizationId, { organizationId, revisionId: "historical-invalid", configuration: "not loaded" }]);
      await expect(store.leaseNextCommand(agent, 60)).resolves.toMatchObject({ state: "leased", leasedBy: agent.id });
    } finally {
      for (const table of ["faultline_command_attempts", "faultline_commands", "faultline_audits", "faultline_agent_sessions",
        "faultline_access_tokens", "faultline_enrollment_tokens", "faultline_device_endpoints", "faultline_agents", "faultline_desired_states"]) {
        await tenantPool.query(`DELETE FROM ${table} WHERE organization_id = $1`, [organizationId]);
      }
      await tenantPool.end();
    }
  });

  it("plans every sweep on an index instead of scanning tenant documents", async () => {
    const now = new Date().toISOString();
    const plans = {
      faultline_incidents_jev_open_idx: await plan(DUE_JEV_ASSESSMENT_SQL, [now, now]),
      faultline_jobs_stranded_follow_up_idx: await plan(
        `SELECT id FROM faultline_jobs WHERE organization_id = $1 AND ${STRANDED_FOLLOW_UP_PREDICATE} ORDER BY id LIMIT 100`, [tenant]),
      faultline_commands_open_idx: await plan(
        `SELECT document FROM faultline_commands WHERE organization_id = $1 AND ${OPEN_COMMAND_PREDICATE} ORDER BY id`, [tenant]),
      faultline_triage_tasks_open_idx: await plan(
        "SELECT id FROM faultline_triage_tasks WHERE organization_id = $1 AND document->>'state' = 'claimed'", [tenant]),
    };
    for (const [index, text] of Object.entries(plans)) {
      expect(text, index).toContain(index);
      expect(text, index).not.toContain("\"Seq Scan\"");
    }
  });
});
