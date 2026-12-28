import { Bot, CircleDot, LogOut, Mail, MonitorCog, ShieldCheck } from "lucide-react";
import { useState } from "react";
import { useEffect } from "react";
import { Link, useSearchParams } from "react-router-dom";
import type { EmailIntakeReviewItem, RepositoryDesiredState } from "@faultline/contracts";
import { BrokerRequestError } from "@faultline/broker-client";
import { fetchConfiguration, fetchConfigurationRevisions, fetchEmailIngestion, publishConfiguration, rollbackConfiguration, type EmailIngestionResponse } from "../api.js";
import { fetchAzureDevOpsIngestion, type AzureDevOpsIngestionResponse } from "../api-azure-devops.js";
import { fetchEmailIntakeReview } from "../api-email-intake-review.js";
import { useAuth } from "../auth.js";
import { Toast } from "../components/overlays.js";
import { ScreenHeader } from "../components/Shell.js";
import { formatDate, StateBadge } from "../components/ui.js";
import { useSystem } from "../system.js";
import { useTheme, type ThemePreference } from "../theme.js";
import { ConfigurationHistory } from "./settings/ConfigurationHistory.js";
import { EmailIngestionSettings } from "./settings/EmailIngestionSettings.js";
import { AzureDevOpsSettings } from "./settings/AzureDevOpsSettings.js";
import { OdinIngestionSettings } from "./settings/OdinIngestionSettings.js";
import { IntegrationsPanel } from "./settings/IntegrationsPanel.js";
import { ConnectedAppsPanel } from "./settings/ConnectedAppsPanel.js";
import { ActivityScreen } from "./ActivityScreen.js";
import { ApprovalsScreen } from "./ApprovalsScreen.js";
import type { HubSourceSummary } from "../api-hub-sources.js";

type SettingsTab =
  | "general"
  | "email"
  | "odin"
  | "azure-devops"
  | "policies"
  | "integrations"
  | "connected-apps"
  | "history";

const settingsTabs: readonly { id: SettingsTab; label: string }[] = [
  { id: "general", label: "General" },
  { id: "email", label: "Email ingestion" },
  { id: "odin", label: "Odin ingestion" },
  { id: "azure-devops", label: "Azure DevOps" },
  { id: "policies", label: "Policies" },
  { id: "integrations", label: "Integrations" },
  { id: "connected-apps", label: "Connected apps" },
  { id: "history", label: "History" },
];

export function initialSettingsTab(search: string): SettingsTab {
  const query = new URLSearchParams(search);
  if (query.get("email_oauth") === "1") return "email";
  const tab = query.get("tab");
  return settingsTabs.some((candidate) => candidate.id === tab)
    ? tab as SettingsTab
    : "general";
}

export function confidenceThresholdPercent(value: number): number {
  return Math.round(Math.min(1, Math.max(0, value)) * 100);
}

export function confidenceThresholdFromPercent(value: number): number {
  return Number.isFinite(value)
    ? Math.min(100, Math.max(0, value)) / 100
    : 0.65;
}

export function buildPoliciesConfiguration(
  base: RepositoryDesiredState["configuration"],
  input: {
    detailedDays: number;
    highLevelDays: number;
    recurrenceHours: number;
    nanoClassTier: string;
    miniClassTier: string;
    semanticClustering: boolean;
    emailIngestion?: Pick<EmailIngestionResponse, "accounts" | "filters" | "attachmentLimits">;
    confidenceThreshold: number;
    canManageEmail: boolean;
  },
): RepositoryDesiredState["configuration"] {
  return {
    ...base,
    retention: {
      detailedDays: input.detailedDays,
      highLevelDays: input.highLevelDays,
    },
    triage: {
      recurrenceWindowMinutes: Math.round(input.recurrenceHours * 60),
      nanoClassTier: input.nanoClassTier,
      miniClassTier: input.miniClassTier,
      semanticClustering: input.semanticClustering,
    },
    ...(input.canManageEmail && input.emailIngestion
      ? {
          emailIngestion: {
            accounts: input.emailIngestion.accounts,
            filters: input.emailIngestion.filters,
            confidenceThreshold: Math.min(1, Math.max(0, input.confidenceThreshold)),
            attachmentLimits: input.emailIngestion.attachmentLimits,
          },
        }
      : {}),
  };
}

export function SettingsScreen({ intakeAdapter, sourceSummary }: { intakeAdapter?: "email" | "azure-devops" | "odin"; sourceSummary?: HubSourceSummary } = {}) {
  const [params, setParams] = useSearchParams();
  const { auth, logout } = useAuth();
  const { preference, resolved, setPreference } = useTheme();
  const { health } = useSystem();
  const [busy, setBusy] = useState(false);
  const [configuration, setConfiguration] = useState<RepositoryDesiredState>();
  const [revisions, setRevisions] = useState<RepositoryDesiredState[]>([]);
  const [detailedDays, setDetailedDays] = useState(30);
  const [highLevelDays, setHighLevelDays] = useState(365);
  const [recurrenceHours, setRecurrenceHours] = useState(24);
  const [nanoClassTier, setNanoClassTier] = useState("nano-class");
  const [miniClassTier, setMiniClassTier] = useState("mini-class");
  const [semanticClustering, setSemanticClustering] = useState(false);
  const [notice, setNotice] = useState<string>();
  const [error, setError] = useState<string>();
  const [emailIngestion, setEmailIngestion] = useState<EmailIngestionResponse>();
  const [emailConfidenceThreshold, setEmailConfidenceThreshold] = useState(0.65);
  const [emailIntakes, setEmailIntakes] = useState<EmailIntakeReviewItem[]>([]);
  const [emailError, setEmailError] = useState<string>();
  const [azureDevOps, setAzureDevOps] = useState<AzureDevOpsIngestionResponse>();
  const [azureDevOpsError, setAzureDevOpsError] = useState<string>();
  const activeTab = intakeAdapter ?? initialSettingsTab(params.toString());
  const user = auth.state === "authenticated" ? auth.user : undefined;
  const canManageEmail = !user?.roles?.length || user.roles.includes("tenant-admin");
  const applyConfiguration = (state: RepositoryDesiredState) => {
    setConfiguration(state);
    setDetailedDays(state.configuration.retention.detailedDays);
    setHighLevelDays(state.configuration.retention.highLevelDays);
    setRecurrenceHours(
      state.configuration.triage.recurrenceWindowMinutes / 60,
    );
    setNanoClassTier(state.configuration.triage.nanoClassTier);
    setMiniClassTier(state.configuration.triage.miniClassTier);
    setSemanticClustering(state.configuration.triage.semanticClustering);
  };
  const handleMutationError = async (
    caught: unknown,
    fallback: string,
  ) => {
    if (caught instanceof BrokerRequestError && caught.status === 409) {
      const [state, history] = await Promise.all([
        fetchConfiguration(),
        fetchConfigurationRevisions(),
      ]);
      applyConfiguration(state);
      setRevisions(history);
      setError(
        `${caught.message} The latest tenant configuration has been reloaded.`,
      );
      return;
    }
    setError(caught instanceof Error ? caught.message : fallback);
  };
  useEffect(() => {
    void Promise.all([fetchConfiguration(), fetchConfigurationRevisions()]).then(([state, history]) => {
      applyConfiguration(state);
      setRevisions(history);
    }).catch((caught: Error) => setError(caught.message));
  }, []);
  useEffect(() => {
    setEmailError(undefined);
    if (!canManageEmail) {
      setEmailIngestion(undefined);
      setEmailIntakes([]);
      return;
    }
    void fetchEmailIngestion().then((state) => {
      setEmailIngestion(state);
      setEmailConfidenceThreshold(state.confidenceThreshold);
    }).catch((caught: Error) => setEmailError(caught.message));
    void fetchEmailIntakeReview().then(setEmailIntakes).catch((caught: Error) => setEmailError(caught.message));
  }, [canManageEmail]);
  useEffect(() => {
    setAzureDevOpsError(undefined);
    if (!canManageEmail) {
      setAzureDevOps(undefined);
      return;
    }
    void fetchAzureDevOpsIngestion()
      .then(setAzureDevOps)
      .catch((caught: Error) => setAzureDevOpsError(caught.message));
  }, [canManageEmail]);
  const savePolicies = async () => {
    if (!configuration || (canManageEmail && !emailIngestion)) return;
    setBusy(true); setError(undefined);
    try {
      const latestConfiguration = await fetchConfiguration();
      const state = await publishConfiguration({
        expectedRevisionId: latestConfiguration.revisionId,
        auditReason: "Update tenant policies",
        configuration: buildPoliciesConfiguration(latestConfiguration.configuration, {
          detailedDays,
          highLevelDays,
          recurrenceHours,
          nanoClassTier,
          miniClassTier,
          semanticClustering,
          emailIngestion: latestConfiguration.configuration.emailIngestion ?? emailIngestion,
          confidenceThreshold: emailConfidenceThreshold,
          canManageEmail,
        }),
      });
      applyConfiguration(state);
      setRevisions(await fetchConfigurationRevisions());
      const nextEmail = state.configuration.emailIngestion;
      setEmailConfidenceThreshold(nextEmail?.confidenceThreshold ?? emailConfidenceThreshold);
      if (emailIngestion && nextEmail) {
        setEmailIngestion({
          ...emailIngestion,
          accounts: nextEmail.accounts,
          filters: nextEmail.filters,
          confidenceThreshold: nextEmail.confidenceThreshold,
          attachmentLimits: nextEmail.attachmentLimits,
        });
      }
      setNotice("Policies saved");
    } catch (caught) { await handleMutationError(caught, "Policies could not be saved"); }
    finally { setBusy(false); }
  };
  const handleEmailSaved = (state: EmailIngestionResponse) => {
    setEmailIngestion(state);
    setEmailConfidenceThreshold(state.confidenceThreshold);
    void fetchConfiguration().then(setConfiguration).catch(() => undefined);
  };
  const restoreConfiguration = async (revision: RepositoryDesiredState) => {
    if (!configuration) return;
    setBusy(true);
    setError(undefined);
    try {
      const state = await rollbackConfiguration(
        revision.revisionId,
        configuration.revisionId,
      );
      applyConfiguration(state);
      setRevisions(await fetchConfigurationRevisions());
      setNotice("Configuration restored as a new revision");
    } catch (caught) {
      await handleMutationError(caught, "Configuration could not be restored");
      throw caught;
    } finally {
      setBusy(false);
    }
  };
  return <>
    <ScreenHeader title={intakeAdapter ? `${intakeAdapter === "email" ? "Email" : intakeAdapter === "odin" ? "Odin" : "Azure DevOps"} source configuration` : "Settings"} description={intakeAdapter ? "Intake accounts and routing filters" : "Local portal, appearance, and automation safeguards"}>{intakeAdapter && <Link className="button secondary" to="/sources">Back to Sources</Link>}</ScreenHeader>
    {error && <div className="callout warning" role="alert"><p>{error}</p></div>}
    {sourceSummary && <section className="detail-section"><h2>{sourceSummary.label}</h2><StateBadge state={sourceSummary.status} /><p>{sourceSummary.detail}</p><p>Last event: {sourceSummary.lastActivityAt ? formatDate(sourceSummary.lastActivityAt) : "Not reported"}</p><Link to={`/incidents?sourceId=${encodeURIComponent(sourceSummary.id)}`}>View incidents from this source</Link></section>}
    <div className="settings-sections">
      {!intakeAdapter && <nav className="settings-tabs" aria-label="Settings sections" role="tablist">
        {settingsTabs.filter((tab) => tab.id !== "email" && tab.id !== "azure-devops").map((tab) => (
          <button
            key={tab.id}
            id={`settings-tab-${tab.id}`}
            className={activeTab === tab.id ? "active" : ""}
            aria-controls={`settings-panel-${tab.id}`}
            aria-selected={activeTab === tab.id}
            role="tab"
            onClick={() => setParams({ tab: tab.id })}
          >
            {tab.label}
          </button>
        ))}
      </nav>}
      {activeTab === "integrations" && <IntegrationsPanel />}
      {activeTab === "connected-apps" && <ConnectedAppsPanel />}
      <div id="settings-panel-general" className="settings-tab-panel" role="tabpanel" aria-labelledby="settings-tab-general" hidden={activeTab !== "general"}>
        <section className="settings-section"><div className="settings-copy"><span className="settings-icon"><MonitorCog size={18} /></span><div><h2>Appearance</h2><p>Follow this operating system or keep a fixed console theme.</p></div></div><div className="segmented" aria-label="Theme preference">{(["system", "light", "dark"] satisfies ThemePreference[]).map((value) => <button key={value} className={preference === value ? "active" : ""} aria-pressed={preference === value} onClick={() => setPreference(value)}>{value}</button>)}</div><small>Currently rendering the {resolved} theme.</small></section>

        <section className="settings-section"><div className="settings-copy"><span className="settings-icon"><ShieldCheck size={18} /></span><div><h2>Identity and tenant</h2><p>The same OIDC identity and tenant roles protect the hosted portal and native mobile clients.</p></div></div><dl className="metadata inline-metadata"><div><dt>Signed in as</dt><dd>{user?.displayName ?? "Unknown"}</dd></div><div><dt>Organization</dt><dd>{user?.organizationId ?? "Local compatibility tenant"}</dd></div><div><dt>Identity method</dt><dd>{auth.state === "authenticated" ? auth.method : "unknown"}</dd></div><div><dt>Roles</dt><dd>{user?.roles?.join(", ") ?? "tenant-admin"}</dd></div><div><dt>Portal state</dt><dd><StateBadge state="protected" /></dd></div></dl><button className="button secondary danger" disabled={busy} onClick={() => { setBusy(true); void logout().finally(() => setBusy(false)); }}><LogOut size={16} />{busy ? "Signing out…" : "Sign out"}</button></section>
      <section className="settings-section"><div className="settings-copy"><span className="settings-icon"><ShieldCheck size={18} /></span><div><h2>Automation safeguard</h2><p>GitHub mutations should remain dry-run until repository policy and Codex authentication are both verified.</p></div></div><div className="setting-value"><StateBadge state={health?.device?.worker.writeMode ?? "unavailable"} /><span>{health?.device?.worker.writeMode === "live" ? "The developer agent can create issues and pull requests." : "External GitHub writes are currently protected."}</span></div></section>
      </div>
      <div id="settings-panel-email" className="settings-tab-panel" role="tabpanel" aria-labelledby="settings-tab-email" hidden={activeTab !== "email"}>
        {canManageEmail ? <EmailIngestionSettings value={emailIngestion} revisionId={configuration?.revisionId} canManage confidenceThreshold={emailConfidenceThreshold} intakes={emailIntakes} onIntakesChanged={setEmailIntakes} emailError={emailError} onSaved={handleEmailSaved} onError={(message) => setEmailError(message || undefined)} onBusy={setBusy} /> : <section className="settings-section"><div className="settings-copy"><span className="settings-icon"><Mail size={18} /></span><div><h2>Email ingestion</h2><p>Only tenant administrators can view or manage mailbox ingestion.</p></div></div></section>}
      </div>
      <div id="settings-panel-azure-devops" className="settings-tab-panel" role="tabpanel" aria-labelledby="settings-tab-azure-devops" hidden={activeTab !== "azure-devops"}>
        {azureDevOpsError && <div className="callout warning" role="alert"><p>{azureDevOpsError}</p></div>}
        {canManageEmail
          ? <AzureDevOpsSettings value={azureDevOps} onSaved={(next) => { setAzureDevOps(next); setNotice("Azure DevOps settings saved"); }} onError={setAzureDevOpsError} onBusy={setBusy} />
          : <section className="settings-section"><div className="settings-copy"><span className="settings-icon"><CircleDot size={18} /></span><div><h2>Azure DevOps ingestion</h2><p>Only tenant administrators can manage Azure DevOps ingestion.</p></div></div></section>}
      </div>
      <div id="settings-panel-odin" className="settings-tab-panel" role="tabpanel" aria-labelledby="settings-tab-odin" hidden={activeTab !== "odin"}>{activeTab === "odin" && (canManageEmail ? <OdinIngestionSettings /> : <p>Only tenant administrators can manage Odin ingestion.</p>)}</div>
      <div id="settings-panel-policies" className="settings-tab-panel" role="tabpanel" aria-labelledby="settings-tab-policies" hidden={activeTab !== "policies"}>
        <form onSubmit={(event) => { event.preventDefault(); void savePolicies(); }}>
        <section className="settings-section"><div className="settings-copy"><span className="settings-icon"><ShieldCheck size={18} /></span><div><h2>Tenant retention</h2><p>High-volume engine and telemetry detail expires separately from durable outcomes and audit history.</p></div></div><div className="field-grid settings-form"><label>Detailed records (days)<input type="number" min="1" max="365" value={detailedDays} onChange={(event) => setDetailedDays(Number(event.target.value))} /></label><label>High-level records (days)<input type="number" min="30" max="3650" value={highLevelDays} onChange={(event) => setHighLevelDays(Number(event.target.value))} /></label></div></section>
        {canManageEmail && <section className="settings-section"><div className="settings-copy"><span className="settings-icon"><Mail size={18} /></span><div><h2>Email triage confidence</h2><p>Messages below this confidence are held for review instead of creating incidents automatically.</p></div></div><div className="field-grid settings-form"><label>Confidence threshold (%)<input type="number" min="0" max="100" step="1" value={confidenceThresholdPercent(emailConfidenceThreshold)} onChange={(event) => setEmailConfidenceThreshold(confidenceThresholdFromPercent(Number(event.target.value)))} /></label></div></section>}
        <section className="settings-section"><div className="settings-copy"><span className="settings-icon"><Bot size={18} /></span><div><h2>Lightweight triage</h2><p>Control recurrence promotion and the engine capability tiers used before any full investigation spend.</p></div></div><div className="field-grid settings-form"><label>Recurrence window (hours)<input type="number" min={1 / 60} max="720" step="any" value={recurrenceHours} onChange={(event) => setRecurrenceHours(Number(event.target.value))} /></label><label>Nano classifier tier<input value={nanoClassTier} onChange={(event) => setNanoClassTier(event.target.value)} /></label><label>Mini triage tier<input value={miniClassTier} onChange={(event) => setMiniClassTier(event.target.value)} /></label><label className="settings-toggle settings-toggle-card"><input type="checkbox" checked={semanticClustering} onChange={(event) => setSemanticClustering(event.target.checked)} /><span><strong>Semantic duplicate clustering</strong><small>An engine model decides duplicate identity; title overlap never does. Enable only after every developer station is upgraded.</small></span></label></div><p className="prose">Use <code>nano-class</code> and <code>mini-class</code> for automatic low-cost selection, or enter an exact model ID reported by the linked engine.</p></section>
        <button className="button primary" type="submit" disabled={busy || !configuration || (canManageEmail && !emailIngestion) || recurrenceHours <= 0 || !nanoClassTier.trim() || !miniClassTier.trim()}>Save policies</button>
        </form>
      </div>
      <div id="settings-panel-history" className="settings-tab-panel" role="tabpanel" aria-labelledby="settings-tab-history" hidden={activeTab !== "history"}>
        {activeTab === "history" && <>
          <nav className="settings-tabs" aria-label="History sections">{(["activity", "approvals", "configuration"] as const).map((section) => <button key={section} className={(params.get("section") ?? "activity") === section ? "active" : ""} onClick={() => setParams({ tab: "history", section })}>{section === "activity" ? "Activity" : section === "approvals" ? "Approvals" : "Configuration"}</button>)}</nav>
          {(params.get("section") ?? "activity") === "activity" && <ActivityScreen />}
          {params.get("section") === "approvals" && <><Link className="button secondary" to="/incidents?attention=true&attentionReason=approval">Pending approvals in Incidents</Link><ApprovalsScreen history /></>}
        </>}
        {activeTab === "history" && params.get("section") === "configuration" &&
        <ConfigurationHistory
          busy={busy}
          currentRevisionId={configuration?.revisionId}
          revisions={revisions}
          onRestore={restoreConfiguration}
        />}
      </div>
    </div>
    {notice && <Toast>{notice}</Toast>}
  </>;
}
