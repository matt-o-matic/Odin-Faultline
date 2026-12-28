import { Pool } from "pg";
import { describe, expect, it } from "vitest";
import { PostgresStateBackend } from "./state-backend.js";
import { withSearchPath } from "./state-backend-test-fixtures.js";

const databaseUrl = process.env.FAULTLINE_TEST_DATABASE_URL;

describe.runIf(Boolean(databaseUrl))("Azure DevOps PostgreSQL migration", () => {
  it("backfills legacy Azure DevOps incident environments to production", async () => {
    const suffix = `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const schema = `faultline_migration_azure_environment_${suffix}`.replace(/[^a-z0-9_]/g, "_");
    // Migrated tables force row-level security; read them with the broker's all-tenant scope.
    const admin = new Pool({ connectionString: databaseUrl!, options: "-c faultline.organization_id=*" });
    let migrated: PostgresStateBackend | undefined;
    try {
      await admin.query(`CREATE SCHEMA "${schema}"`);
      await admin.query(`CREATE TABLE "${schema}".faultline_schema_migrations (version integer PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())`);
      await admin.query(`INSERT INTO "${schema}".faultline_schema_migrations (version) SELECT generate_series(1, 15)`);
      await admin.query(`CREATE TABLE "${schema}".faultline_incidents (organization_id text NOT NULL, id text NOT NULL, document jsonb NOT NULL, updated_at timestamptz NOT NULL, PRIMARY KEY (organization_id, id))`);
      await admin.query(`INSERT INTO "${schema}".faultline_incidents (organization_id, id, document, updated_at) VALUES ('org_test', 'inc_legacy_azure', '{"origin":"azure-devops","error":{"environment":"work-item"}}'::jsonb, now())`);
      await admin.query(`CREATE TABLE "${schema}".faultline_desired_states (organization_id text NOT NULL, id text NOT NULL, document jsonb NOT NULL, updated_at timestamptz NOT NULL, PRIMARY KEY (organization_id, id))`);
      await admin.query(`INSERT INTO "${schema}".faultline_desired_states (organization_id, id, document, updated_at) VALUES ('org_test', 'rev_existing', '{}'::jsonb, now())`);
      migrated = new PostgresStateBackend(withSearchPath(databaseUrl!, schema));

      await migrated.initialize({});

      const result = await admin.query<{ environment: string; version: number }>(`
        SELECT
          document#>>'{error,environment}' AS environment,
          (SELECT max(version) FROM "${schema}".faultline_schema_migrations) AS version
        FROM "${schema}".faultline_incidents
        WHERE id = 'inc_legacy_azure'
      `);
      expect(result.rows[0]).toMatchObject({ environment: "production", version: 24 });
    } finally {
      await migrated?.close();
      await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      await admin.end();
    }
  });
});
