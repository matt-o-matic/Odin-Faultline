import { Pool } from "pg";
import { describe, expect, it } from "vitest";
import { listPostgresRecentMergedJevCandidates } from "./state-backend-organization-discovery.js";
import { withSearchPath } from "./state-backend-test-fixtures.js";

const databaseUrl = process.env.FAULTLINE_TEST_DATABASE_URL;

describe.runIf(Boolean(databaseUrl))("Jev PostgreSQL retrospective selection", () => {
  it("selects the newest 20 distinct incidents with merged review requests", async () => {
    const schema = `faultline_migration_jev_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const admin = new Pool({ connectionString: databaseUrl! });
    const scoped = new Pool({ connectionString: withSearchPath(databaseUrl!, schema) });
    try {
      await admin.query(`CREATE SCHEMA "${schema}"`);
      await admin.query(`CREATE TABLE "${schema}".faultline_incidents (
        organization_id text NOT NULL, id text NOT NULL, document jsonb NOT NULL,
        updated_at timestamptz NOT NULL, PRIMARY KEY (organization_id, id))`);
      await admin.query(`CREATE TABLE "${schema}".faultline_jobs (
        organization_id text NOT NULL, id text NOT NULL, document jsonb NOT NULL,
        updated_at timestamptz NOT NULL, PRIMARY KEY (organization_id, id))`);
      for (let index = 0; index < 22; index += 1) {
        const at = new Date(Date.UTC(2026, 8, 1, 0, index)).toISOString();
        const incidentId = `inc_${index}`;
        await scoped.query(
          `INSERT INTO faultline_incidents (organization_id, id, document, updated_at)
           VALUES ($1, $2, $3::jsonb, $4)`,
          ["org_jev", incidentId, JSON.stringify({ id: incidentId,
            closure: { closedBy: "system:pr-merge", closedAt: at } }), at],
        );
        await scoped.query(
          `INSERT INTO faultline_jobs (organization_id, id, document, updated_at)
           VALUES ($1, $2, $3::jsonb, $4)`,
          ["org_jev", `job_${index}`, JSON.stringify({ id: `job_${index}`,
            incidentId, providerReferences: [{ kind: "pull-request",
              status: index === 21 ? "OPEN" : "MERGED" }] }), at],
        );
      }
      const result = await listPostgresRecentMergedJevCandidates(scoped, 20);
      expect(result).toHaveLength(20);
      expect(result[0]).toMatchObject({ incidentId: "inc_20", job: { id: "job_20" } });
      expect(result.at(-1)?.incidentId).toBe("inc_1");
    } finally {
      await scoped.end();
      await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      await admin.end();
    }
  });
});
