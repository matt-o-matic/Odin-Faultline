import type { BrokerStore } from "../store.js";
import {
  createEmailOAuthState,
  exchangeEmailOAuthCode,
  oauthAuthorizationUrl,
  readEmailOAuthState,
  refreshEmailOAuthCredential,
  resolveGmailOAuthIdentity,
  type EmailOAuthAccountDraft,
} from "./email-oauth.js";
import {
  ConfigurationPublicationRequestSchema,
  EmailAccountConfigSchema,
  EmailCredentialRecordSchema,
  EmailIngestionConfigurationSchema,
  type EmailAccountConfig,
} from "@faultline/contracts";
import {
  configuredImapHosts,
  createAdapter,
  parseAdapterCredential,
} from "./worker-support.js";

const WORKER_ACTOR = "email-ingestion-worker";

export type EmailAccountLifecycleStore = Pick<
  BrokerStore,
  | "listEmailConfiguration"
  | "getWorkerEmailCredential"
  | "markEmailCredentialVerified"
  | "resetEmailAccountHealth"
  | "revokeEmailCredential"
  | "saveEmailCredential"
  | "getRepositoryDesiredState"
  | "publishRepositoryConfiguration"
>;

export async function testEmailConnection(
  store: EmailAccountLifecycleStore,
  organizationId: string,
  credentialId: string,
): Promise<{ ok: boolean; detail: string }> {
  const configuration = await store.listEmailConfiguration(organizationId);
  const account = configuration.accounts.find(
    (candidate) => candidate.credentialId === credentialId,
  );
  const stored = await store.getWorkerEmailCredential(
    organizationId,
    credentialId,
  );
  if (!account || !stored || stored.adapterId !== account.adapterId)
    return { ok: false, detail: "credential-not-associated" };
  let credential = parseAdapterCredential(
    account.adapterId,
    stored.identity,
    stored.secret,
  );
  try {
    if (account.adapterId !== "imap") {
      const refreshed = await refreshEmailOAuthCredential(
        account.adapterId,
        credential,
      );
      if (!refreshed) return { ok: false, detail: "oauth-not-connected" };
      credential = refreshed;
    }
    const adapter = createAdapter(account, credential, configuredImapHosts());
    if (!adapter.probe)
      return { ok: false, detail: "provider-probe-unavailable" };
    await adapter.probe(account, credential);
    await store.markEmailCredentialVerified(credentialId, organizationId);
    return { ok: true, detail: "read-only connection succeeded" };
  } catch {
    return { ok: false, detail: "provider-connection-failed" };
  }
}

export async function beginEmailOAuth(
  store: EmailAccountLifecycleStore,
  organizationId: string,
  credentialId: string,
  redirectUri: string,
  accountDraft?: EmailAccountConfig,
  expectedRevisionId?: string,
): Promise<
  | { state: string; authorizationUrl: string; scopes: readonly string[] }
  | undefined
> {
  const configuration = await store.listEmailConfiguration(organizationId);
  const summary = configuration.credentials.find(
    (candidate) => candidate.id === credentialId,
  );
  if (accountDraft && !expectedRevisionId) return undefined;
  if (!EmailCredentialRecordSchema.shape.id.safeParse(credentialId).success)
    return undefined;
  let adapterId = summary?.adapterId;
  let oauthAccountDraft: EmailOAuthAccountDraft | undefined;
  let previousCredentialId: string | undefined;
  if (accountDraft) {
    const parsed = EmailAccountConfigSchema.safeParse(accountDraft);
    if (!parsed.success || parsed.data.adapterId === "imap") return undefined;
    if (summary) return undefined;
    adapterId = parsed.data.adapterId;
    const desired = await store.getRepositoryDesiredState(organizationId);
    if (desired.revisionId !== expectedRevisionId) return undefined;
    const existing = desired.configuration.emailIngestion?.accounts.find(
      (candidate) => candidate.id === parsed.data.id,
    );
    if (existing && existing.adapterId !== parsed.data.adapterId)
      return undefined;
    if (
      existing?.credentialId
      && EmailCredentialRecordSchema.shape.id.safeParse(existing.credentialId).success
      && existing.credentialId !== credentialId
    ) {
      previousCredentialId = existing.credentialId;
    }
    oauthAccountDraft = parsed.data.adapterId === "gmail"
      ? {
          id: parsed.data.id,
          label: parsed.data.label,
          enabled: parsed.data.enabled,
          adapterId: parsed.data.adapterId,
          filterIds: parsed.data.filterIds,
          pollIntervalSeconds: parsed.data.pollIntervalSeconds,
          labelId: parsed.data.labelId,
        }
      : {
          id: parsed.data.id,
          label: parsed.data.label,
          enabled: parsed.data.enabled,
          adapterId: parsed.data.adapterId,
          filterIds: parsed.data.filterIds,
          pollIntervalSeconds: parsed.data.pollIntervalSeconds,
          mailbox: parsed.data.mailbox,
          folderId: parsed.data.folderId,
      };
  }
  if (!adapterId || summary?.revokedAt || adapterId === "imap") return undefined;
  let parsedRedirect: URL;
  try {
    parsedRedirect = new URL(redirectUri);
  } catch {
    return undefined;
  }
  if (
    parsedRedirect.protocol !== "https:" &&
    !["localhost", "127.0.0.1"].includes(parsedRedirect.hostname)
  )
    return undefined;
  const configuredRedirect =
    process.env.FAULTLINE_EMAIL_OAUTH_REDIRECT_URI?.trim();
  if (configuredRedirect) {
    try {
      if (
        parsedRedirect.toString() !== new URL(configuredRedirect).toString()
      )
        return undefined;
    } catch {
      return undefined;
    }
  }
  if (process.env.NODE_ENV === "production" && !configuredRedirect)
    return undefined;
  const stateSecret = process.env.FAULTLINE_EMAIL_CREDENTIAL_KEY?.trim();
  if (!stateSecret) return undefined;
  const created = createEmailOAuthState(
    {
      organizationId,
      credentialId,
      adapterId,
      redirectUri: parsedRedirect.toString(),
      ...(oauthAccountDraft ? { accountDraft: oauthAccountDraft } : {}),
      ...(expectedRevisionId ? { expectedRevisionId } : {}),
      ...(previousCredentialId ? { previousCredentialId } : {}),
    },
    stateSecret,
  );
  return {
    state: created.state,
    authorizationUrl: oauthAuthorizationUrl(
      adapterId,
      created.state,
      parsedRedirect.toString(),
      created.codeChallenge,
    ),
    scopes:
      adapterId === "gmail"
        ? ["https://www.googleapis.com/auth/gmail.readonly"]
        : ["offline_access", "Mail.Read"],
  };
}

export async function completeEmailOAuth(
  store: EmailAccountLifecycleStore,
  organizationId: string,
  state: string,
  code: string,
  fetchImpl: typeof fetch = fetch,
): Promise<{ ok: true; accountId?: string; credentialId: string; identity: string } | undefined> {
  const stateSecret = process.env.FAULTLINE_EMAIL_CREDENTIAL_KEY?.trim();
  const pending = stateSecret
    ? readEmailOAuthState(state, stateSecret)
    : undefined;
  if (
    !pending ||
    pending.organizationId !== organizationId ||
    !code.trim() ||
    code.length > 4_096
  )
    return undefined;
  const token = await exchangeEmailOAuthCode(
    pending.adapterId,
    code,
    pending.redirectUri,
    pending.codeVerifier,
    fetchImpl,
  );
  if (!token) return undefined;
  const stored = await store.getWorkerEmailCredential(
    pending.organizationId,
    pending.credentialId,
  );
  if (!pending.accountDraft && !stored) return undefined;
  const identity = pending.adapterId === "gmail"
    ? await resolveGmailOAuthIdentity(token, fetchImpl)
    : pending.accountDraft?.mailbox ?? stored?.identity;
  if (!identity || identity === "oauth-pending") return undefined;
  let credentialSaved = false;
  let published = false;
  let publication: {
    request: ReturnType<typeof ConfigurationPublicationRequestSchema.parse>;
    organizationId: string;
  } | undefined;
  try {
    if (pending.accountDraft) {
      const desired = await store.getRepositoryDesiredState(pending.organizationId);
      const currentEmail = desired.configuration.emailIngestion;
      if (!pending.expectedRevisionId || desired.revisionId !== pending.expectedRevisionId)
        throw new Error("Mailbox configuration changed during OAuth.");
      const account = EmailAccountConfigSchema.parse({
        ...pending.accountDraft,
        mailbox: pending.adapterId === "gmail"
          ? identity
          : pending.accountDraft.mailbox ?? identity,
        credentialId: pending.credentialId,
      });
      const accounts = [...(currentEmail?.accounts ?? [])];
      const accountIndex = accounts.findIndex((candidate) => candidate.id === account.id);
      if (accountIndex >= 0) accounts[accountIndex] = account;
      else accounts.push(account);
      const emailIngestion = EmailIngestionConfigurationSchema.parse({
        accounts,
        filters: currentEmail?.filters ?? [],
        confidenceThreshold: currentEmail?.confidenceThreshold ?? 0.65,
        attachmentLimits: currentEmail?.attachmentLimits,
      });
      publication = {
        request: ConfigurationPublicationRequestSchema.parse({
          expectedRevisionId: desired.revisionId,
          auditReason: "Connect email mailbox",
          configuration: {
            ...desired.configuration,
            emailIngestion,
          },
        }),
        organizationId: pending.organizationId,
      };
    }
    await store.saveEmailCredential(
      {
        id: pending.credentialId,
        adapterId: pending.adapterId,
        identity,
        secret: JSON.stringify(token),
      },
      pending.organizationId,
      WORKER_ACTOR,
    );
    credentialSaved = true;
    const verified = await store.markEmailCredentialVerified(
      pending.credentialId,
      pending.organizationId,
    );
    if (!verified) throw new Error("OAuth credential could not be verified.");
    if (publication)
      await store.publishRepositoryConfiguration(
        publication.request,
        WORKER_ACTOR,
        publication.organizationId,
      );
    published = true;
    if (
      pending.previousCredentialId
      && pending.previousCredentialId !== pending.credentialId
    ) {
      await store.revokeEmailCredential(
        pending.previousCredentialId,
        pending.organizationId,
        WORKER_ACTOR,
      ).catch(() => undefined);
    }
    const accountId = pending.accountDraft?.id
      ?? (await store.listEmailConfiguration(
        pending.organizationId,
        { includeRuntimeDetails: false },
      )).accounts.find((account) => account.credentialId === pending.credentialId)?.id;
    if (accountId) {
      await store.resetEmailAccountHealth(pending.organizationId, accountId).catch(() => undefined);
    }
    return {
      ok: true,
      accountId,
      credentialId: pending.credentialId,
      identity,
    };
  } catch {
    if (credentialSaved && !published) {
      await store.revokeEmailCredential(
        pending.credentialId,
        pending.organizationId,
        WORKER_ACTOR,
      ).catch(() => undefined);
    }
    return undefined;
  }
}
