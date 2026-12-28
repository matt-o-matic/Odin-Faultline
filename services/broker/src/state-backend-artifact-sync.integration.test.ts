import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { syncNormalizedTables } from "./state-backend-sync.js";
import { withSearchPath } from "./state-backend-test-fixtures.js";

const databaseUrl = process.env.FAULTLINE_TEST_DATABASE_URL;
const schema = `faultline_migration_artifact_race_${randomUUID().replaceAll("-", "")}`;
let admin: Pool;
let pool: Pool;

describe.runIf(Boolean(databaseUrl))("artifact snapshot synchronization", () => {
  beforeAll(async () => {
    admin = new Pool({ connectionString: databaseUrl! });
    await admin.query(`CREATE SCHEMA ${schema}`);
    pool = new Pool({ connectionString: withSearchPath(databaseUrl!, schema) });
    await pool.query(`
      CREATE TABLE faultline_artifacts (
        organization_id text NOT NULL, id text NOT NULL,
        document jsonb NOT NULL, expires_at timestamptz NOT NULL,
        PRIMARY KEY (organization_id, id)
      );
      ALTER TABLE faultline_artifacts ENABLE ROW LEVEL SECURITY;
      ALTER TABLE faultline_artifacts FORCE ROW LEVEL SECURITY;
      CREATE POLICY tenant_scope ON faultline_artifacts USING (
        current_setting('faultline.organization_id', true) = '*'
        OR organization_id = current_setting('faultline.organization_id', true)
      );
    `);
  });

  afterAll(async () => {
    await pool?.end();
    try {
      await admin?.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    } finally {
      await admin?.end();
    }
  });

  it.each([
    { removeExisting: false, allTenants: false },
    { removeExisting: true, allTenants: false },
    { removeExisting: true, allTenants: true },
  ])("preserves a concurrent Odin insert: %j", async ({ removeExisting, allTenants }) => {
    const organizationId = `org_${randomUUID()}`;
    const artifact = (id: string, tenant = organizationId) => ({
      id, organizationId: tenant, category: "normalized-event",
      objectKey: `${tenant}/${id}`, byteLength: 1, sha256: "a".repeat(64),
      contentType: "application/json", createdAt: new Date().toISOString(),
      expiresAt: "2099-01-01T00:00:00.000Z",
    });
    const existing = artifact("existing");
    const concurrent = artifact("odin_evidence");
    const otherTenant = artifact("existing", `${organizationId}_other`);
    const upload = artifact("ordinary_upload");
    const client = await pool.connect();
    const peer = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT set_config('faultline.organization_id', $1, true)", [organizationId]);
      await syncNormalizedTables(client, { artifacts: [existing] }, organizationId,
        { artifacts: [] }, new Set(["artifacts"]));
      await client.query("COMMIT");

      await client.query("BEGIN");
      await client.query("SELECT set_config('faultline.organization_id', $1, true)",
        [allTenants ? "*" : organizationId]);
      const snapshot = await client.query<{ document: typeof existing }>(
        "SELECT document FROM faultline_artifacts WHERE organization_id = $1", [organizationId]);
      const before = { artifacts: snapshot.rows.map((row) => row.document) };

      await peer.query("BEGIN");
      await peer.query("SELECT set_config('faultline.organization_id', '*', true)");
      for (const entry of [concurrent, otherTenant]) {
        await peer.query("INSERT INTO faultline_artifacts VALUES ($1, $2, $3::jsonb, $4)",
          [entry.organizationId, entry.id, JSON.stringify(entry), entry.expiresAt]);
      }
      await peer.query("COMMIT");

      await syncNormalizedTables(client,
        { artifacts: [...(removeExisting ? [] : before.artifacts), upload] },
        allTenants ? undefined : organizationId, before, new Set(["artifacts"]));
      await client.query("COMMIT");

      await peer.query("BEGIN READ ONLY");
      await peer.query("SELECT set_config('faultline.organization_id', '*', true)");
      const stored = await peer.query<{ organization_id: string; id: string }>(
        "SELECT organization_id, id FROM faultline_artifacts WHERE organization_id = ANY($1::text[])",
        [[organizationId, otherTenant.organizationId]]);
      expect(stored.rows).toEqual(expect.arrayContaining([
        { organization_id: organizationId, id: concurrent.id },
        { organization_id: organizationId, id: upload.id },
        { organization_id: otherTenant.organizationId, id: otherTenant.id },
      ]));
      expect(stored.rows.some((row) => row.organization_id === organizationId && row.id === existing.id))
        .toBe(!removeExisting);
      expect(stored.rows).toHaveLength(removeExisting ? 3 : 4);
      await peer.query("COMMIT");
    } finally {
      await client.query("ROLLBACK");
      await peer.query("ROLLBACK");
      client.release();
      peer.release();
    }
  });
});
