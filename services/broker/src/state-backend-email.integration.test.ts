import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Pool } from "pg";
import {
  CONTRACT_VERSION,
  RepositoryDesiredStateSchema,
} from "@faultline/contracts";
import { PostgresStateBackend } from "./state-backend.js";
import {
  document,
  records,
} from "./state-backend-test-fixtures.js";

const databaseUrl = process.env.FAULTLINE_TEST_DATABASE_URL;
const integration = describe.runIf(Boolean(databaseUrl));
const runId = `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
const alphaOrganization = `org_email_alpha_${runId}`;
const betaOrganization = `org_email_beta_${runId}`;

integration("PostgreSQL email state", () => {
  let backend: PostgresStateBackend;
  let probe: Pool;

  beforeAll(async () => {
    backend = new PostgresStateBackend(databaseUrl!);
    probe = new Pool({ connectionString: databaseUrl! });
    await backend.initialize({ schemaVersion: 13 });
  });

  afterAll(async () => {
    await backend?.close();
    await probe?.end();
  });

  it("persists every email collection without crossing tenant boundaries", async () => {
    const now = new Date().toISOString();
    const accountId = "email_account_postgres";
    const receiptId = "email_receipt_postgres";
    const attachmentId = "email_attachment_postgres";
    const conversationId = "email_conversation_postgres";
    const intakeId = "email_intake_postgres";
    const collections = [
      "emailAccountStates",
      "emailCredentials",
      "emailDeliveryReceipts",
      "emailAttachments",
      "emailConversations",
      "emailIntakes",
    ] as const;

    await backend.transaction((value) => {
      const data = document(value);
      data.emailAccountStates = records(data.emailAccountStates).concat({
        organizationId: alphaOrganization,
        accountId,
        health: { state: "healthy", consecutiveFailures: 0 },
        updatedAt: now,
      });
      data.emailCredentials = records(data.emailCredentials).concat({
        organizationId: alphaOrganization,
        id: "email_credential_postgres",
        adapterId: "gmail",
        identity: "support@example.com",
        ciphertext: "sealed-test-credential",
        createdAt: now,
        updatedAt: now,
      });
      data.emailDeliveryReceipts = records(data.emailDeliveryReceipts).concat({
        id: receiptId,
        organizationId: alphaOrganization,
        identity: {
          organizationId: alphaOrganization,
          accountId,
          messageId: "<postgres-email@example.com>",
        },
        receivedAt: now,
        status: "processed",
      });
      data.emailAttachments = records(data.emailAttachments).concat({
        id: attachmentId,
        organizationId: alphaOrganization,
        receiptId,
        filename: "evidence.txt",
        sizeBytes: 3,
        sha256: "a".repeat(64),
        scanState: "clean",
        decodeState: "not-requested",
        createdAt: now,
      });
      data.emailConversations = records(data.emailConversations).concat({
        id: conversationId,
        organizationId: alphaOrganization,
        accountId,
        providerConversationId: "postgres-thread",
        messageIds: ["<postgres-email@example.com>"],
        linkedIncidentIds: [],
        lastActivityAt: now,
        activityCount: 1,
      });
      data.emailIntakes = records(data.emailIntakes).concat({
        id: intakeId,
        organizationId: alphaOrganization,
        receiptId,
        accountId,
        sender: "sender@example.com",
        recipients: ["support@example.com"],
        recipientRole: "to",
        subject: "Postgres email persistence",
        normalizedBody: "body",
        authoredContribution: "body",
        conversationId,
        disposition: "discussion-only",
        status: "classified",
        issues: [],
        issueIds: [],
        incidentIds: [],
        attachmentIds: [attachmentId],
        createdAt: now,
        updatedAt: now,
        processingAttempts: 1,
      });
      return { document: data, result: undefined };
    }, {
      organizationId: alphaOrganization,
      collections: [...collections],
      locks: collections.map((collection) => ({ collection })),
    });

    const alpha = document(await backend.read({
      organizationId: alphaOrganization,
      collections: [...collections],
    }));
    expect(records(alpha.emailAccountStates)).toEqual([
      expect.objectContaining({ accountId }),
    ]);
    expect(records(alpha.emailCredentials)).toEqual([
      expect.objectContaining({ id: "email_credential_postgres" }),
    ]);
    expect(records(alpha.emailDeliveryReceipts)).toEqual([
      expect.objectContaining({ id: receiptId, status: "processed" }),
    ]);
    expect(records(alpha.emailAttachments)).toEqual([
      expect.objectContaining({ id: attachmentId, scanState: "clean" }),
    ]);
    expect(records(alpha.emailConversations)).toEqual([
      expect.objectContaining({ id: conversationId, accountId }),
    ]);
    expect(records(alpha.emailIntakes)).toEqual([
      expect.objectContaining({ id: intakeId, receiptId }),
    ]);

    await backend.transaction((value) => {
      const data = document(value);
      data.emailIntakes = records(data.emailIntakes).map((intake) => intake.id === intakeId ? {
        ...intake,
        status: "pending",
        reclassification: {
          status: "queued",
          requestedAt: now,
          requestedBy: "oidc:test:admin",
          updatedAt: now,
        },
      } : intake);
      return { document: data, result: undefined };
    }, {
      organizationId: alphaOrganization,
      collections: ["emailIntakes"],
      locks: [{ collection: "emailIntakes", ids: [intakeId] }],
    });
    expect(await backend.emailReader?.listPendingReclassificationRefs?.()).toContainEqual({
      organizationId: alphaOrganization,
      intakeId,
    });
    const client = await probe.connect();
    try {
      await client.query("BEGIN READ ONLY");
      await client.query("SELECT set_config('faultline.organization_id', $1, true)", [alphaOrganization]);
      const outbox = await client.query<{ topic: string; entityId: string }>(
        "SELECT topic, entity_id AS \"entityId\" FROM faultline_outbox WHERE organization_id = $1",
        [alphaOrganization],
      );
      await client.query("COMMIT");
      expect(outbox.rows).toEqual(expect.arrayContaining([
        expect.objectContaining({ entityId: intakeId, topic: expect.stringMatching(/^emailIntakes\./u) }),
      ]));
    } finally {
      client.release();
    }

    const beta = document(await backend.read({
      organizationId: betaOrganization,
      collections: [...collections],
    }));
    for (const collection of collections) {
      expect(records(beta[collection])).toEqual([]);
    }
  });

  it("selects only enabled mailbox accounts whose next read is due", async () => {
    const now = "2026-08-12T12:00:00.000Z";
    const accountId = "email_account_due_query";
    const revisionId = `rev_email_due_${runId}`;
    await backend.transaction((value) => {
      const data = document(value);
      data.repositoryDesiredStates = records(data.repositoryDesiredStates).concat(RepositoryDesiredStateSchema.parse({
        contractVersion: CONTRACT_VERSION,
        organizationId: alphaOrganization,
        revisionId,
        authoredAt: "2026-08-12T11:00:00.000Z",
        authoredBy: "system:integration-test",
        auditReason: "Verify PostgreSQL due-account selection",
        configuration: {
          repositories: [],
          emailIngestion: {
            accounts: [{
              id: accountId,
              label: "Due account",
              adapterId: "gmail",
              mailbox: "due@example.com",
              labelId: "INBOX",
              enabled: true,
              filterIds: [],
              pollIntervalSeconds: 60,
            }],
            filters: [],
          },
        },
      }));
      data.emailAccountStates = records(data.emailAccountStates).concat({
        organizationId: alphaOrganization,
        accountId,
        health: {
          state: "healthy",
          consecutiveFailures: 0,
          lastSuccessfulPollAt: "2026-08-12T11:58:00.000Z",
        },
        updatedAt: "2026-08-12T11:58:00.000Z",
      });
      return { document: data, result: undefined };
    }, {
      organizationId: alphaOrganization,
      locks: [
        { collection: "repositoryDesiredStates", ids: [revisionId] },
        { collection: "emailAccountStates", ids: [accountId] },
      ],
    });

    await expect(backend.emailReader.listDueAccountRefs?.(now)).resolves
      .toContainEqual({ organizationId: alphaOrganization, accountId });
    await expect(backend.emailReader.listDueAccountRefs?.(
      "2026-08-12T11:58:30.000Z",
    )).resolves.not.toContainEqual({
      organizationId: alphaOrganization,
      accountId,
    });
  });
});
