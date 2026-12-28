import type {
  GitHubRepositorySummary,
  MonitorSourceDefinition,
  ProviderRegistration,
  RepositoryCatalogResponse,
  RepositoryCheckoutState,
  RepositoryDesiredState,
  RepositoryPolicy,
  RuntimeProcessBinding,
  StationPolicy,
} from "@faultline/contracts";
import {
  ArrowLeft,
  ExternalLink,
  Info,
  Link2,
  Plus,
  Server,
  TerminalSquare,
  Trash2,
  X,
} from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { Link } from "react-router-dom";
import {
  removeRepositoryConfiguration,
  saveRepositoryConfiguration,
} from "../../api.js";
import { Tooltip } from "../../components/overlays.js";
import { relativeTime, StateBadge } from "../../components/ui.js";
import { BindingChoice } from "./BindingChoice.js";
import { ProviderPairing } from "./ProviderPairing.js";
import { RepositoryEnrollmentDrawer } from "./RepositoryEnrollmentDrawer.js";
import {
  associationOwner,
  commandValidationError,
  formatCommands,
  logChoices,
  parseCommandLines,
  processChoices,
  splitLines,
  toggle,
  unique,
} from "./repository-associations.js";
import { VerificationPolicy } from "./VerificationPolicy.js";
import { RepositoryActivity } from "./RepositoryActivity.js";
import { RepositoryDevicesTab } from "./RepositoryDevicesTab.js";
import { RepositoryOverview, type RepositoryTab } from "./RepositoryOverview.js";

const defaultSetupDocs = [
  "AGENTS.md",
  "code-thing.md",
  "README.md",
  "CONTRIBUTING.md",
];

export interface RepositoryDrawerProps {
  repository: GitHubRepositorySummary;
  policy?: RepositoryPolicy;
  checkout?: RepositoryCheckoutState;
  policies: RepositoryPolicy[];
  processes: RuntimeProcessBinding[];
  providerRegistrations: ProviderRegistration[];
  stations: StationPolicy[];
  stationStatuses: NonNullable<RepositoryCatalogResponse["stations"]>;
  monitorSources: MonitorSourceDefinition[];
  selectedStationId: string;
  checkingCheckout?: boolean;
  expectedRevisionId: string;
  onClose(): void;
  onChooseClone(): void;
  onSelectStation(stationId: string): void;
  onSaved(state: RepositoryDesiredState): void | Promise<void>;
  onRemoved(state: RepositoryDesiredState): void;
}

export function RepositoryDrawer({
  repository,
  policy,
  checkout,
  policies,
  processes,
  providerRegistrations,
  stations,
  stationStatuses,
  monitorSources,
  selectedStationId,
  checkingCheckout = false,
  expectedRevisionId,
  onClose,
  onChooseClone,
  onSelectStation,
  onSaved,
  onRemoved,
}: RepositoryDrawerProps) {
  const [activeTab, setActiveTab] = useState<RepositoryTab>("overview");
  const [defaultBranch, setDefaultBranch] = useState(repository.defaultBranch);
  const [selectedProcesses, setSelectedProcesses] = useState<string[]>([]);
  const [selectedLogs, setSelectedLogs] = useState<string[]>([]);
  const [services, setServices] = useState<string[]>([]);
  const [serviceInput, setServiceInput] = useState("");
  const [processInput, setProcessInput] = useState("");
  const [logInput, setLogInput] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string>();
  const [confirmRemove, setConfirmRemove] = useState(false);
  const [trackerAdapter, setTrackerAdapter] = useState<"github" | "jira" | "azure-devops">(
    "github",
  );
  const [scmRegistrationId, setScmRegistrationId] = useState("");
  const [trackerRegistrationId, setTrackerRegistrationId] = useState("");
  const [trackerProjectKey, setTrackerProjectKey] = useState("");
  const [trackerCloseStatus, setTrackerCloseStatus] = useState("");
  const [publicationMode, setPublicationMode] = useState<"dry-run" | "live">(
    "dry-run",
  );
  const [changeApprovalRequired, setChangeApprovalRequired] = useState(false);
  const [issueTags, setIssueTags] = useState("");
  const [eligibleStationIds, setEligibleStationIds] = useState<string[]>([]);
  const [focusedPaths, setFocusedPaths] = useState("");
  const [focusedCommands, setFocusedCommands] = useState("");
  const [fullCommands, setFullCommands] = useState("");
  const [setupDocs, setSetupDocs] = useState(defaultSetupDocs.join("\n"));

  const enabledGitHubRegistrations = providerRegistrations.filter(
    (provider) => provider.enabled && provider.adapterId === "github",
  );
  const enabledTrackerRegistrations = providerRegistrations.filter(
    (provider) =>
      provider.enabled
      && provider.adapterId === trackerAdapter,
  );
  const providersReady = Boolean(
    enabledGitHubRegistrations.some(
      (provider) => provider.id === scmRegistrationId,
    )
    && enabledTrackerRegistrations.some(
      (provider) => provider.id === trackerRegistrationId,
    )
    && (trackerAdapter === "github" || trackerProjectKey.trim()),
  );
  const assignedToSelectedStation = Boolean(
    policy
    && (
      policy.eligibleStationIds.length === 0
      || policy.eligibleStationIds.includes(selectedStationId)
    ),
  );
  const processOptions = useMemo(
    () => processChoices(processes, selectedProcesses),
    [processes, selectedProcesses],
  );
  const logOptions = useMemo(
    () => logChoices(processes, selectedLogs),
    [processes, selectedLogs],
  );
  const verificationCommandError = [
    focusedCommands,
    fullCommands,
  ].map(commandValidationError).find(Boolean);

  // Catalog reloads replace these objects on every configuration event;
  // reset the form only when the saved values actually change, so an
  // unrelated update never discards unsaved edits.
  const formSource = JSON.stringify([
    policy ?? null,
    providerRegistrations,
    policy ? "" : selectedStationId,
  ]);
  useEffect(() => {
    setDefaultBranch(policy?.defaultBranch ?? repository.defaultBranch);
    setSelectedProcesses(policy?.associations.processes ?? []);
    setSelectedLogs(policy?.associations.logPaths ?? []);
    setServices(policy?.associations.services ?? []);
    setServiceInput("");
    setProcessInput("");
    setLogInput("");
    setError(undefined);
    setConfirmRemove(false);
    const nextTracker = policy?.tracker.adapterId === "jira"
      ? "jira"
      : policy?.tracker.adapterId === "azure-devops"
        ? "azure-devops"
        : "github";
    const defaultGitHub = providerRegistrations.find(
      (provider) => provider.enabled && provider.adapterId === "github",
    );
    const defaultTracker = providerRegistrations.find(
      (provider) =>
        provider.enabled
        && provider.adapterId === nextTracker,
    );
    setTrackerAdapter(nextTracker);
    setScmRegistrationId(
      policy?.scm.registrationId ?? defaultGitHub?.id ?? "",
    );
    setTrackerRegistrationId(
      policy?.tracker.registrationId ?? defaultTracker?.id ?? "",
    );
    setTrackerProjectKey(
      policy?.tracker.projectKey
      ?? (
        nextTracker !== "github"
          ? defaultTracker?.organizationOrProject ?? ""
          : ""
      ),
    );
    setPublicationMode(policy?.publication.mode ?? "dry-run");
    setTrackerCloseStatus(policy?.tracker.closeStatus ?? "");
    setChangeApprovalRequired(
      policy?.publication.changeRequestApprovalRequired ?? false,
    );
    setIssueTags((policy?.publication.issueTags.length
      ? policy.publication.issueTags
      : ["faultline", repository.slug.split("/").at(-1)!]).join("\n"));
    setEligibleStationIds(
      policy?.eligibleStationIds
      ?? (selectedStationId ? [selectedStationId] : []),
    );
    setFocusedPaths(policy?.verification.focused[0]?.paths.join("\n") ?? "");
    setFocusedCommands(
      formatCommands(policy?.verification.focused[0]?.commands ?? []),
    );
    setFullCommands(
      formatCommands(
        policy?.verification.fullSuite ?? policy?.testCommands ?? [],
      ),
    );
    setSetupDocs((policy?.setupDocs ?? defaultSetupDocs).join("\n"));
  }, [formSource, repository.defaultBranch, repository.slug]);

  const save = async () => {
    setSaving(true);
    setError(undefined);
    try {
      if (!providersReady) {
        throw new Error(
          "Select enabled SCM and tracker provider registrations before saving.",
        );
      }
      const focused = parseCommandLines(focusedCommands);
      const fullSuite = parseCommandLines(fullCommands);
      const state = await saveRepositoryConfiguration({
        slug: repository.slug,
        defaultBranch: defaultBranch.trim() || repository.defaultBranch,
        ...(policy?.localPath ? { localPath: policy.localPath } : {}),
        testCommands: fullSuite,
        checkoutSelections: policy?.checkoutSelections ?? [],
        eligibleStationIds,
        scm: {
          adapterId: "github",
          registrationId: scmRegistrationId,
        },
        tracker: {
          adapterId: trackerAdapter,
          registrationId: trackerRegistrationId,
          ...(trackerProjectKey.trim()
            ? { projectKey: trackerProjectKey.trim() }
            : {}),
          ...(trackerAdapter === "jira" && trackerCloseStatus.trim()
            ? { closeStatus: trackerCloseStatus.trim() }
            : {}),
        },
        verification: {
          focused: focused.length && splitLines(focusedPaths).length
            ? [{
                paths: splitLines(focusedPaths),
                commands: focused,
              }]
            : [],
          fullSuite,
          uiPaths: policy?.verification.uiPaths ?? [],
          uiCommands: policy?.verification.uiCommands ?? [],
        },
        publication: {
          mode: publicationMode,
          issueApprovalRequired: false,
          changeRequestApprovalRequired: changeApprovalRequired,
          issueTags: splitLines(issueTags),
        },
        setupDocs: splitLines(setupDocs),
        associations: {
          processes: unique(selectedProcesses),
          logPaths: unique(selectedLogs),
          services: unique(services),
        },
      }, expectedRevisionId);
      await onSaved(state);
    } catch (caught) {
      setError(
        caught instanceof Error
          ? caught.message
          : "Repository configuration could not be saved",
      );
    } finally {
      setSaving(false);
    }
  };

  const remove = async () => {
    setSaving(true);
    setError(undefined);
    try {
      onRemoved(
        await removeRepositoryConfiguration(
          repository.slug,
          expectedRevisionId,
        ),
      );
    } catch (caught) {
      setError(
        caught instanceof Error
          ? caught.message
          : "Repository configuration could not be removed",
      );
      setSaving(false);
    }
  };

  const addBinding = (
    input: string,
    values: string[],
    setter: (values: string[]) => void,
    reset: () => void,
  ) => {
    const value = input.trim();
    if (!value || values.includes(value)) return;
    setter([...values, value]);
    reset();
  };

  const selectedStation = stationStatuses.find(
    (station) => station.id === selectedStationId,
  );

  if (!policy) {
    return (
      <RepositoryEnrollmentDrawer
        repository={repository}
        stationStatuses={stationStatuses}
        selectedStation={selectedStation}
        selectedStationId={selectedStationId}
        defaultBranch={defaultBranch}
        trackerAdapter={trackerAdapter}
        trackerProjectKey={trackerProjectKey}
        providersReady={providersReady}
        saving={saving}
        error={error}
        verificationCommandError={verificationCommandError}
        onClose={onClose}
        onSelectStation={(id) => {
          setEligibleStationIds(id ? [id] : []);
          onSelectStation(id);
        }}
        onDefaultBranchChange={setDefaultBranch}
        onTrackerAdapterChange={(adapter) => {
          const next = providerRegistrations.find(
            (provider) => provider.enabled && provider.adapterId === adapter,
          );
          setTrackerAdapter(adapter);
          setTrackerRegistrationId(next?.id ?? "");
          setTrackerProjectKey(
            adapter !== "github" ? next?.organizationOrProject ?? "" : "",
          );
        }}
        onTrackerProjectKeyChange={setTrackerProjectKey}
        onSave={() => void save()}
      />
    );
  }

  return (
    <main className="repository-detail-page">
      <header className="repository-detail-header">
        <div>
          <button className="text-button repository-back" onClick={onClose}>
            <ArrowLeft size={16} /> Repositories
          </button>
          <h1>{repository.slug}</h1>
          <p>{repository.description || "GitHub repository"}</p>
        </div>
        <div className="repository-detail-actions">
          <button
            className="button primary"
            disabled={saving || !providersReady || Boolean(verificationCommandError)}
            onClick={() => void save()}
          >
            <Link2 size={16} />
            Save repository
          </button>
          <a
            className="button secondary"
            href={repository.url}
            target="_blank"
            rel="noreferrer"
          >
            <ExternalLink size={16} />
            <span>GitHub</span>
          </a>
        </div>
      </header>
      <div className="drawer-status">
        <StateBadge state={assignedToSelectedStation ? "assigned" : "not assigned"} />
        <span>
          {repository.isPrivate ? "Private repository" : "Public repository"}
          {" · "}
          {repository.viewerPermission.toLowerCase()} access
          {" · "}
          last push {relativeTime(repository.pushedAt)}
        </span>
      </div>
      {error && <p className="form-error" role="alert">{error}</p>}

      <nav className="repository-tabs" aria-label="Repository configuration">
        {([
          ["overview", "Overview"],
          ["devices", "Devices"],
          ["verification", "Verification"],
          ["publication", "Publication"],
          ["runs", "Runs"],
          ["providers", "Providers"],
          ["bindings", "Bindings"],
        ] as const).map(([id, label]) => (
          <button
            key={id}
            type="button"
            className={[
              activeTab === id ? "active" : "",
              id === "providers" || id === "bindings" ? "secondary-tab" : "",
              id === "providers" ? "tab-group-start" : "",
            ].filter(Boolean).join(" ") || undefined}
            aria-current={activeTab === id ? "page" : undefined}
            onClick={() => setActiveTab(id)}
          >
            {label}
          </button>
        ))}
      </nav>

      <div className="repository-tab-panel">

      {activeTab === "overview" && (
        <RepositoryOverview
          key={policy.slug}
          policy={policy}
          stations={stationStatuses}
          providers={providerRegistrations}
          monitorSources={monitorSources}
          onTab={setActiveTab}
        />
      )}

      {activeTab === "devices" && (
        <RepositoryDevicesTab
          repositorySlug={repository.slug}
          enrolled={Boolean(policy)}
          stations={stations}
          stationStatuses={stationStatuses}
          selectedStationId={selectedStationId}
          checkout={checkout}
          checkingCheckout={checkingCheckout}
          assignedToSelectedStation={assignedToSelectedStation}
          eligibleStationIds={eligibleStationIds}
          scmRegistrationId={scmRegistrationId}
          trackerAdapter={trackerAdapter}
          trackerRegistrationId={trackerRegistrationId}
          heading={<RepositorySectionHeading
            title="Eligible developer devices"
            help="With none selected, any Developer device in this tenant with a matching checkout and capabilities may claim work."
          />}
          onSelectStation={onSelectStation}
          onChooseClone={onChooseClone}
          onEligibleStationIds={setEligibleStationIds}
        />
      )}

      {activeTab === "verification" && (
      <VerificationPolicy
        focusedPaths={focusedPaths}
        focusedCommands={focusedCommands}
        fullCommands={fullCommands}
        setupDocs={setupDocs}
        onFocusedPaths={setFocusedPaths}
        onFocusedCommands={setFocusedCommands}
        onFullCommands={setFullCommands}
        onSetupDocs={setSetupDocs}
      />
      )}

      {activeTab === "publication" && <>
      <section className="detail-section repository-form-section">
        <h3>Publication policy</h3>
        <div className="field-grid">
          <label>
            Default branch
            <input
              value={defaultBranch}
              onChange={(event) => setDefaultBranch(event.target.value)}
            />
          </label>
          <label>
            Mode
            <select
              value={publicationMode}
              onChange={(event) => setPublicationMode(
                event.target.value as "dry-run" | "live",
              )}
            >
              <option value="dry-run">Dry run — no provider writes</option>
              <option value="live">Live — issues and pull requests</option>
            </select>
          </label>
          <label>
            Pull request creation
            <select
              value={changeApprovalRequired ? "approval" : "automatic"}
              onChange={(event) => setChangeApprovalRequired(event.target.value === "approval")}
            >
              <option value="approval">Ask for approval</option>
              <option value="automatic">Automatically after verification</option>
            </select>
          </label>
          <label>
            Issue tags
            <textarea rows={3} value={issueTags} onChange={(event) => setIssueTags(event.target.value)} />
          </label>
        </div>
        {publicationMode === "live" && (
          <div className="callout warning">
            <p>
              {changeApprovalRequired
                ? "Verified changes wait for your approval before a pull request opens."
                : "Verified changes open a pull request for review automatically."}
              {" "}Merged pull requests close their Faultline incidents.
              Pull requests closed without merging leave the incident open.
            </p>
          </div>
        )}
      </section>

      </>}

      {activeTab === "runs" && <RepositoryActivity repositorySlug={repository.slug} />}

      {activeTab === "providers" && (<>
      <Link className="button secondary" to="/settings?tab=integrations">Manage provider registrations</Link>
      <ProviderPairing
        registrations={providerRegistrations}
        trackerAdapter={trackerAdapter}
        scmRegistrationId={scmRegistrationId}
        trackerRegistrationId={trackerRegistrationId}
        trackerProjectKey={trackerProjectKey}
        enabledGitHubRegistrations={enabledGitHubRegistrations}
        enabledTrackerRegistrations={enabledTrackerRegistrations}
        onTrackerAdapter={setTrackerAdapter}
        onScmRegistrationId={setScmRegistrationId}
        onTrackerRegistrationId={setTrackerRegistrationId}
        onTrackerProjectKey={setTrackerProjectKey}
        trackerCloseStatus={trackerCloseStatus}
        onTrackerCloseStatus={setTrackerCloseStatus}
      />
      </>
      )}

      {activeTab === "bindings" && <>
      <section className="detail-section repository-form-section">
        <RepositorySectionHeading
          title="PM2 processes"
          help="Use a process mapping when all errors from that process belong to this repository."
        />
        {processOptions.length === 0
          ? <p className="form-empty">No process mappings are configured.</p>
          : (
            <div className="binding-list">
              {processOptions.map((name) => {
                const observed = processes.some(
                  (process) => process.name === name,
                );
                const process = processes.find(
                  (candidate) => candidate.name === name,
                );
                return (
                  <BindingChoice
                    key={name}
                    checked={selectedProcesses.includes(name)}
                    label={name}
                    detail={
                      observed
                        ? `${process?.status ?? "unknown"} · ${process?.logs.length ?? 0} logs`
                        : "Configured centrally; not in the selected station snapshot"
                    }
                    owner={associationOwner(
                      policies,
                      "processes",
                      name,
                      repository.slug,
                    )}
                    icon={<Server size={16} />}
                    onChange={() => setSelectedProcesses(
                      toggle(selectedProcesses, name),
                    )}
                  />
                );
              })}
            </div>
          )}
        <div className="tag-input">
          <label>
            <span className="sr-only">PM2 process name</span>
            <input
              value={processInput}
              onChange={(event) => setProcessInput(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter") {
                  event.preventDefault();
                  addBinding(
                    processInput,
                    selectedProcesses,
                    setSelectedProcesses,
                    () => setProcessInput(""),
                  );
                }
              }}
              placeholder="api-worker"
            />
          </label>
          <Tooltip content="Add process"><button
            className="icon-button"
            aria-label="Add PM2 process"
            onClick={() => addBinding(
              processInput,
              selectedProcesses,
              setSelectedProcesses,
              () => setProcessInput(""),
            )}
          >
            <Plus size={16} />
          </button></Tooltip>
        </div>
      </section>

      <section className="detail-section repository-form-section">
        <RepositorySectionHeading
          title="Individual logs"
          help="Use a log path when one process writes logs for multiple repositories. Log paths take priority over process mappings."
        />
        {logOptions.length > 0 && (
          <div className="binding-list">
            {logOptions.map((log) => (
              <BindingChoice
                key={log.path}
                checked={selectedLogs.includes(log.path)}
                label={log.label}
                detail={
                  log.observed
                    ? log.path
                    : `${log.path} · not in selected station snapshot`
                }
                owner={associationOwner(
                  policies,
                  "logPaths",
                  log.path,
                  repository.slug,
                )}
                icon={<TerminalSquare size={16} />}
                onChange={() => setSelectedLogs(
                  toggle(selectedLogs, log.path),
                )}
              />
            ))}
          </div>
        )}
        <div className="tag-input">
          <label>
            <span className="sr-only">Log path matcher</span>
            <input
              value={logInput}
              onChange={(event) => setLogInput(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter") {
                  event.preventDefault();
                  addBinding(
                    logInput,
                    selectedLogs,
                    setSelectedLogs,
                    () => setLogInput(""),
                  );
                }
              }}
              placeholder="/var/log/checkout-api.log"
            />
          </label>
          <Tooltip content="Add log matcher"><button
            className="icon-button"
            aria-label="Add log path matcher"
            onClick={() => addBinding(
              logInput,
              selectedLogs,
              setSelectedLogs,
              () => setLogInput(""),
            )}
          >
            <Plus size={16} />
          </button></Tooltip>
        </div>
      </section>

      <section className="detail-section repository-form-section">
        <RepositorySectionHeading
          title="Service aliases"
          help="Add service names from structured logs when they differ from the process name."
        />
        <div className="tag-input">
          <label>
            <span className="sr-only">Service alias</span>
            <input
              value={serviceInput}
              onChange={(event) => setServiceInput(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter") {
                  event.preventDefault();
                  addBinding(
                    serviceInput,
                    services,
                    setServices,
                    () => setServiceInput(""),
                  );
                }
              }}
              placeholder="checkout-api"
            />
          </label>
          <Tooltip content="Add service"><button
            className="icon-button"
            aria-label="Add service alias"
            onClick={() => addBinding(
              serviceInput,
              services,
              setServices,
              () => setServiceInput(""),
            )}
          >
            <Plus size={16} />
          </button></Tooltip>
        </div>
        {services.length > 0 && (
          <div className="tag-list">
            {services.map((service) => {
              const owner = associationOwner(
                policies,
                "services",
                service,
                repository.slug,
              );
              return (
                <span
                  key={service}
                  className={owner ? "transfer-binding" : undefined}
                  title={
                    owner
                      ? `Currently mapped to ${owner}; saving will transfer it.`
                      : undefined
                  }
                >
                  {service}
                  {owner && <em>from {owner}</em>}
                  <button
                    aria-label={`Remove ${service}`}
                    onClick={() => setServices(
                      services.filter((value) => value !== service),
                    )}
                  >
                    <X size={13} />
                  </button>
                </span>
              );
            })}
          </div>
        )}
      </section>

            {policy && (
        <section className="detail-section danger-zone">
          <h3>Tenant repository policy</h3>
          {confirmRemove
            ? (
              <div className="remove-confirm">
                <p>
                  Remove this repository and release all of its process, log,
                  and service mappings?
                </p>
                <div>
                  <button
                    className="button danger"
                    disabled={saving}
                    onClick={() => void remove()}
                  >
                    <Trash2 size={15} />
                    Remove repository
                  </button>
                  <button
                    className="button secondary"
                    onClick={() => setConfirmRemove(false)}
                  >
                    Cancel
                  </button>
                </div>
              </div>
            )
            : (
              <button
                className="button danger"
                onClick={() => setConfirmRemove(true)}
              >
                <Trash2 size={15} />
                Remove from tenant
              </button>
            )}
        </section>
      )}
      </>}

      </div>
    </main>
  );
}

function RepositorySectionHeading({
  title,
  help,
}: {
  title: string;
  help: string;
}) {
  return (
    <div className="section-heading">
      <h3>{title}</h3>
      <Tooltip content={help}>
        <button
          className="field-help"
          type="button"
          aria-label={`About ${title.toLowerCase()}`}
        >
          <Info size={16} />
        </button>
      </Tooltip>
    </div>
  );
}
