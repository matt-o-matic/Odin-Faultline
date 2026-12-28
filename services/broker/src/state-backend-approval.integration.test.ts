import { Pool } from "pg";
import { describe, expect, it } from "vitest";
import { PostgresStateBackend } from "./state-backend.js";
import { withSearchPath } from "./state-backend-test-fixtures.js";

const databaseUrl = process.env.FAULTLINE_TEST_DATABASE_URL;

describe.runIf(Boolean(databaseUrl))("approval PostgreSQL migration", () => {
  it("repairs invalid approval resume identifiers created by schema version 16", async () => {
    const suffix = `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const schema = `faultline_migration_approval_${suffix}`.replace(/[^a-z0-9_]/g, "_");
    // Migrated tables force row-level security; read them with the broker's all-tenant scope.
    const admin = new Pool({ connectionString: databaseUrl!, options: "-c faultline.organization_id=*" });
    let migrated: PostgresStateBackend | undefined;
    try {
      await admin.query(`CREATE SCHEMA "${schema}"`);
      await admin.query(`CREATE TABLE "${schema}".faultline_schema_migrations (version integer PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())`);
      await admin.query(`INSERT INTO "${schema}".faultline_schema_migrations (version) SELECT generate_series(1, 16)`);
      await admin.query(`CREATE TABLE "${schema}".faultline_jobs (organization_id text NOT NULL, id text NOT NULL, document jsonb NOT NULL, updated_at timestamptz NOT NULL, PRIMARY KEY (organization_id, id))`);
      await admin.query(`INSERT INTO "${schema}".faultline_jobs (organization_id, id, document, updated_at) VALUES ('org_test', 'job_test', '{"pendingVerificationResume":{"id":"approval_resume_12345678"}}'::jsonb, now())`);
      await admin.query(`CREATE TABLE "${schema}".faultline_desired_states (organization_id text NOT NULL, id text NOT NULL, document jsonb NOT NULL, updated_at timestamptz NOT NULL, PRIMARY KEY (organization_id, id))`);
      await admin.query(`INSERT INTO "${schema}".faultline_desired_states (organization_id, id, document, updated_at) VALUES ('org_test', 'rev_existing', '{}'::jsonb, now())`);
      migrated = new PostgresStateBackend(withSearchPath(databaseUrl!, schema));

      await migrated.initialize({});

      const result = await admin.query<{ resume_id: string; version: number }>(`
        SELECT
          document#>>'{pendingVerificationResume,id}' AS resume_id,
          (SELECT max(version) FROM "${schema}".faultline_schema_migrations) AS version
        FROM "${schema}".faultline_jobs
        WHERE id = 'job_test'
      `);
      expect(result.rows[0]).toEqual({
        resume_id: "revalidate_12345678",
        version: 24,
      });
    } finally {
      await migrated?.close();
      await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      await admin.end();
    }
  });
});
