import { useState } from "react";
import { EmailAddressPatternSchema, type EmailAccountConfig, type EmailFilter } from "@faultline/contracts";
import type { EmailIngestionResponse } from "../../api.js";
import { Dialog } from "../../components/Dialog.js";
import { Drawer } from "../../components/Drawer.js";

export type EmailDrawerMode = "add" | "edit";

export interface ImapCredentialDraft {
  identity: string;
  secret: string;
}

export type ConfiguredRepository = EmailIngestionResponse["repositories"][number];

export function isEmailCredentialConnected(
  credential: EmailIngestionResponse["credentials"][number] | undefined,
): boolean {
  return Boolean(credential && !credential.revokedAt && credential.lastVerifiedAt);
}

function validEmailAddress(value: string): boolean {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/u.test(value.trim());
}

function mailboxValidationError(
  account: EmailAccountConfig,
  imapDraft: ImapCredentialDraft | undefined,
  storedCredential: EmailIngestionResponse["credentials"][number] | undefined,
): string | undefined {
  if (!account.label.trim()) return "Account label is required.";
  if (!Number.isInteger(account.pollIntervalSeconds) || account.pollIntervalSeconds < 5 || account.pollIntervalSeconds > 86_400)
    return "Polling interval must be between 5 and 86,400 seconds.";
  if (account.adapterId === "imap") {
    if (!imapDraft?.identity.trim()) return "IMAP username is required.";
    if (!storedCredential && !imapDraft.secret) return "IMAP password is required for a new mailbox.";
    if (storedCredential && imapDraft.identity.trim() !== storedCredential.identity && !imapDraft.secret)
      return "Enter the password to change the IMAP username.";
    if (!account.host.trim()) return "IMAP host is required.";
    if (!account.folder.trim()) return "IMAP folder is required.";
    if (!Number.isInteger(account.port) || account.port < 1 || account.port > 65_535)
      return "IMAP port must be between 1 and 65,535.";
  } else if (account.adapterId === "gmail") {
    if (!account.labelId.trim()) return "Gmail label is required.";
  } else {
    if (!account.mailbox.trim() || !validEmailAddress(account.mailbox)) return "A valid Microsoft 365 mailbox is required.";
    if (!account.folderId.trim()) return "Graph folder is required.";
  }
  return undefined;
}

function configuredTargetValues(
  repositories: readonly ConfiguredRepository[],
  kind: EmailFilter["target"]["kind"],
): string[] {
  if (kind === "repository") return [...new Set(repositories.map((repository) => repository.slug))];
  return [...new Set(repositories.flatMap((repository) => repository.associations.services))];
}

function targetValue(target: EmailFilter["target"]): string {
  return target.kind === "repository" ? target.repositorySlug : target.service;
}

function populatedEmailPatterns(patterns: readonly string[] | undefined): string[] {
  const seen = new Set<string>();
  return (patterns ?? []).flatMap((pattern) => {
    const trimmed = pattern.trim();
    const key = trimmed.toLowerCase();
    if (!trimmed || seen.has(key)) return [];
    seen.add(key);
    return [trimmed];
  });
}

function filterValidationError(
  filter: EmailFilter,
  repositories: readonly ConfiguredRepository[],
  accounts: readonly EmailAccountConfig[],
  assignedAccountIds: readonly string[],
  mode: EmailDrawerMode,
  legacyTarget?: EmailFilter["target"],
): string | undefined {
  if (!filter.label.trim()) return "Filter label is required.";
  if (filter.enabled && !accounts.some((account) => assignedAccountIds.includes(account.id)))
    return "Assign this filter to at least one mailbox.";
  const value = targetValue(filter.target);
  const configuredValues = configuredTargetValues(repositories, filter.target.kind);
  const isCurrentLegacyTarget = mode === "edit"
    && legacyTarget?.kind === filter.target.kind
    && targetValue(legacyTarget) === value;
  if (!value.trim()) {
    if (!configuredValues.length && !isCurrentLegacyTarget)
      return filter.target.kind === "repository"
        ? "Select a configured repository."
        : "Select a configured service association.";
    return filter.target.kind === "repository"
      ? "Repository slug is required."
      : "Service name is required.";
  }
  if (!configuredValues.includes(value) && !isCurrentLegacyTarget) {
    return filter.target.kind === "repository"
      ? "Select a configured repository."
      : "Select a configured service association.";
  }
  const senderPatterns = populatedEmailPatterns(filter.senderPatterns);
  const recipientPatterns = populatedEmailPatterns(filter.recipientPatterns);
  if (senderPatterns.length > 50) return "Sender email patterns are limited to 50 entries.";
  if (recipientPatterns.length > 50) return "Recipient email patterns are limited to 50 entries.";
  if (filter.recipientPattern && recipientPatterns.length === 0)
    return "Replace or remove the active legacy recipient regex before saving.";
  if (
    senderPatterns.length === 0
    && recipientPatterns.length === 0
    && !filter.subjectPattern?.trim()
    && !filter.bodyPattern?.trim()
  ) return "Add at least one sender, recipient, subject, or body condition.";
  for (const [label, patterns] of [
    ["Sender", senderPatterns],
    ["Recipient", recipientPatterns],
  ] as const) {
    for (const pattern of patterns) {
      const parsed = EmailAddressPatternSchema.safeParse(pattern);
      if (!parsed.success)
        return `${label} email pattern is invalid: ${parsed.error.issues[0]?.message ?? "Use one address pattern per line."}`;
    }
  }
  const patterns = [
    ["Subject", filter.subjectPattern],
    ["Body", filter.bodyPattern],
  ] as const;
  const selected = patterns.filter(([, pattern]) => pattern?.trim());
  for (const [label, pattern] of selected) {
    const normalizedPattern = pattern!.trim();
    if (normalizedPattern.length > 500)
      return `${label} regex must contain 1-500 characters.`;
    if (/[\u0000-\u001f\u007f]/u.test(normalizedPattern))
      return `${label} regex cannot contain control characters.`;
    if (/\\(?:[1-9][0-9]*|k<|k')/u.test(normalizedPattern))
      return `${label} regex cannot use backreferences.`;
    if (/\(\?(?:[=!<:]|<[=!])/u.test(normalizedPattern))
      return `${label} regex cannot use lookarounds or inline extensions.`;
    try {
      new RegExp(normalizedPattern, "iu");
    } catch {
      return `${label} regex is invalid.`;
    }
  }
  return undefined;
}

export function MailboxDrawer({
  account,
  mode,
  credentials,
  canManage,
  imapDraft,
  onImapDraftChange,
  onClose,
  onSave,
  onChange,
  onConnectOAuth,
  onTestConnection,
  onRevokeConnection,
  testingCredentialId,
  saving,
}: {
  account: EmailAccountConfig;
  mode: EmailDrawerMode;
  credentials: EmailIngestionResponse["credentials"];
  canManage: boolean;
  imapDraft?: ImapCredentialDraft;
  onImapDraftChange(next: ImapCredentialDraft): void;
  onClose(): void;
  onSave(): void | Promise<boolean | void>;
  onChange(next: EmailAccountConfig): void;
  onConnectOAuth(account: EmailAccountConfig): void;
  onTestConnection(id: string): void;
  onRevokeConnection(id: string): void;
  testingCredentialId?: string;
  saving: boolean;
}) {
  const [submitted, setSubmitted] = useState(false);
  const [revokeCredentialId, setRevokeCredentialId] = useState<string>();
  const accountCredential = account.credentialId
    ? credentials.find((credential) => credential.id === account.credentialId)
    : undefined;
  const connectedCredential = isEmailCredentialConnected(accountCredential)
    ? accountCredential
    : undefined;
  const oauthProvider = account.adapterId === "gmail" ? "Gmail" : "Microsoft 365";
  const oauthNeedsConnection = account.adapterId !== "imap" && !connectedCredential;
  const update = (patch: Partial<EmailAccountConfig>) =>
    onChange({ ...account, ...patch } as EmailAccountConfig);
  const changeAdapter = (adapterId: EmailAccountConfig["adapterId"]) => {
    if (account.adapterId === adapterId) return;
    const base = {
      id: account.id,
      label: account.label,
      enabled: account.enabled,
      filterIds: account.filterIds,
      pollIntervalSeconds: account.pollIntervalSeconds,
    };
    if (adapterId === "imap") {
      onImapDraftChange({ identity: "", secret: "" });
      onChange({ ...base, adapterId, host: "", port: 993, folder: "INBOX", tls: true });
    } else if (adapterId === "gmail") {
      onImapDraftChange({ identity: "", secret: "" });
      onChange({ ...base, adapterId, mailbox: "support@example.com", labelId: "INBOX" });
    } else {
      onImapDraftChange({ identity: "", secret: "" });
      onChange({ ...base, adapterId, mailbox: "", folderId: "inbox" });
    }
  };
  const validationError = submitted
    ? mailboxValidationError(account, imapDraft, accountCredential)
    : undefined;
  const startOAuth = () => {
    setSubmitted(true);
    if (mailboxValidationError(account, imapDraft, accountCredential)) return;
    onConnectOAuth(account);
  };
  const submit = (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setSubmitted(true);
    if (mailboxValidationError(account, imapDraft, accountCredential)) return;
    if (oauthNeedsConnection) {
      onConnectOAuth(account);
      return;
    }
    onSave();
  };
  const pendingRevoke = revokeCredentialId
    ? credentials.find((credential) => credential.id === revokeCredentialId)
    : undefined;
  const invalid = (condition: boolean) => submitted && condition;

  const drawer = (
    <Drawer
      open
      title={mode === "add" ? "Add mailbox" : "Edit mailbox"}
      subtitle={account.adapterId === "imap"
        ? "Saving this mailbox publishes IMAP connection changes immediately."
        : oauthNeedsConnection
          ? `Connect ${oauthProvider} to publish this mailbox after consent.`
          : "Changes stay local until you save email settings. Reconnects apply after consent."}
      onClose={onClose}
    >
        <form className="drawer-form" onSubmit={submit} onInvalid={() => setSubmitted(true)} aria-describedby={validationError ? "mailbox-drawer-error" : undefined}>
          <div className="field-grid email-account-form">
            <label>
              Account label
              <input required minLength={1} disabled={!canManage} aria-invalid={invalid(!account.label.trim())} value={account.label} onChange={(event) => update({ label: event.target.value })} />
            </label>
            <label>
              Provider
              <select required disabled={!canManage || mode === "edit"} aria-invalid={invalid(!account.adapterId)} value={account.adapterId} onChange={(event) => changeAdapter(event.target.value as EmailAccountConfig["adapterId"]) }>
                <option value="imap">TLS IMAP</option>
                <option value="gmail">Gmail readonly</option>
                <option value="microsoft-365">Microsoft Graph Mail.Read</option>
              </select>
              {mode === "edit" && <small className="form-hint">Provider cannot be changed after a mailbox is configured.</small>}
            </label>
            {account.adapterId === "imap" ? (
              <>
                <label>
                  IMAP username
                  <input required minLength={1} disabled={!canManage} aria-invalid={invalid(!imapDraft?.identity.trim())} value={imapDraft?.identity ?? ""} onChange={(event) => onImapDraftChange({ identity: event.target.value, secret: imapDraft?.secret ?? "" })} />
                </label>
                <label>
                  IMAP password
                  <input required={!accountCredential} minLength={1} disabled={!canManage} aria-invalid={invalid(!accountCredential && !imapDraft?.secret)} type="password" placeholder={accountCredential ? "Enter to replace saved password" : undefined} value={imapDraft?.secret ?? ""} onChange={(event) => onImapDraftChange({ identity: imapDraft?.identity ?? "", secret: event.target.value })} />
                </label>
                <label>
                  IMAP host
                  <input required minLength={1} disabled={!canManage} placeholder="imap.example.com" aria-invalid={invalid(!account.host.trim())} value={account.host} onChange={(event) => update({ host: event.target.value })} />
                </label>
                <label>
                  Folder
                  <input required minLength={1} disabled={!canManage} aria-invalid={invalid(!account.folder.trim())} value={account.folder} onChange={(event) => update({ folder: event.target.value })} />
                </label>
                <label>
                  Port
                  <input required disabled={!canManage} aria-invalid={invalid(!Number.isInteger(account.port) || account.port < 1 || account.port > 65_535)} type="number" min="1" max="65535" step="1" value={account.port} onChange={(event) => update({ port: Number(event.target.value) })} />
                </label>
              </>
            ) : (
              <>
                {account.adapterId === "microsoft-365" && (
                  <label>
                    Mailbox
                    <input required type="email" disabled={!canManage} placeholder="mailbox@example.com" aria-invalid={invalid(!validEmailAddress(account.mailbox))} value={account.mailbox} onChange={(event) => update({ mailbox: event.target.value })} />
                  </label>
                )}
                <label>
                  {account.adapterId === "gmail" ? "Gmail label" : "Graph folder"}
                  <input required minLength={1} disabled={!canManage} aria-invalid={invalid(account.adapterId === "gmail" ? !account.labelId.trim() : !account.folderId.trim())} value={account.adapterId === "gmail" ? account.labelId : account.folderId} onChange={(event) => update(account.adapterId === "gmail" ? { labelId: event.target.value } : { folderId: event.target.value })} />
                </label>
              </>
            )}
            <label>
              Poll interval (seconds)
              <input required disabled={!canManage} aria-invalid={invalid(!Number.isInteger(account.pollIntervalSeconds) || account.pollIntervalSeconds < 5 || account.pollIntervalSeconds > 86_400)} type="number" min="5" max="86400" step="1" value={account.pollIntervalSeconds} onChange={(event) => update({ pollIntervalSeconds: Number(event.target.value) })} />
            </label>
            <label className="settings-toggle settings-toggle-card">
              <input disabled={!canManage} type="checkbox" checked={account.enabled} onChange={(event) => update({ enabled: event.target.checked })} />
              <span><strong>Mailbox enabled</strong><small>Polling remains read-only and never changes the source mailbox.</small></span>
            </label>
          </div>
          {account.adapterId === "imap" ? (
            <div className="email-account-connection">
              <div role="status" aria-live="polite">
                <strong>IMAP credentials</strong>
                <small>
                  {connectedCredential
                    ? `Connected as ${connectedCredential.identity}.`
                    : accountCredential && !accountCredential.revokedAt
                      ? "Credentials are saved; test the connection to verify them."
                      : "Enter credentials for read-only mailbox access."}
                </small>
              </div>
              {accountCredential && !accountCredential.revokedAt && (
                <>
                  <button type="button" className="button secondary" disabled={testingCredentialId === accountCredential.id} onClick={() => onTestConnection(accountCredential.id)}>
                    Test connection
                  </button>
                  <button type="button" className="button secondary" disabled={!canManage} onClick={() => setRevokeCredentialId(accountCredential.id)}>Revoke</button>
                </>
              )}
            </div>
          ) : (
            <div className="email-account-connection">
              <div role="status" aria-live="polite">
                <strong>{oauthProvider} connection</strong>
                <small>
                  {connectedCredential
                    ? `Connected as ${connectedCredential.identity}.`
                    : accountCredential && !accountCredential.revokedAt
                      ? "OAuth consent has not completed for this mailbox."
                      : `Connect ${oauthProvider} for read-only mailbox access.`}
                </small>
              </div>
              {connectedCredential && (
                <>
                  <button type="button" className="button secondary" disabled={!canManage} onClick={startOAuth}>Reconnect {oauthProvider}</button>
                  <button type="button" className="button secondary" disabled={testingCredentialId === connectedCredential.id} onClick={() => onTestConnection(connectedCredential.id)}>
                    Test connection
                  </button>
                  <button type="button" className="button secondary" disabled={!canManage} onClick={() => setRevokeCredentialId(connectedCredential.id)}>Revoke</button>
                </>
              )}
            </div>
          )}
          {validationError && <p id="mailbox-drawer-error" className="form-error" role="alert">{validationError}</p>}
          <div className="drawer-actions">
            <button type="button" className="button secondary" onClick={onClose}>Cancel</button>
            <button type="submit" className="button primary" disabled={!canManage || (!oauthNeedsConnection && saving)}>
              {oauthNeedsConnection ? `Connect ${oauthProvider}` : "Save mailbox"}
            </button>
          </div>
        </form>
    </Drawer>
  );
  return pendingRevoke ? (
    <Dialog
      open
      title="Revoke email credentials?"
      description={`This immediately disconnects ${pendingRevoke.identity} from read-only mailbox polling.`}
      onClose={() => setRevokeCredentialId(undefined)}
    >
      <div className="dialog-actions">
        <button type="button" className="button secondary" onClick={() => setRevokeCredentialId(undefined)}>Keep credentials</button>
        <button
          type="button"
          className="button danger"
          onClick={() => {
            const id = revokeCredentialId;
            setRevokeCredentialId(undefined);
            if (id) onRevokeConnection(id);
          }}
        >
          Revoke credentials
        </button>
      </div>
    </Dialog>
  ) : drawer;
}

export function EmailFilterDrawer({
  filter,
  mode,
  repositories,
  accounts,
  assignedAccountIds,
  legacyTarget,
  canManage,
  onClose,
  onSave,
  onChange,
  onAssignedAccountIdsChange,
}: {
  filter: EmailFilter;
  mode: EmailDrawerMode;
  repositories: readonly ConfiguredRepository[];
  accounts: readonly EmailAccountConfig[];
  assignedAccountIds: readonly string[];
  legacyTarget?: EmailFilter["target"];
  canManage: boolean;
  onClose(): void;
  onSave(filter: EmailFilter, assignedAccountIds: readonly string[]): void | Promise<boolean | void>;
  onChange(filter: EmailFilter): void;
  onAssignedAccountIdsChange(accountIds: string[]): void;
}) {
  const [submitted, setSubmitted] = useState(false);
  const validationError = submitted
    ? filterValidationError(filter, repositories, accounts, assignedAccountIds, mode, legacyTarget)
    : undefined;
  const submit = (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setSubmitted(true);
    if (filterValidationError(filter, repositories, accounts, assignedAccountIds, mode, legacyTarget)) return;
    const canonicalFilter: EmailFilter = {
      id: filter.id,
      label: filter.label,
      enabled: filter.enabled,
      senderPatterns: populatedEmailPatterns(filter.senderPatterns),
      recipientPatterns: populatedEmailPatterns(filter.recipientPatterns),
      subjectPattern: filter.subjectPattern,
      bodyPattern: filter.bodyPattern,
      target: filter.target,
    };
    onSave(canonicalFilter, assignedAccountIds);
  };
  const configuredValues = configuredTargetValues(repositories, filter.target.kind);
  const legacyForKind = legacyTarget?.kind === filter.target.kind
    && !configuredValues.includes(targetValue(legacyTarget));
  return (
    <Drawer open title={mode === "add" ? "Add routing filter" : "Edit routing filter"} subtitle="Changes stay local until you save email settings." onClose={onClose}>
      <form className="drawer-form" onSubmit={submit} onInvalid={() => setSubmitted(true)} aria-describedby={validationError ? "filter-drawer-error" : undefined}>
        {filter.recipientPattern && <div className="callout warning"><div><p>This filter still has an active legacy recipient regex. Replace it with recipient email patterns, or remove it if another condition should define the filter.</p><button type="button" className="button secondary callout-action" aria-label="Remove legacy recipient regex condition" disabled={!canManage} onClick={() => { const next = { ...filter }; delete next.recipientPattern; onChange(next); }}>Remove legacy condition</button></div></div>}
        <div className="field-grid email-filter-form">
          <label className="email-filter-full">Filter label<input required minLength={1} disabled={!canManage} aria-invalid={submitted && !filter.label.trim()} value={filter.label} onChange={(event) => onChange({ ...filter, label: event.target.value })} /></label>
          <fieldset className="email-filter-mailboxes email-filter-full">
            <legend>Mailboxes</legend>
            {accounts.map((account) => <label className="settings-toggle" key={account.id}>
              <input
                disabled={!canManage}
                type="checkbox"
                checked={assignedAccountIds.includes(account.id)}
                onChange={(event) => onAssignedAccountIdsChange(event.target.checked
                  ? [...new Set([...assignedAccountIds, account.id])]
                  : assignedAccountIds.filter((id) => id !== account.id))}
              />
              <span>{account.label}</span>
            </label>)}
            {accounts.length === 0 && <small>No mailboxes are configured.</small>}
          </fieldset>
          <label>Sender email patterns<textarea rows={3} maxLength={16_049} disabled={!canManage} aria-invalid={submitted && Boolean(validationError?.startsWith("Sender"))} value={(filter.senderPatterns ?? []).join("\n")} onChange={(event) => onChange({ ...filter, senderPatterns: event.target.value.split(/\r?\n/u) })} /></label>
          <label>Recipient email patterns<textarea rows={3} maxLength={16_049} disabled={!canManage} aria-invalid={submitted && Boolean(validationError?.match(/recipient|legacy/iu))} value={(filter.recipientPatterns ?? []).join("\n")} onChange={(event) => onChange({ ...filter, recipientPatterns: event.target.value.split(/\r?\n/u) })} /></label>
          <label className="email-filter-full">Subject regex<input maxLength={500} disabled={!canManage} value={filter.subjectPattern ?? ""} onChange={(event) => onChange({ ...filter, subjectPattern: event.target.value || undefined })} /></label>
          <label className="email-filter-full">Body regex<textarea rows={3} maxLength={500} disabled={!canManage} value={filter.bodyPattern ?? ""} onChange={(event) => onChange({ ...filter, bodyPattern: event.target.value || undefined })} /></label>
          <label>Target kind<select disabled={!canManage} value={filter.target.kind} onChange={(event) => onChange({ ...filter, target: event.target.value === "service" ? { kind: "service", service: "" } : { kind: "repository", repositorySlug: "" } })}><option value="repository">Repository</option><option value="service">Service association</option></select></label>
          <label>
            {filter.target.kind === "repository" ? "Repository" : "Service association"}
            <select
              required
              disabled={!canManage}
              aria-invalid={submitted && Boolean(validationError?.match(/repository|service/iu))}
              value={targetValue(filter.target)}
              onChange={(event) => onChange({
                ...filter,
                target: filter.target.kind === "repository"
                  ? { kind: "repository", repositorySlug: event.target.value }
                  : { kind: "service", service: event.target.value },
              })}
            >
              <option value="">Select a {filter.target.kind === "repository" ? "repository" : "service association"}</option>
              {configuredValues.map((value) => <option key={value} value={value}>{value}</option>)}
              {legacyForKind && <option disabled value={targetValue(legacyTarget!)}>{targetValue(legacyTarget!)} (current, unavailable)</option>}
            </select>
            {!configuredValues.length && !legacyForKind && (
              <small className="form-hint" role="status">
                No configured {filter.target.kind === "repository" ? "repositories" : "service associations"} are available. Add one to tenant configuration before saving this filter.
              </small>
            )}
          </label>
          <label className="settings-toggle settings-toggle-card"><input disabled={!canManage} type="checkbox" checked={filter.enabled} onChange={(event) => onChange({ ...filter, enabled: event.target.checked })} /><span><strong>Filter enabled</strong><small>Disabled filters remain available for review but do not route new messages.</small></span></label>
        </div>
        {validationError && <p id="filter-drawer-error" className="form-error" role="alert">{validationError}</p>}
        <div className="drawer-actions"><button type="button" className="button secondary" onClick={onClose}>Cancel</button><button type="submit" className="button primary" disabled={!canManage}>Save filter</button></div>
      </form>
    </Drawer>
  );
}
