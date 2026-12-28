import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { expect, it } from "vitest";
import { RepositoryPolicySchema } from "@faultline/contracts";
import { BrokerStore } from "./store.js";
import { PostgresStateBackend } from "./state-backend.js";
import { withSearchPath } from "./state-backend-test-fixtures.js";

it.runIf(Boolean(process.env.FAULTLINE_TEST_DATABASE_URL))(
  "persists Odin mappings, artifacts and replay receipts across PostgreSQL brokers",
  async () => {
    const url = process.env.FAULTLINE_TEST_DATABASE_URL!;
    const admin = new Pool({ connectionString: url });
    const schema = `faultline_migration_odin_${randomUUID().replaceAll("-", "")}`;
    const backend = new PostgresStateBackend(withSearchPath(url, schema));
    const secondBackend = new PostgresStateBackend(withSearchPath(url, schema));
    try {
      await admin.query(`CREATE SCHEMA ${schema}`);
      const store = new BrokerStore(backend);
      await store.initialize();
      const desired = await store.saveProviderRegistration(
        {
          adapterId: "github",
          label: "GitHub",
          baseUrl: "https://github.com",
          enabled: true,
        },
        "test:admin",
        "org_test",
      );
      const binding = {
        adapterId: "github",
        registrationId: desired.configuration.providerRegistrations[0]!.id,
      };
      await store.publishRepositoryConfiguration(
        {
          expectedRevisionId: desired.revisionId,
          auditReason: "Test Odin mapping",
          configuration: {
            ...desired.configuration,
            repositories: [
              RepositoryPolicySchema.parse({
                slug: "acme/website",
                scm: binding,
                tracker: binding,
              }),
            ],
          },
        },
        "test:admin",
        "org_test",
      );
      const mapping = {
        label: "Website",
        odinTenantId: randomUUID(),
        odinProjectId: randomUUID(),
        repositorySlug: "acme/website",
        reporterOrigin: "https://bugs.example.com",
        enabled: true,
      };
      const created = await store.odin.save("org_test", "test:admin", mapping);
      const source = (await store.odin.authenticate(
        "org_test",
        created.source.id,
        created.token!,
      ))!;
      const second = new BrokerStore(secondBackend);
      await second.initialize();
      const report = {
        odinTenantId: mapping.odinTenantId,
        odinProjectId: mapping.odinProjectId,
        reportId: "same-report",
        description: "Checkout failed",
        reportUrl: "https://bugs.example.com/?reportId=same-report",
        capturedAt: new Date().toISOString(),
        priority: "Normal" as const,
        evidence: {},
      };
      const artifact = () => ({
        id: `art_${randomUUID()}`,
        organizationId: "org_test",
        category: "normalized-event" as const,
        objectKey: "test/object",
        byteLength: 10,
        sha256: "a".repeat(64),
        contentType: "application/json",
        createdAt: new Date().toISOString(),
        expiresAt: new Date(Date.now() + 86400_000).toISOString(),
      });
      const results = await Promise.all([
        store.odin.ingest(source, report, artifact()),
        second.odin.ingest(source, report, artifact()),
      ]);
      expect(results.map((result) => result.replayed).sort()).toEqual([
        false,
        true,
      ]);
      expect(results[0]!.receipt.incidentId).toBe(
        results[1]!.receipt.incidentId,
      );
      expect(
        (await second.getIncident(results[0]!.receipt.incidentId, "org_test"))
          ?.occurrences,
      ).toBe(1);
      // Odin's resolution poll and incident lookups read single rows, and stay tenant-scoped.
      await expect(second.odin.resolution(source, "same-report")).resolves.toEqual({
        reportId: "same-report", incidentId: results[0]!.receipt.incidentId, merged: false,
      });
      await expect(second.odin.resolution(source, "missing-report")).resolves.toBeUndefined();
      await expect(second.getIncident(results[0]!.receipt.incidentId, "org_other")).resolves.toBeUndefined();
      expect(
        await second.odin.authenticate("org_other", source.id, created.token!),
      ).toBeUndefined();
      const verifier = await admin.connect();
      let records;
      try {
        await verifier.query("BEGIN");
        await verifier.query(
          "SELECT set_config('faultline.organization_id', 'org_test', true)",
        );
        records = await verifier.query(
          `SELECT (SELECT count(*) FROM ${schema}.faultline_odin_receipts) AS receipts, (SELECT count(*) FROM ${schema}.faultline_artifacts) AS artifacts, (SELECT max(version) FROM ${schema}.faultline_schema_migrations) AS version`,
        );
        await verifier.query("COMMIT");
      } finally {
        verifier.release();
      }
      expect(records.rows[0]).toEqual({
        receipts: "1",
        artifacts: "1",
        version: 24,
      });
      const replay = await second.odin.ingest(
        source,
        { ...report, description: "Changed after the first send" },
        artifact(),
      );
      expect(replay.replayed).toBe(true);
      expect(replay.receipt.incidentId).toBe(results[0]!.receipt.incidentId);
      const distinct = await second.odin.ingest(
        source,
        { ...report, reportId: "another-report" },
        artifact(),
      );
      expect(distinct.replayed).toBe(false);
      expect(distinct.receipt.incidentId).not.toBe(results[0]!.receipt.incidentId);
      const restarted = new BrokerStore(secondBackend);
      await restarted.initialize();
      const afterRestart = await restarted.odin.ingest(source, report, artifact());
      expect(afterRestart.replayed).toBe(true);
      expect(afterRestart.receipt.incidentId).toBe(results[0]!.receipt.incidentId);
      for (const id of [distinct.receipt.incidentId, afterRestart.receipt.incidentId]) {
        const incident = await restarted.getIncident(id, "org_test");
        expect(incident?.occurrences).toBe(1);
        expect(incident?.duplicateOfIncidentId).toBeUndefined();
      }
    } finally {
      await backend.close();
      await secondBackend.close();
      await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
      await admin.end();
    }
  },
  30_000,
);
