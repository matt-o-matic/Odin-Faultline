import { Info, Mail, Save } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import type {
  EmailAccountConfig,
  EmailFilter,
  EmailIntakeReviewItem,
} from "@faultline/contracts";
import { BrokerRequestError } from "@faultline/broker-client";
import { withApiActivity } from "../../api-activity.js";
import {
  beginEmailOAuth,
  completeEmailOAuth,
  fetchEmailIngestion,
  publishEmailIngestion,
  revokeEmailCredential,
  saveEmailCredential,
  testEmailCredential,
  testEmailFilters,
  type EmailIngestionResponse,
} from "../../api.js";
import { StateBadge } from "../../components/ui.js";
import { Tooltip } from "../../components/overlays.js";
import { EmailAccountList, EmailFilterList } from "./EmailIngestionLists.js";
import { EmailIntakeReview } from "./EmailIntakeReview.js";

interface Props {
  value?: EmailIngestionResponse;
  revisionId?: string;
  canManage: boolean;
  intakes: EmailIntakeReviewItem[];
  onIntakesChanged(intakes: EmailIntakeReviewItem[]): void;
  emailError?: string;
  onSaved(state: EmailIngestionResponse): void;
  confidenceThreshold?: number;
  onError(message: string): void;
  onBusy(value: boolean): void;
}

type EmailSettingsTab = "mailboxes" | "filters" | "review";

const emailSettingsTabs: readonly { id: EmailSettingsTab; label: string }[] = [
  { id: "mailboxes", label: "Mailboxes" },
  { id: "filters", label: "Routing filters" },
  { id: "review", label: "Intake review" },
];

/** The intake an incident's Evidence tab asked to open, if any. */
export function initialIntakeId(search: string): string | undefined {
  const value = new URLSearchParams(search).get("intake")?.trim();
  return value && /^email_intake_[A-Za-z0-9_.-]{1,120}$/u.test(value) ? value : undefined;
}

export function initialEmailSettingsTab(search: string): EmailSettingsTab {
  const section = new URLSearchParams(search).get("section");
  return emailSettingsTabs.some((tab) => tab.id === section)
    ? section as EmailSettingsTab
    : "mailboxes";
}

export function emailOAuthQueryState(search: string): "complete" | "cancelled" | "none" {
  const query = new URLSearchParams(search);
  if (query.get("email_oauth") !== "1" || !query.get("state")) return "none";
  if (query.get("error") && !query.get("code")) return "cancelled";
  return query.get("code") ? "complete" : "none";
}

export function mergeEmailCredentialSummaries(
  current: readonly EmailIngestionResponse["credentials"][number][],
  summary: EmailIngestionResponse["credentials"][number],
): EmailIngestionResponse["credentials"] {
  return replaceOrAppendById(current, summary);
}

export function oauthCredentialIdForAccount(accountId: string, suffix?: string): string {
  const base = accountId.replace(/^email_account_/, "");
  const suffixPart = suffix ? `_${suffix}` : "";
  const baseLength = Math.max(1, 120 - suffixPart.length);
  return `email_credential_${base.slice(0, baseLength)}${suffixPart}`;
}

function newOAuthCredentialId(accountId: string): string {
  return oauthCredentialIdForAccount(
    accountId,
    crypto.randomUUID().replaceAll("-", "").slice(0, 12),
  );
}

export function removeFilterFromAccounts(
  accounts: readonly EmailAccountConfig[],
  filterId: string,
): EmailAccountConfig[] {
  return accounts.map((account) => ({
    ...account,
    filterIds: account.filterIds.filter((id) => id !== filterId),
  }));
}

export function assignFilterToAccounts(
  accounts: readonly EmailAccountConfig[],
  filterId: string,
  assignedAccountIds: readonly string[],
): EmailAccountConfig[] {
  const assigned = new Set(assignedAccountIds);
  return accounts.map((account) => ({
    ...account,
    filterIds: assigned.has(account.id)
      ? [...new Set([...account.filterIds, filterId])]
      : account.filterIds.filter((id) => id !== filterId),
  }));
}

export function orphanedEmailCredentialIds(
  previousAccounts: readonly EmailAccountConfig[],
  nextAccounts: readonly EmailAccountConfig[],
): string[] {
  const nextIds = new Set(
    nextAccounts.flatMap((account) => account.credentialId ? [account.credentialId] : []),
  );
  return [...new Set(
    previousAccounts.flatMap((account) => account.credentialId ? [account.credentialId] : []),
  )].filter((id) => !nextIds.has(id));
}

function populatedSampleLines(value: string): string[] {
  const seen = new Set<string>();
  return value.split(/\r?\n/u).flatMap((line) => {
    const trimmed = line.trim();
    const key = trimmed.toLowerCase();
    if (!trimmed || seen.has(key)) return [];
    seen.add(key);
    return [trimmed];
  });
}

export function mergeEmailOAuthRefresh(
  refreshed: EmailIngestionResponse,
  local: {
    initialized: boolean;
    accounts: EmailAccountConfig[];
    filters: EmailFilter[];
    confidenceThreshold: number;
    attachmentLimits?: EmailIngestionResponse["attachmentLimits"];
  },
  accountId?: string,
): EmailIngestionResponse {
  if (!local.initialized) return refreshed;
  const refreshedAccount = accountId
    ? refreshed.accounts.find((account) => account.id === accountId)
    : undefined;
  return {
    ...refreshed,
    accounts: accountId && refreshedAccount
      ? replaceOrAppendById(local.accounts, refreshedAccount)
      : local.accounts,
    filters: local.filters,
    confidenceThreshold: local.confidenceThreshold,
    attachmentLimits: local.attachmentLimits ?? refreshed.attachmentLimits,
  };
}

export function replaceOrAppendById<T extends { id: string }>(
  current: readonly T[],
  next: T,
): T[] {
  const index = current.findIndex((item) => item.id === next.id);
  if (index < 0) return [...current, next];
  return current.map((item, itemIndex) => itemIndex === index ? next : item);
}

export function EmailIngestionSettings({
  value,
  revisionId,
  canManage,
  intakes,
  onIntakesChanged,
  emailError,
  onSaved,
  confidenceThreshold,
  onError,
  onBusy,
}: Props) {
  const [accounts, setAccounts] = useState<EmailAccountConfig[]>([]);
  const [filters, setFilters] = useState<EmailFilter[]>([]);
  const [credentials, setCredentials] = useState<EmailIngestionResponse["credentials"]>([]);
  const [testingCredentialId, setTestingCredentialId] = useState<string>();
  const [savingCredentialId, setSavingCredentialId] = useState<string>();
  const [testSenders, setTestSenders] = useState("customer@example.com");
  const [testRecipients, setTestRecipients] = useState("support@example.com");
  const [testSubject, setTestSubject] = useState("");
  const [testBody, setTestBody] = useState("");
  const [filterTestResult, setFilterTestResult] = useState<string>();
  const oauthHandled = useRef(false);
  const [emailConfigurationInitialized, setEmailConfigurationInitialized] =
    useState(false);
  const [activeTab, setActiveTab] = useState<EmailSettingsTab>(() =>
    initialEmailSettingsTab(typeof window === "undefined" ? "" : window.location.search),
  );

  useEffect(() => {
    if (!value) return;
    setAccounts(value.accounts);
    setFilters(value.filters);
    setCredentials(value.credentials);
    setEmailConfigurationInitialized(true);
  }, [value]);

  useEffect(() => {
    const query = new URLSearchParams(window.location.search);
    const state = query.get("state");
    const code = query.get("code");
    const providerError = query.get("error");
    if (
      oauthHandled.current ||
      !emailConfigurationInitialized ||
      emailOAuthQueryState(window.location.search) === "none"
    )
      return;
    const clearOAuthQuery = () => {
      query.delete("email_oauth");
      query.delete("state");
      query.delete("code");
      query.delete("error");
      query.delete("error_description");
      const suffix = query.toString();
      window.history.replaceState(
        {},
        "",
        `${window.location.pathname}${suffix ? `?${suffix}` : ""}`,
      );
    };
    if (state && providerError && !code) {
      oauthHandled.current = true;
      onError("Email OAuth was canceled");
      clearOAuthQuery();
      return;
    }
    if (!state || !code) return;
    oauthHandled.current = true;
    void completeEmailOAuth(state, code)
      .then(async (completed) => {
        if (!completed) throw new Error("Email OAuth exchange failed");
        const refreshed = await fetchEmailIngestion();
        onSaved(mergeEmailOAuthRefresh(refreshed, {
          initialized: emailConfigurationInitialized,
          accounts,
          filters,
          confidenceThreshold: confidenceThreshold ?? value?.confidenceThreshold ?? 0.65,
          attachmentLimits: value?.attachmentLimits,
        }, completed.accountId));
        setCredentials(refreshed.credentials);
        setActiveTab("mailboxes");
        onError("");
      })
      .catch(() => onError("Email OAuth connection failed"))
      .finally(() => {
        clearOAuthQuery();
      });
  }, [accounts, confidenceThreshold, emailConfigurationInitialized, filters, onError, onSaved, value]);

  const move = (fromIndex: number, toIndex: number) => {
    if (fromIndex === toIndex || fromIndex < 0 || toIndex < 0) return;
    setAccounts((current) => {
      if (fromIndex >= current.length || toIndex >= current.length) return current;
      const next = [...current];
      const [moved] = next.splice(fromIndex, 1);
      next.splice(toIndex, 0, moved!);
      return next;
    });
  };

  const moveFilter = (fromIndex: number, toIndex: number) => {
    if (fromIndex === toIndex || fromIndex < 0 || toIndex < 0) return;
    setFilters((current) => {
      if (fromIndex >= current.length || toIndex >= current.length) return current;
      const next = [...current];
      const [moved] = next.splice(fromIndex, 1);
      next.splice(toIndex, 0, moved!);
      return next;
    });
  };

  const save = async () => {
    if (!revisionId || !value) return;
    if (filters.some((filter) => Boolean(filter.recipientPattern))) {
      setActiveTab("filters");
      onError("Replace or remove legacy recipient regexes before saving email settings.");
      return;
    }
    const previousAccounts = value.accounts;
    onBusy(true);
    onError("");
    try {
      await withApiActivity(async (signal) => {
        const state = await publishEmailIngestion({
          expectedRevisionId: revisionId,
          auditReason: "Update email ingestion settings",
          emailIngestion: {
            accounts,
            filters,
            confidenceThreshold: confidenceThreshold ?? value.confidenceThreshold,
            attachmentLimits: value.attachmentLimits,
          },
        }, { signal });
        const persistedAccounts = state.configuration.emailIngestion?.accounts ?? accounts;
        for (const credentialId of orphanedEmailCredentialIds(previousAccounts, persistedAccounts)) {
          signal.throwIfAborted();
          await revokeEmailCredential(credentialId, { signal }).catch(() => { signal.throwIfAborted(); });
        }
        const refreshed = await fetchEmailIngestion({ signal });
        setCredentials(refreshed.credentials);
        onSaved({
          ...value,
          accounts: persistedAccounts,
          filters: state.configuration.emailIngestion?.filters ?? filters,
          confidenceThreshold:
            state.configuration.emailIngestion?.confidenceThreshold ??
            (confidenceThreshold ?? value.confidenceThreshold),
          attachmentLimits:
            state.configuration.emailIngestion?.attachmentLimits ??
            value.attachmentLimits,
          states: refreshed.states,
          credentials: refreshed.credentials,
        });
      });
    } catch (error) {
      onError(
        error instanceof BrokerRequestError
          ? error.message
          : "Email ingestion settings could not be saved",
      );
    } finally {
      onBusy(false);
    }
  };

  const addAccount = (): EmailAccountConfig => {
    const id = `email_account_${crypto.randomUUID().replaceAll("-", "").slice(0, 12)}`;
    return {
      id,
      label: "Gmail mailbox",
      enabled: true,
      adapterId: "gmail",
      mailbox: "support@example.com",
      labelId: "INBOX",
      filterIds: [],
      pollIntervalSeconds: 60,
    };
  };

  const addFilter = (): EmailFilter => {
    const id = `email_filter_${crypto.randomUUID().replaceAll("-", "").slice(0, 12)}`;
    return {
      id,
      label: "New filter",
      enabled: true,
      senderPatterns: [],
      recipientPatterns: [],
      target: {
        kind: "repository",
        repositorySlug: value?.repositories[0]?.slug ?? "",
      },
    };
  };

  const saveAccount = async (
    account: EmailAccountConfig,
    credential?: { identity: string; secret: string },
  ): Promise<boolean> => {
    if (account.adapterId !== "imap") {
      setAccounts((current) => replaceOrAppendById(current, account));
      return true;
    }
    if (!revisionId || !value) return false;
    const previous = accounts.find((candidate) => candidate.id === account.id);
    const previousCredentialId = previous?.credentialId;
    const replacingCredential = Boolean(credential?.secret && previousCredentialId);
    const credentialId = credential?.secret
      ? oauthCredentialIdForAccount(
          account.id,
          replacingCredential
            ? crypto.randomUUID().replaceAll("-", "").slice(0, 12)
            : undefined,
        )
      : previousCredentialId;
    if (!credentialId) {
      onError("IMAP credentials are required for a new mailbox");
      return false;
    }
    setSavingCredentialId(account.id);
    onError("");
    let published = false;
    try {
      if (credential?.secret) {
        await saveEmailCredential({
          id: credentialId,
          adapterId: "imap",
          identity: credential.identity.trim(),
          secret: credential.secret,
        });
      }
      const nextAccount = { ...account, credentialId } as EmailAccountConfig;
      const nextAccounts = replaceOrAppendById(accounts, nextAccount);
      await publishEmailIngestion({
        expectedRevisionId: revisionId,
        auditReason: "Connect IMAP mailbox",
        emailIngestion: {
          accounts: nextAccounts,
          filters,
          confidenceThreshold: confidenceThreshold ?? value.confidenceThreshold,
          attachmentLimits: value.attachmentLimits,
        },
      });
      published = true;
      if (previousCredentialId && previousCredentialId !== credentialId)
        await revokeEmailCredential(previousCredentialId).catch(() => undefined);
      if (credential?.secret) {
        const result = await testEmailCredential(credentialId);
        if (!result.ok) onError(result.detail);
      }
      const refreshed = await fetchEmailIngestion();
      setAccounts(refreshed.accounts);
      setCredentials(refreshed.credentials);
      onSaved(refreshed);
      return true;
    } catch (error) {
      if (
        credential?.secret
        && !published
        && (!previousCredentialId || previousCredentialId !== credentialId)
      )
        await revokeEmailCredential(credentialId).catch(() => undefined);
      onError(error instanceof BrokerRequestError ? error.message : "IMAP mailbox could not be saved");
      return false;
    } finally {
      setSavingCredentialId(undefined);
    }
  };

  const saveFilter = (filter: EmailFilter, assignedAccountIds: readonly string[]): void => {
    setFilters((current) => replaceOrAppendById(current, filter));
    setAccounts((current) => assignFilterToAccounts(current, filter.id, assignedAccountIds));
  };

  const removeFilter = (id: string) => {
    setFilters((current) => current.filter((filter) => filter.id !== id));
    setAccounts((current) => removeFilterFromAccounts(current, id));
  };

  const testFilters = async () => {
    onBusy(true);
    onError("");
    setFilterTestResult(undefined);
    try {
      const result = await testEmailFilters({
        filters,
        senders: populatedSampleLines(testSenders),
        recipients: populatedSampleLines(testRecipients),
        subject: testSubject,
        body: testBody,
      });
      setFilterTestResult(
        result.matches.length
          ? result.matches
              .map((match) => `${match.filterId} → ${match.label}`)
              .join(", ")
          : "No filters matched this sample.",
      );
    } catch (error) {
      onError(
        error instanceof BrokerRequestError
          ? error.message
          : "Email filter test failed",
      );
    } finally {
      onBusy(false);
    }
  };

  const connectOAuth = async (account: EmailAccountConfig) => {
    if (!revisionId || !value) {
      onError("Email settings are still loading");
      return;
    }
    if (account.adapterId === "imap") return;
    const credentialId = newOAuthCredentialId(account.id);
    onBusy(true);
    onError("");
    try {
      const redirect = new URL("/settings?email_oauth=1", window.location.origin);
      const result = await beginEmailOAuth(
        credentialId,
        redirect.toString(),
        account,
        revisionId,
      );
      window.location.assign(result.authorizationUrl);
    } catch {
      onError("Email OAuth could not be started");
    } finally {
      onBusy(false);
    }
  };

  const testConnection = (id: string) => {
    setTestingCredentialId(id);
    onError("");
    void testEmailCredential(id)
      .then(async (result) => {
        if (result.ok) {
          const refreshed = await fetchEmailIngestion();
          setCredentials(refreshed.credentials);
          onSaved(refreshed);
        }
        onError(result.ok ? "" : result.detail);
      })
      .catch(() => onError("Email connection test failed"))
      .finally(() => setTestingCredentialId(undefined));
  };

  const revokeConnection = (id: string) => {
    void revokeEmailCredential(id)
      .then((summary) => {
        const nextCredentials = mergeEmailCredentialSummaries(credentials, summary);
        setCredentials(nextCredentials);
        if (value)
          onSaved({
            ...value,
            accounts,
            filters,
            confidenceThreshold: confidenceThreshold ?? value.confidenceThreshold,
            credentials: nextCredentials,
          });
      })
      .catch(() => onError("Email connection could not be revoked"));
  };

  return (
    <section
      className="settings-section"
      aria-labelledby="email-ingestion-heading"
    >
      <div className="settings-copy">
        <span className="settings-icon">
          <Mail size={18} />
        </span>
        <div className="email-settings-heading">
          <h2 id="email-ingestion-heading">Email ingestion</h2>
          <Tooltip content="Mailboxes are read-only. Faultline never sends, moves, deletes, flags, or marks messages read. Failed or quarantined attachments cannot be downloaded.">
            <button type="button" className="field-help" aria-label="About email ingestion safety"><Info size={14} aria-hidden="true" /></button>
          </Tooltip>
        </div>
      </div>
      {emailError && (
        <div className="callout warning" role="alert">
          <p>{emailError}</p>
        </div>
      )}
      {value ? (
        <>
          <div className="setting-value">
            <StateBadge
              state={
                accounts.some((account) => account.enabled)
                  ? "configured"
                  : "unconfigured"
              }
            />
            <span>
              {accounts.length} mailbox{accounts.length === 1 ? "" : "es"} ·{" "}
              {filters.length} routing filter{filters.length === 1 ? "" : "s"}
            </span>
          </div>
          <nav className="email-settings-tabs" aria-label="Email ingestion sections" role="tablist">
            {emailSettingsTabs.map((tab) => (
              <button
                key={tab.id}
                id={`email-settings-tab-${tab.id}`}
                className={activeTab === tab.id ? "active" : ""}
                aria-controls={`email-settings-panel-${tab.id}`}
                aria-selected={activeTab === tab.id}
                role="tab"
                onClick={() => setActiveTab(tab.id)}
              >
                {tab.label}
              </button>
            ))}
          </nav>
          <div id="email-settings-panel-mailboxes" className="email-settings-panel" role="tabpanel" aria-labelledby="email-settings-tab-mailboxes" hidden={activeTab !== "mailboxes"}>
            <EmailAccountList
              accounts={accounts}
              credentials={credentials}
              states={value.states}
              canManage={canManage}
              onReorder={move}
              onSave={saveAccount}
              onConnectOAuth={connectOAuth}
              onTestConnection={testConnection}
              onRevokeConnection={revokeConnection}
              testingCredentialId={testingCredentialId}
              savingAccountId={savingCredentialId}
              onRemove={(id) => setAccounts((current) => current.filter((account) => account.id !== id))}
              onAdd={addAccount}
            />
            {canManage && (
              <div className="email-settings-actions">
                <button className="button primary" onClick={() => void save()}>
                  <Save size={15} /> Save email settings
                </button>
              </div>
            )}
          </div>
          <div id="email-settings-panel-filters" className="email-settings-panel" role="tabpanel" aria-labelledby="email-settings-tab-filters" hidden={activeTab !== "filters"}>
            <EmailFilterList
              filters={filters}
              accounts={accounts}
              repositories={value.repositories}
              canManage={canManage}
              onReorder={moveFilter}
              onSave={saveFilter}
              onRemove={removeFilter}
              onAdd={addFilter}
            />
            {canManage && (
              <details className="settings-disclosure">
                <summary>Test filters against a sample</summary>
                <div className="settings-disclosure-content">
                  <div className="field-grid email-sample-form">
                    <label>
                      Sender samples
                      <textarea rows={2} maxLength={10_000} value={testSenders} onChange={(event) => setTestSenders(event.target.value)} />
                    </label>
                    <label>
                      Recipient samples
                      <textarea rows={2} maxLength={10_000} value={testRecipients} onChange={(event) => setTestRecipients(event.target.value)} />
                    </label>
                    <label>
                      Subject
                      <input maxLength={1_000} value={testSubject} onChange={(event) => setTestSubject(event.target.value)} />
                    </label>
                    <label className="email-sample-body">
                      Body
                      <textarea rows={3} maxLength={200_000} value={testBody} onChange={(event) => setTestBody(event.target.value)} />
                    </label>
                    <div className="email-sample-actions">
                      <button type="button" className="button secondary" onClick={() => void testFilters()}>Test filters</button>
                      {filterTestResult && <small role="status">{filterTestResult}</small>}
                    </div>
                  </div>
                </div>
              </details>
            )}
            {canManage && (
              <div className="email-settings-actions">
                <button className="button primary" onClick={() => void save()}>
                  <Save size={15} /> Save email settings
                </button>
              </div>
            )}
          </div>
          <div id="email-settings-panel-review" className="email-settings-panel" role="tabpanel" aria-labelledby="email-settings-tab-review" hidden={activeTab !== "review"}>
          {canManage && value && <EmailIntakeReview accounts={accounts} repositories={value.repositories} intakes={intakes} onIntakesChanged={onIntakesChanged} initialIntakeId={initialIntakeId(typeof window === "undefined" ? "" : window.location.search)} />}
          </div>
        </>
      ) : !emailError ? (
        null
      ) : null}
    </section>
  );
}
