import { afterEach, describe, expect, it, vi } from "vitest";
import {
  beginEmailOAuth,
  completeEmailOAuth,
  type EmailAccountLifecycleStore,
} from "./email-account-lifecycle.js";
import { createEmailOAuthState } from "./email-oauth.js";
import {
  EmailIngestionConfigurationSchema,
  RepositoryConfigurationSchema,
} from "@faultline/contracts";

const ENV_KEYS = [
  "FAULTLINE_EMAIL_CREDENTIAL_KEY",
  "FAULTLINE_EMAIL_OAUTH_REDIRECT_URI",
  "FAULTLINE_GMAIL_OAUTH_CLIENT_ID",
  "FAULTLINE_GMAIL_OAUTH_CLIENT_SECRET",
] as const;
const originalEnvironment = new Map(
  ENV_KEYS.map((key) => [key, process.env[key]]),
);

afterEach(() => {
  for (const key of ENV_KEYS) {
    const value = originalEnvironment.get(key);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

function configureEnvironment(): void {
  process.env.FAULTLINE_EMAIL_CREDENTIAL_KEY = "oauth-test-secret";
  process.env.FAULTLINE_EMAIL_OAUTH_REDIRECT_URI = "https://faultline.example/settings";
  process.env.FAULTLINE_GMAIL_OAUTH_CLIENT_ID = "gmail-client";
  process.env.FAULTLINE_GMAIL_OAUTH_CLIENT_SECRET = "gmail-secret";
}

function desiredState(
  revisionId = "rev_email-test",
  accounts: any[] = [],
) {
  const emailIngestion = EmailIngestionConfigurationSchema.parse({
    accounts,
    filters: [],
  });
  return {
    contractVersion: 1,
    schemaVersion: 1,
    organizationId: "org_alpha",
    revisionId,
    authoredAt: "2026-08-11T00:00:00.000Z",
    authoredBy: "test",
    auditReason: "test",
    configuration: RepositoryConfigurationSchema.parse({
      repositories: [],
      emailIngestion,
    }),
  } as any;
}

function accountDraft(id = "email_account_support") {
  return {
    id,
    label: "Support mailbox",
    enabled: true,
    adapterId: "gmail" as const,
    mailbox: "placeholder@example.com",
    labelId: "INBOX",
    filterIds: [],
    pollIntervalSeconds: 60,
  };
}

function lifecycleStore(
  desired: any,
  credentials: any[] = [],
) {
  const order: string[] = [];
  const store = {
    listEmailConfiguration: vi.fn(async () => ({
      accounts: desired.configuration.emailIngestion?.accounts ?? [],
      filters: desired.configuration.emailIngestion?.filters ?? [],
      repositories: [],
      confidenceThreshold: desired.configuration.emailIngestion?.confidenceThreshold ?? 0.65,
      attachmentLimits: desired.configuration.emailIngestion?.attachmentLimits,
      states: [],
      credentials,
    })),
    getWorkerEmailCredential: vi.fn(async () => undefined),
    saveEmailCredential: vi.fn(async (input: any) => {
      order.push("save");
      return {
        ...input,
        createdAt: "2026-08-11T00:00:00.000Z",
        updatedAt: "2026-08-11T00:00:00.000Z",
      };
    }),
    markEmailCredentialVerified: vi.fn(async (id: string) => {
      order.push("verify");
      return {
        id,
        adapterId: "gmail",
        identity: "selected@example.com",
        createdAt: "2026-08-11T00:00:00.000Z",
        updatedAt: "2026-08-11T00:00:00.000Z",
        lastVerifiedAt: "2026-08-11T00:00:00.000Z",
      };
    }),
    resetEmailAccountHealth: vi.fn(async (_organizationId: string, accountId: string) => {
      order.push("reset-health");
      return { accountId };
    }),
    revokeEmailCredential: vi.fn(async () => {
      order.push("revoke");
      return undefined;
    }),
    getRepositoryDesiredState: vi.fn(async () => desired),
    publishRepositoryConfiguration: vi.fn(async () => {
      order.push("publish");
      return desired;
    }),
  };
  return { store: store as unknown as EmailAccountLifecycleStore, order };
}

function oauthState(
  credentialId: string,
  expectedRevisionId: string,
  id = "email_account_support",
  previousCredentialId?: string,
) {
  return createEmailOAuthState({
    organizationId: "org_alpha",
    credentialId,
    adapterId: "gmail",
    redirectUri: "https://faultline.example/settings",
    accountDraft: {
      id,
      label: "Support mailbox",
      enabled: true,
      adapterId: "gmail",
      filterIds: [],
      pollIntervalSeconds: 60,
      labelId: "INBOX",
    },
    expectedRevisionId,
    ...(previousCredentialId ? { previousCredentialId } : {}),
  }, process.env.FAULTLINE_EMAIL_CREDENTIAL_KEY!);
}

function providerFetch() {
  const calls: string[] = [];
  const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
    calls.push(String(input));
    return calls.length === 1
      ? new Response(JSON.stringify({ access_token: "access", refresh_token: "refresh", expires_in: 3_600 }), { status: 200 })
      : new Response(JSON.stringify({ emailAddress: "Selected@Example.com" }), { status: 200 });
  }) as unknown as typeof fetch;
  return { fetchImpl, calls };
}

describe("email account OAuth orchestration", () => {
  it("starts a new OAuth flow without persisting a pending credential", async () => {
    configureEnvironment();
    const desired = desiredState();
    const { store } = lifecycleStore(desired);
    const result = await beginEmailOAuth(
      store,
      "org_alpha",
      "email_credential_oauth_attempt",
      "https://faultline.example/settings",
      accountDraft(),
      desired.revisionId,
    );

    expect(result?.authorizationUrl).toContain("gmail-client");
    expect(store.saveEmailCredential).not.toHaveBeenCalled();
    expect(store.getWorkerEmailCredential).not.toHaveBeenCalled();
  });

  it("derives Gmail identity, saves the credential, then publishes the account", async () => {
    configureEnvironment();
    const desired = desiredState();
    const { store, order } = lifecycleStore(desired);
    const state = oauthState("email_credential_oauth_attempt", desired.revisionId);
    const { fetchImpl, calls } = providerFetch();

    const result = await completeEmailOAuth(
      store,
      "org_alpha",
      state.state,
      "authorization-code",
      fetchImpl,
    );

    expect(result).toMatchObject({
      ok: true,
      accountId: "email_account_support",
      credentialId: "email_credential_oauth_attempt",
      identity: "selected@example.com",
    });
    expect(calls).toEqual([
      "https://oauth2.googleapis.com/token",
      "https://gmail.googleapis.com/gmail/v1/users/me/profile",
    ]);
    expect(store.saveEmailCredential).toHaveBeenCalledWith(
      expect.objectContaining({
        id: "email_credential_oauth_attempt",
        identity: "selected@example.com",
      }),
      "org_alpha",
      "email-ingestion-worker",
    );
    expect(store.publishRepositoryConfiguration).toHaveBeenCalledWith(
      expect.objectContaining({
        expectedRevisionId: desired.revisionId,
        configuration: expect.objectContaining({
          emailIngestion: expect.objectContaining({
            accounts: [expect.objectContaining({
              mailbox: "selected@example.com",
              credentialId: "email_credential_oauth_attempt",
            })],
          }),
        }),
      }),
      "email-ingestion-worker",
      "org_alpha",
    );
    expect(order).toEqual(["save", "verify", "publish", "reset-health"]);
    expect(store.resetEmailAccountHealth).toHaveBeenCalledWith("org_alpha", "email_account_support");
  });

  it("keeps the existing mailbox credential when reconnect hits a stale revision", async () => {
    configureEnvironment();
    const existing = {
      ...accountDraft(),
      credentialId: "email_credential_old",
    };
    const desired = desiredState("rev_current", [existing]);
    const { store, order } = lifecycleStore(desired);
    const state = oauthState("email_credential_new", "rev_before", existing.id, "email_credential_old");
    const { fetchImpl } = providerFetch();

    await expect(
      completeEmailOAuth(store, "org_alpha", state.state, "authorization-code", fetchImpl),
    ).resolves.toBeUndefined();
    expect(store.saveEmailCredential).not.toHaveBeenCalled();
    expect(store.publishRepositoryConfiguration).not.toHaveBeenCalled();
    expect(store.revokeEmailCredential).not.toHaveBeenCalled();
    expect(order).toEqual([]);
  });

  it("revokes the prior OAuth credential only after reconnect publication succeeds", async () => {
    configureEnvironment();
    const existing = {
      ...accountDraft(),
      credentialId: "email_credential_old",
    };
    const other = accountDraft("email_account_other");
    const desired = desiredState("rev_current", [other, existing]);
    const { store, order } = lifecycleStore(desired);
    const publish = vi.spyOn(store, "publishRepositoryConfiguration");
    const begun = await beginEmailOAuth(
      store,
      "org_alpha",
      "email_credential_new",
      "https://faultline.example/settings",
      accountDraft(existing.id),
      desired.revisionId,
    );
    expect(begun).toBeDefined();
    const { fetchImpl } = providerFetch();

    await expect(
      completeEmailOAuth(store, "org_alpha", begun!.state, "authorization-code", fetchImpl),
    ).resolves.toMatchObject({ ok: true });
    expect(order).toEqual(["save", "verify", "publish", "revoke", "reset-health"]);
    expect(store.revokeEmailCredential).toHaveBeenCalledWith(
      "email_credential_old",
      "org_alpha",
      "email-ingestion-worker",
    );
    const published = publish.mock.calls[0]?.[0] as any;
    expect(published.configuration.emailIngestion.accounts.map((candidate: any) => candidate.id))
      .toEqual([other.id, existing.id]);
  });

  it("never revokes the working OAuth credential when reconnect publication fails", async () => {
    configureEnvironment();
    const existing = {
      ...accountDraft(),
      credentialId: "email_credential_old",
    };
    const desired = desiredState("rev_current", [existing]);
    const { store, order } = lifecycleStore(desired);
    vi.spyOn(store, "publishRepositoryConfiguration").mockRejectedValue(new Error("stale revision"));
    const begun = await beginEmailOAuth(
      store,
      "org_alpha",
      "email_credential_new",
      "https://faultline.example/settings",
      accountDraft(existing.id),
      desired.revisionId,
    );
    const { fetchImpl } = providerFetch();

    await expect(
      completeEmailOAuth(store, "org_alpha", begun!.state, "authorization-code", fetchImpl),
    ).resolves.toBeUndefined();
    expect(order).toEqual(["save", "verify", "revoke"]);
    expect(store.revokeEmailCredential).toHaveBeenCalledWith(
      "email_credential_new",
      "org_alpha",
      "email-ingestion-worker",
    );
    expect(store.revokeEmailCredential).not.toHaveBeenCalledWith(
      "email_credential_old",
      "org_alpha",
      "email-ingestion-worker",
    );
  });
});
