import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Pool } from "pg";
import { brokerStore, observedError, withSearchPath } from "./state-backend-test-fixtures.js";
import { PostgresStateBackend } from "./state-backend.js";
import { CLAIM_OUTBOX_SQL, prunePostgresOutbox } from "./state-backend-outbox.js";
import { isPushOutboxEvent, pushNotice } from "./mobile-push.js";
import { outboxEventName } from "./outbox-events.js";
import type { BrokerStore } from "./store.js";

const databaseUrl = process.env.FAULTLINE_TEST_DATABASE_URL;
const integration = describe.runIf(Boolean(databaseUrl));
const organizationId =
  `org_outbox_noop_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
const schema = `faultline_migration_${organizationId}`;
let backend: PostgresStateBackend;
let store: BrokerStore;
let probe: Pool;
let schemaAdmin: Pool;

integration("PostgreSQL outbox change detection", () => {
  beforeAll(async () => {
    schemaAdmin = new Pool({ connectionString: databaseUrl! });
    await schemaAdmin.query(`CREATE SCHEMA ${schema}`);
    const scopedUrl = withSearchPath(databaseUrl!, schema);
    backend = new PostgresStateBackend(scopedUrl);
    store = brokerStore(backend);
    probe = new Pool({ connectionString: scopedUrl });
    await store.initialize();
  });

  afterAll(async () => {
    await backend?.close();
    await probe?.end();
    try {
      await schemaAdmin?.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    } finally {
      await schemaAdmin?.end();
    }
  });

  it("does not publish or rewrite records when only object key order differs", async () => {
    await store.recordError(observedError(
      organizationId,
      `noop-${Date.now()}`,
    ));
    const before = await snapshot();

    await backend.transaction(
      (current) => ({
        document: reverseObjectKeys(current),
        result: undefined,
      }),
      { organizationId },
    );

    expect(await snapshot()).toEqual(before);
  });

  it("does not republish completed deletion records during an artifact upload", async () => {
    const now = new Date().toISOString();
    await backend.transaction((current) => ({
      document: {
        ...current as Record<string, unknown>,
        artifactDeletionJobs: [{
          id: "del_outbox_regression",
          organizationId,
          artifactId: "art_deleted_regression",
          category: "raw-log",
          state: "completed",
          attempts: 1,
          createdAt: now,
          updatedAt: now,
          completedAt: now,
        }],
      },
      result: undefined,
    }), { organizationId, locks: [{ collection: "artifactDeletionJobs" }] });
    const before = await snapshot();
    const artifact = await store.createArtifact({
      organizationId,
      actor: "developer:outbox-test",
      category: "raw-log",
      objectKey: `${organizationId}/upload.log`,
      contentType: "text/plain",
      byteLength: 99,
      sha256: "b".repeat(64),
      expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
    });
    const replay = await backend.readOutboxEvents(
      organizationId,
      before.latestSequence,
    );
    expect(replay.resetRequired).toBe(false);
    expect(replay.events.filter((event) => event.topic.startsWith("artifactDeletionJobs."))).toEqual([]);
    expect(await store.getArtifact(organizationId, artifact.id)).toMatchObject({ id: artifact.id });
  });

  it("prunes obsolete events without acknowledgements and preserves undelivered push topics", async () => {
    const client = await probe.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT set_config('faultline.organization_id', $1, true)", [organizationId]);
      await client.query(`
        INSERT INTO faultline_outbox
          (organization_id, topic, entity_id, payload, created_at, published_at, dead_lettered_at)
        SELECT $1, topic, entity_id, '{"state":"failed","status":"pending"}'::jsonb
          || CASE WHEN topic = 'agents.changed' THEN '{"status":"revoked"}'::jsonb ELSE '{}'::jsonb END, now() - age,
          CASE WHEN published THEN now() ELSE NULL END,
          CASE WHEN dead_letter_age IS NOT NULL THEN now() - dead_letter_age ELSE NULL END
        FROM (VALUES
          ('incidents.changed', 'expire-unpublished', interval '8 days', false, NULL::interval),
          ('jobs.changed', 'expire-published', interval '8 days', true, NULL::interval),
          ('approvals.changed', 'expire-dead-letter', interval '40 days', false, interval '31 days'),
          ('incidents.changed', 'keep-replay', interval '6 days', false, NULL::interval),
          ('incidents.changed', 'keep-dead-letter', interval '40 days', false, interval '29 days'),
          ('incidents.created', 'keep-incident-push', interval '40 days', false, NULL::interval),
          ('jobs.changed', 'keep-job-push', interval '40 days', false, NULL::interval),
          ('approvals.changed', 'keep-approval-push', interval '40 days', false, NULL::interval),
          ('agents.changed', 'keep-agent-push', interval '40 days', false, NULL::interval)
        ) AS fixtures(topic, entity_id, age, published, dead_letter_age)
      `, [organizationId]);
      await client.query("COMMIT");
      await backend.claimOutbox(100);
      await client.query("BEGIN READ ONLY");
      await client.query("SELECT set_config('faultline.organization_id', $1, true)", [organizationId]);
      const retained = await client.query<{ entity_id: string }>(`
        SELECT entity_id FROM faultline_outbox
        WHERE organization_id = $1 AND (entity_id LIKE 'keep-%' OR entity_id LIKE 'expire-%')
        ORDER BY entity_id
      `, [organizationId]);
      await client.query("COMMIT");
      expect(retained.rows.map((row) => row.entity_id)).toEqual([
        "keep-agent-push", "keep-approval-push", "keep-dead-letter",
        "keep-incident-push", "keep-job-push", "keep-replay",
      ]);
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }
  });

  it("resets replay for missing or foreign cursors and overflow, while retaining tenant bounds", async () => {
    const client = await probe.connect();
    const tenant = `${organizationId}_replay`;
    try {
      await client.query("BEGIN");
      await client.query("SELECT set_config('faultline.organization_id', '*', true)");
      const inserted = await client.query<{ sequence: string }>(`
        INSERT INTO faultline_outbox (sequence, organization_id, topic, entity_id, payload)
        VALUES (8000001, $1, 'incidents.changed', 'cursor', '{}'),
               (8000002, $2, 'incidents.changed', 'foreign', '{}'),
               (9000000, $1, 'incidents.changed', 'next', '{}'),
               (10000000, $1, 'incidents.changed', 'latest', '{}')
        RETURNING sequence
      `, [tenant, `${tenant}_other`]);
      await client.query("COMMIT");
      const [cursor, foreign, next, latest] = inserted.rows.map((row) => Number(row.sequence));
      const replay = await backend.readOutboxEvents(tenant, cursor!, 2);
      expect(replay).toMatchObject({ resetRequired: false, latestSequence: latest });
      expect(replay.events.map((event) => event.sequence)).toEqual([next, latest]);
      await expect(backend.readOutboxEvents(tenant, cursor!, 1)).resolves.toMatchObject({
        resetRequired: true, events: [], latestSequence: latest,
      });
      await expect(backend.readOutboxEvents(tenant, foreign!, 2)).resolves.toMatchObject({
        resetRequired: true, events: [], latestSequence: latest,
      });
      await expect(backend.readOutboxEvents(tenant, latest! + 100, 2)).resolves.toMatchObject({
        resetRequired: true, events: [], latestSequence: latest,
      });
      await expect(backend.readOutboxEvents(tenant, latest!, 2)).resolves.toMatchObject({
        resetRequired: false, events: [], latestSequence: latest,
      });
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }
  });

  it("drains expired rows in bounded batches", async () => {
    const client = await probe.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT set_config('faultline.organization_id', $1, true)", [organizationId]);
      await client.query(`
        INSERT INTO faultline_outbox (organization_id, topic, entity_id, payload, created_at)
        SELECT $1, 'artifactDeletionJobs.changed', 'expired-' || n, '{}', now() - interval '8 days'
        FROM generate_series(1, 5) AS n
      `, [organizationId]);
      await client.query("COMMIT");
      await expect(prunePostgresOutbox(probe, 2)).resolves.toBe(2);
      await expect(prunePostgresOutbox(probe, 2)).resolves.toBe(2);
      await expect(prunePostgresOutbox(probe, 2)).resolves.toBe(1);
      await expect(prunePostgresOutbox(probe, 2)).resolves.toBe(0);
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }
  });

  it("preserves exactly the undelivered events that can produce a mobile notice", async () => {
    const fixtures = [
      { topic: "incidents.created", payload: {} },
      { topic: "incidents.changed", payload: {} },
      ...["created", "changed"].flatMap((action) =>
        ["queued", "running", "complete", "failed", "possible-duplicate"].map((state) => ({
          topic: `jobs.${action}`, payload: { state },
        }))),
      ...["pending", "approved", "rejected"].map((status) => ({ topic: "approvals.changed", payload: { status } })),
      ...["active", "revoked", "decommissioned"].flatMap((status) => [
        { topic: "agents.changed", payload: { status } },
        { topic: "agents.changed", payload: { lifecycleState: status } },
      ]),
      { topic: "agents.changed", payload: { status: "active", lifecycleState: "revoked" } },
      { topic: "agents.changed", payload: {} },
      { topic: "artifactDeletionJobs.changed", payload: { state: "completed" } },
    ];
    const tenant = `${organizationId}_push`;
    const client = await probe.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT set_config('faultline.organization_id', $1, true)", [tenant]);
      for (const [index, fixture] of fixtures.entries()) {
        await client.query(`
          INSERT INTO faultline_outbox (organization_id, topic, entity_id, payload, created_at)
          VALUES ($1, $2, $3, $4::jsonb, now() - interval '8 days')
        `, [tenant, fixture.topic, String(index), JSON.stringify(fixture.payload)]);
      }
      await client.query("COMMIT");
      await prunePostgresOutbox(probe, 1_000);
      await client.query("BEGIN READ ONLY");
      await client.query("SELECT set_config('faultline.organization_id', $1, true)", [tenant]);
      const retained = await client.query<{ entity_id: string }>(
        "SELECT entity_id FROM faultline_outbox WHERE organization_id = $1 ORDER BY entity_id::int", [tenant],
      );
      await client.query("COMMIT");
      expect(retained.rows.map((row) => Number(row.entity_id))).toEqual(fixtures.flatMap((fixture, index) => {
        const eventName = outboxEventName(fixture.topic, fixture.payload);
        return eventName && pushNotice(eventName, fixture.payload) ? [index] : [];
      }));
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }
  });

  it("claims only undelivered events that can produce a mobile notice, through the push index", async () => {
    const fixtures = [
      { topic: "incidents.created", payload: {} },
      { topic: "incidents.changed", payload: {} },
      ...["queued", "running", "complete", "failed", "possible-duplicate"].map((state) => ({ topic: "jobs.changed", payload: { state } })),
      ...["pending", "approved"].map((status) => ({ topic: "approvals.changed", payload: { status } })),
      ...["active", "revoked", "decommissioned"].map((status) => ({ topic: "agents.changed", payload: { status } })),
      { topic: "observedStates.changed", payload: {} },
      { topic: "devices.changed", payload: {} },
    ];
    const tenant = `${organizationId}_claim`;
    const client = await probe.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT set_config('faultline.organization_id', $1, true)", [tenant]);
      const sequences: number[] = [];
      for (const [index, fixture] of fixtures.entries()) {
        const inserted = await client.query<{ sequence: string }>(`
          INSERT INTO faultline_outbox (organization_id, topic, entity_id, payload)
          VALUES ($1, $2, $3, $4::jsonb) RETURNING sequence
        `, [tenant, fixture.topic, String(index), JSON.stringify(fixture.payload)]);
        sequences.push(Number(inserted.rows[0]!.sequence));
      }
      await client.query("COMMIT");
      const claimed = (await backend.claimOutbox(1_000)).filter((event) => event.organizationId === tenant);
      expect(claimed.map((event) => event.sequence)).toEqual(fixtures.flatMap((fixture, index) =>
        isPushOutboxEvent(fixture.topic, fixture.payload) ? [sequences[index]!] : []));
      expect(claimed.map((event) => event.topic)).toEqual(expect.arrayContaining(["incidents.created", "jobs.changed"]));
      // Representative history: thousands of undelivered heartbeat events.
      await client.query("BEGIN");
      await client.query("SELECT set_config('faultline.organization_id', $1, true)", [tenant]);
      await client.query(`
        INSERT INTO faultline_outbox (organization_id, topic, entity_id, payload)
        SELECT $1, 'agents.changed', 'heartbeat-' || n, '{"status":"active"}'::jsonb
        FROM generate_series(1, 5000) AS n
      `, [tenant]);
      await client.query("COMMIT");
      await probe.query("ANALYZE faultline_outbox");
      expect((await backend.claimOutbox(1_000)).filter((event) => event.organizationId === tenant)).toEqual([]);
      await client.query("BEGIN");
      await client.query("SELECT set_config('faultline.organization_id', '*', true)");
      const plan = await client.query<{ "QUERY PLAN": string }>(
        `EXPLAIN ${CLAIM_OUTBOX_SQL}`, [100, "plan-only"],
      );
      expect(plan.rows.map((row) => row["QUERY PLAN"]).join("\n")).toContain("faultline_outbox_pending_push_idx");
      // Kept so a rollback to a broker that claims every event stays indexed.
      const indexes = await client.query<{ indexname: string }>(
        "SELECT indexname FROM pg_indexes WHERE schemaname = current_schema() AND indexname LIKE 'faultline_outbox_pending%' ORDER BY 1",
      );
      expect(indexes.rows.map((row) => row.indexname)).toEqual(["faultline_outbox_pending_push_idx", "faultline_outbox_pending_v2_idx"]);
      await client.query("COMMIT");
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }
  });

  it("records failures under row security and dead-letters an event after five attempts", async () => {
    const client = await probe.connect();
    const claimToken = `claim_failure_${organizationId}`;
    try {
      await client.query("BEGIN");
      await client.query("SELECT set_config('faultline.organization_id', $1, true)", [organizationId]);
      const inserted = await client.query<{ sequence: string }>(`
        INSERT INTO faultline_outbox (organization_id, topic, entity_id, payload, claim_token, claimed_at)
        VALUES ($1, 'incidents.created', 'failed-push', '{}', $2, now()) RETURNING sequence
      `, [organizationId, claimToken]);
      await client.query("COMMIT");
      const sequence = Number(inserted.rows[0]!.sequence);
      for (let attempt = 1; attempt <= 5; attempt += 1) {
        await expect(backend.failOutbox(claimToken, sequence, "provider unavailable")).resolves.toBe(
          attempt === 5 ? "dead-letter" : "retry",
        );
        await client.query("BEGIN");
        await client.query("SELECT set_config('faultline.organization_id', $1, true)", [organizationId]);
        const row = await client.query(`
          SELECT delivery_attempts, last_error, claim_token, claimed_at,
            dead_lettered_at IS NOT NULL AS dead_lettered
          FROM faultline_outbox WHERE sequence = $1
        `, [sequence]);
        expect(row.rows[0]).toEqual({
          delivery_attempts: attempt,
          last_error: "provider unavailable",
          claim_token: null,
          claimed_at: null,
          dead_lettered: attempt === 5,
        });
        if (attempt < 5) {
          await client.query("UPDATE faultline_outbox SET claim_token = $1, claimed_at = now() WHERE sequence = $2", [claimToken, sequence]);
        }
        await client.query("COMMIT");
      }
      const claimed = await backend.claimOutbox(1_000);
      expect(claimed.some((event) => event.sequence === sequence)).toBe(false);
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }
  });
});

async function snapshot(): Promise<{
  outboxCount: number;
  latestSequence: number;
  incidentRows: Array<{ id: string; xmin: string }>;
}> {
  const client = await probe.connect();
  try {
    await client.query("BEGIN READ ONLY");
    await client.query(
      "SELECT set_config('faultline.organization_id', $1, true)",
      [organizationId],
    );
    const outbox = await client.query<{
      count: string;
      latest_sequence: string | null;
    }>(`
      SELECT count(*)::text AS count, max(sequence)::text AS latest_sequence
      FROM faultline_outbox
      WHERE organization_id = $1
    `, [organizationId]);
    const incidents = await client.query<{ id: string; xmin: string }>(`
      SELECT id, xmin::text
      FROM faultline_incidents
      WHERE organization_id = $1
      ORDER BY id
    `, [organizationId]);
    await client.query("COMMIT");
    return {
      outboxCount: Number(outbox.rows[0]?.count ?? 0),
      latestSequence: Number(outbox.rows[0]?.latest_sequence ?? 0),
      incidentRows: incidents.rows,
    };
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

function reverseObjectKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(reverseObjectKeys);
  if (typeof value !== "object" || value === null) return value;
  return Object.fromEntries(
    Object.entries(value)
      .reverse()
      .map(([key, entry]) => [key, reverseObjectKeys(entry)]),
  );
}
