import { describe, expect, it, vi } from "vitest";
import { EmailIngestionWorker } from "./worker.js";
import { OAUTH_PENDING_SECRET } from "./email-credentials.js";

describe("email ingestion worker", () => {
  it("loads only due mailbox accounts during a scheduler pass", async () => {
    const read = vi.fn();
    const listDueEmailAccountRefs = vi.fn(async () => [{
      organizationId: "org_alpha",
      accountId: "email_account_due",
    }]);
    const listEmailConfiguration = vi.fn(async () => ({
      accounts: [
        { id: "email_account_due", enabled: true },
        { id: "email_account_later", enabled: true },
      ],
    }));
    const worker = new EmailIngestionWorker({
      backend: { read },
      listDueEmailAccountRefs,
      listEmailConfiguration,
    } as any, { put: vi.fn(), delete: vi.fn(), get: vi.fn() } as any, {
      classifier: {} as any,
      scanner: {} as any,
      now: () => "2026-08-12T12:00:00.000Z",
    });
    const processAccount = vi.spyOn(worker as any, "processAccount")
      .mockResolvedValue(undefined);

    await worker.runOnce();

    expect(read).not.toHaveBeenCalled();
    expect(listDueEmailAccountRefs)
      .toHaveBeenCalledWith("2026-08-12T12:00:00.000Z");
    expect(processAccount).toHaveBeenCalledTimes(1);
    expect(processAccount.mock.calls[0]?.[1]).toMatchObject({
      id: "email_account_due",
    });
  });

  it("repairs a missing decoded artifact without duplicating the original", async () => {
    const original = {
      id: "art_original",
      sha256: "a".repeat(64),
      objectKey: "org_alpha/original",
    };
    const getArtifactByOperationKey = vi.fn(async (_organizationId: string, operationKey: string) =>
      operationKey.startsWith("email-attachment:") ? original : undefined);
    const createArtifact = vi.fn(async (input: any) => ({
      ...input,
      id: "art_decoded",
      createdAt: "2026-08-11T00:00:00.000Z",
    }));
    const put = vi.fn(async () => ({
      objectKey: "org_alpha/decoded",
      byteLength: 7,
      sha256: "b".repeat(64),
    }));
    const worker = new EmailIngestionWorker({
      getRepositoryDesiredState: vi.fn(async () => ({ configuration: { retention: { detailedDays: 30 } } })),
      getArtifactByOperationKey,
      createArtifact,
    } as any, { put, delete: vi.fn(async () => undefined), get: vi.fn() } as any, {
      classifier: {} as any,
      scanner: {} as any,
    });

    const result = await (worker as any).persistCleanAttachment("org_alpha", {
      record: {
        id: "email_attachment_one",
        sha256: original.sha256,
        detectedMime: "text/plain",
      },
      bytes: Uint8Array.from([1, 2, 3]),
      decodedText: "decoded",
    });

    expect(result).toEqual({ artifactId: original.id, decodedArtifactId: "art_decoded" });
    expect(put).toHaveBeenCalledTimes(1);
    expect(createArtifact).toHaveBeenCalledWith(expect.objectContaining({
      category: "email-decoded-evidence",
      operationKey: "email-decoded:email_attachment_one",
    }));
  });

  it("reports OAuth accounts as not connected without probing the provider", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const worker = new EmailIngestionWorker({
      listEmailConfiguration: vi.fn(async () => ({ accounts: [{ id: "email_account_one", credentialId: "email_credential_one", adapterId: "gmail", label: "Gmail", enabled: true, mailbox: "support@example.com", labelId: "INBOX", filterIds: [], pollIntervalSeconds: 60 }] })),
      getWorkerEmailCredential: vi.fn(async () => ({ id: "email_credential_one", adapterId: "gmail", identity: "support@example.com", secret: OAUTH_PENDING_SECRET })),
    } as any, { put: vi.fn(), delete: vi.fn(), get: vi.fn() } as any, {
      classifier: {} as any,
      scanner: {} as any,
    });
    try {
      const result = await worker.testConnection("org_alpha", "email_credential_one");
      expect(result).toEqual({ ok: false, detail: "oauth-not-connected" });
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it("restores OAuth verification after persisting refreshed tokens", async () => {
    const account = {
      id: "email_account_refresh",
      credentialId: "email_credential_refresh",
      adapterId: "gmail" as const,
      label: "Gmail",
      enabled: true,
      mailbox: "support@example.com",
      labelId: "INBOX",
      filterIds: [],
      pollIntervalSeconds: 60,
    };
    const lease = {
      organizationId: "org_alpha",
      accountId: account.id,
      health: { state: "unknown" as const, consecutiveFailures: 0 },
      updatedAt: "2026-08-11T00:00:00.000Z",
    };
    const stored = {
      id: account.credentialId,
      adapterId: "gmail" as const,
      identity: account.mailbox,
      secret: JSON.stringify({ accessToken: "expired", refreshToken: "refresh", expiresAt: Date.now() - 1 }),
    };
    const saveEmailCredential = vi.fn(async () => undefined);
    const markEmailCredentialVerified = vi.fn(async () => ({
      id: account.credentialId,
      adapterId: "gmail",
      identity: account.mailbox,
      createdAt: "2026-08-11T00:00:00.000Z",
      updatedAt: "2026-08-11T00:00:00.000Z",
      lastVerifiedAt: "2026-08-11T00:01:00.000Z",
    }));
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("oauth2.googleapis.com/token"))
        return new Response(JSON.stringify({ access_token: "fresh", expires_in: 3600 }), { status: 200 });
      if (url.endsWith("/profile"))
        return new Response(JSON.stringify({ emailAddress: account.mailbox, historyId: "history-1" }), { status: 200 });
      return new Response(JSON.stringify({ messages: [] }), { status: 200 });
    });
    const originalFetch = globalThis.fetch;
    const originalClientId = process.env.FAULTLINE_GMAIL_OAUTH_CLIENT_ID;
    const originalClientSecret = process.env.FAULTLINE_GMAIL_OAUTH_CLIENT_SECRET;
    process.env.FAULTLINE_GMAIL_OAUTH_CLIENT_ID = "gmail-client";
    process.env.FAULTLINE_GMAIL_OAUTH_CLIENT_SECRET = "gmail-secret";
    vi.stubGlobal("fetch", fetchMock);
    try {
      const worker = new EmailIngestionWorker({
        claimEmailAccountLease: vi.fn(async () => lease),
        getWorkerEmailCredential: vi.fn(async () => stored),
        saveEmailCredential,
        markEmailCredentialVerified,
        saveEmailAccountState: vi.fn(async () => undefined),
      } as any, { put: vi.fn(), delete: vi.fn(), get: vi.fn() } as any, {
        classifier: {} as any,
        scanner: {} as any,
      });
      await (worker as any).processAccount("org_alpha", account, { filters: [] });
    } finally {
      vi.stubGlobal("fetch", originalFetch);
      if (originalClientId === undefined) delete process.env.FAULTLINE_GMAIL_OAUTH_CLIENT_ID;
      else process.env.FAULTLINE_GMAIL_OAUTH_CLIENT_ID = originalClientId;
      if (originalClientSecret === undefined) delete process.env.FAULTLINE_GMAIL_OAUTH_CLIENT_SECRET;
      else process.env.FAULTLINE_GMAIL_OAUTH_CLIENT_SECRET = originalClientSecret;
    }
    expect(saveEmailCredential).toHaveBeenCalledWith(expect.objectContaining({ id: account.credentialId, secret: expect.stringContaining("fresh") }), "org_alpha", "email-ingestion-worker");
    expect(markEmailCredentialVerified).toHaveBeenCalledWith(account.credentialId, "org_alpha");
  });

  it("offers conversation incidents only from repositories matched by the current message", async () => {
    const worker = new EmailIngestionWorker({
      backend: {
        read: vi.fn(async () => ({
          emailConversations: [{
            id: "email_conversation_thread",
            organizationId: "org_alpha",
            accountId: "email_account_one",
            providerConversationId: "thread-1",
            messageIds: ["<first@example.com>"],
            linkedIncidentIds: ["inc_support", "inc_billing"],
            lastActivityAt: "2026-08-11T00:00:00.000Z",
            activityCount: 2,
          }],
          incidents: [
            { id: "inc_support", organizationId: "org_alpha", error: { repository: { slug: "acme/support" } } },
            { id: "inc_billing", organizationId: "org_alpha", error: { repository: { slug: "acme/billing" } } },
          ],
        })),
      },
    } as any, { put: vi.fn(), delete: vi.fn(), get: vi.fn() } as any, { classifier: {} as any, scanner: {} as any });
    const message = {
      providerMessageId: "m-reply",
      messageId: "<reply@example.com>",
      inReplyTo: "<first@example.com>",
      references: ["<first@example.com>"],
      sender: "customer@example.com",
      recipients: ["support@example.com"],
      subject: "Re: issue",
      body: "Update",
      attachments: [],
      threadId: "thread-1",
    };
    const offered = await (worker as any).allowedConversationIncidentIds("org_alpha", "email_account_one", message, ["acme/support"]);
    expect(offered).toEqual(["inc_support"]);
    const context = await (worker as any).conversationContext("org_alpha", "email_account_one", message, offered);
    expect(context).toContain("inc_support");
    expect(context).not.toContain("inc_billing");
  });

  it("does not offer another mailbox's incident for an identical provider thread", async () => {
    const worker = new EmailIngestionWorker({
      backend: {
        read: vi.fn(async () => ({
          emailConversations: [
            {
              id: "email_conversation_account_one",
              organizationId: "org_alpha",
              accountId: "email_account_one",
              providerConversationId: "shared-thread",
              messageIds: ["<shared@example.com>"],
              linkedIncidentIds: ["inc_support"],
              lastActivityAt: "2026-08-11T00:00:00.000Z",
              activityCount: 1,
            },
            {
              id: "email_conversation_account_two",
              organizationId: "org_alpha",
              accountId: "email_account_two",
              providerConversationId: "shared-thread",
              messageIds: ["<shared@example.com>"],
              linkedIncidentIds: ["inc_billing"],
              lastActivityAt: "2026-08-11T00:00:00.000Z",
              activityCount: 1,
            },
          ],
          incidents: [
            { id: "inc_support", organizationId: "org_alpha", error: { repository: { slug: "acme/support" } } },
            { id: "inc_billing", organizationId: "org_alpha", error: { repository: { slug: "acme/billing" } } },
          ],
        })),
      },
    } as any, { put: vi.fn(), delete: vi.fn(), get: vi.fn() } as any, { classifier: {} as any, scanner: {} as any });
    const message = {
      providerMessageId: "m-shared-reply",
      messageId: "<reply@example.com>",
      inReplyTo: "<shared@example.com>",
      references: ["<shared@example.com>"],
      sender: "customer@example.com",
      recipients: ["support@example.com"],
      subject: "Re: issue",
      body: "Update",
      attachments: [],
      threadId: "shared-thread",
    };
    const offered = await (worker as any).allowedConversationIncidentIds("org_alpha", "email_account_one", message, ["acme/billing", "acme/support"]);
    expect(offered).toEqual(["inc_support"]);
    const context = await (worker as any).conversationContext("org_alpha", "email_account_one", message, offered);
    expect(context).toContain("inc_support");
    expect(context).not.toContain("inc_billing");
  });
});
