import type {
  AgentInventory,
  AgentObservedState,
  EngineRoutingPolicy,
  RepositoryDesiredState,
  StationPolicy,
} from "@faultline/contracts";
import { Save } from "lucide-react";
import { useState } from "react";
import { useLocation } from "react-router-dom";
import { saveStationPolicy } from "../../api.js";
import { StateBadge } from "../../components/ui.js";
import {
  developerEngineAdapterId,
  withDeveloperRoutingDefaults,
} from "./developer-routing-defaults.js";
import {
  EngineEscalationEditor,
  EngineRoutingPolicyEditor,
  EngineRoutingStatus,
} from "./EngineRoutingPolicyEditor.js";
import { CapabilityGroups } from "./CapabilityGroups.js";

const emptyRoutingPolicy: EngineRoutingPolicy = {
  routes: {},
  escalation: {
    broadChangeFileThreshold: 5,
    broadChangeLineThreshold: 200,
    verificationFailureThreshold: 1,
    visualValidationForUiChanges: true,
  },
};

type StationPolicyEditorProps = {
  agent: AgentInventory;
  expectedRevisionId: string;
  observed?: AgentObservedState;
  policy?: StationPolicy;
  onSaved(state: RepositoryDesiredState): void;
};

type PolicySection = "general" | "capacity" | "engine" | "updates";

/**
 * The Developer policy carries far more configuration than one scroll can
 * hold, so each card it used to stack becomes its own subtab under the
 * Developer section.
 */
type DeveloperSubsection =
  | "checkout"
  | "engine"
  | "routing"
  | "escalation"
  | "effective";

const developerSubsections: ReadonlyArray<
  { id: DeveloperSubsection; label: string }
> = [
  { id: "checkout", label: "Checkout" },
  { id: "engine", label: "Engine" },
  { id: "routing", label: "Model routing" },
  { id: "escalation", label: "Escalation" },
  { id: "effective", label: "Effective routes" },
];

/**
 * Both tab levels are deep-linkable the same way the Settings screen is:
 * `?tab=engine&section=routing` opens straight to a card.
 */
export function initialPolicySection(search: string): PolicySection {
  const value = new URLSearchParams(search).get("tab");
  return (["general", "capacity", "engine", "updates"] as PolicySection[])
    .includes(value as PolicySection)
    ? value as PolicySection
    : "general";
}

export function initialDeveloperSubsection(search: string): DeveloperSubsection {
  const value = new URLSearchParams(search).get("section");
  return developerSubsections.some((subsection) => subsection.id === value)
    ? value as DeveloperSubsection
    : "checkout";
}

export function StationPolicyEditor({
  agent,
  expectedRevisionId,
  observed,
  policy,
  onSaved,
}: StationPolicyEditorProps) {
  const { search } = useLocation();
  const [activeSection, setActiveSection] = useState<PolicySection>(
    () => initialPolicySection(search),
  );
  const [developerSubsection, setDeveloperSubsection] = useState<
    DeveloperSubsection
  >(() => initialDeveloperSubsection(search));
  const [displayName, setDisplayName] = useState(
    policy?.displayName ?? agent.displayName,
  );
  const [environment, setEnvironment] = useState(
    policy?.environment ?? "production",
  );
  const [labels, setLabels] = useState(
    Object.entries(policy?.labels ?? {})
      .map(([key, value]) => `${key}=${value}`)
      .join("\n"),
  );
  const [logicalGroups, setLogicalGroups] = useState(
    (policy?.logicalGroups ?? []).join("\n"),
  );
  const [enabledCapabilities, setEnabledCapabilities] = useState(
    policy?.enabledCapabilities ?? [],
  );
  const [sourceFolders, setSourceFolders] = useState(
    (policy?.sourceFolders ?? []).join("\n"),
  );
  const [worktreeRoot, setWorktreeRoot] = useState(
    policy?.worktreeRoot ?? "",
  );
  const [maximum, setMaximum] = useState(
    policy?.maxConcurrentInvestigations ?? 1,
  );
  const [rolloutRing, setRolloutRing] = useState<"canary" | "stable">(
    policy?.rolloutRing ?? "stable",
  );
  const [requestedVersion, setRequestedVersion] = useState(
    policy?.requestedVersion ?? "",
  );
  const [minimumVersion, setMinimumVersion] = useState(
    policy?.minimumVersion ?? "",
  );
  const [allowDowngrade, setAllowDowngrade] = useState(
    policy?.allowDowngrade ?? false,
  );
  const [updatePolicy, setUpdatePolicy] = useState<"drain" | "emergency">(
    policy?.updatePolicy ?? "drain",
  );
  const [maxCpuPercent, setMaxCpuPercent] = useState(
    policy?.resourceLimits.maxCpuPercent ?? 100,
  );
  const [maxMemoryMb, setMaxMemoryMb] = useState(
    policy?.resourceLimits.maxMemoryMb ?? 8192,
  );
  const [minimumFreeDiskMb, setMinimumFreeDiskMb] = useState(
    policy?.resourceLimits.minimumFreeDiskMb ?? 2048,
  );
  const [maxExecutionMinutes, setMaxExecutionMinutes] = useState(
    policy?.resourceLimits.maxExecutionMinutes ?? 360,
  );
  const [sandboxMode, setSandboxMode] = useState<
    StationPolicy["engineSettings"]["sandboxMode"]
  >(policy?.engineSettings.sandboxMode ?? "workspace-write");
  const [approvalPolicy, setApprovalPolicy] = useState<
    StationPolicy["engineSettings"]["approvalPolicy"]
  >(policy?.engineSettings.approvalPolicy ?? "never");
  const [networkAccessEnabled, setNetworkAccessEnabled] = useState(
    policy?.engineSettings.networkAccessEnabled ?? false,
  );
  const [engineAdapterId, setEngineAdapterId] = useState(
    developerEngineAdapterId(policy?.engineSettings.adapterId),
  );
  const [engineAccountId, setEngineAccountId] = useState(
    policy?.engineSettings.accountId ?? "",
  );
  const [engineModel, setEngineModel] = useState(
    policy?.engineSettings.model ?? "",
  );
  const [engineRouting, setEngineRouting] = useState<EngineRoutingPolicy>(
    agent.type === "developer"
      ? withDeveloperRoutingDefaults(policy?.engineRouting)
      : policy?.engineRouting ?? emptyRoutingPolicy,
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const engineReports = observed?.engineAccountReports
    ?? (observed?.engineAccounts ? [observed.engineAccounts] : []);
  const engineAdapterIds = [...new Set([
    engineAdapterId,
    ...engineReports.map((report) => report.adapterId),
    ...agent.capabilities
      .filter((capability) => capability.id.startsWith("engine."))
      .map((capability) => capability.id.slice("engine.".length)),
  ])].filter(Boolean);
  const engineAccounts = engineReports
    .find((report) => report.adapterId === engineAdapterId)?.accounts ?? [];

  const submit = async () => {
    setBusy(true);
    setError(undefined);
    try {
      const state = await saveStationPolicy({
        stationId: agent.id,
        displayName: displayName.trim(),
        environment: environment.trim(),
        labels: parseLabels(labels),
        logicalGroups: splitLines(logicalGroups, true),
        enabledCapabilities,
        sourceFolders: splitLines(sourceFolders),
        ...(worktreeRoot.trim()
          ? { worktreeRoot: worktreeRoot.trim() }
          : {}),
        maxConcurrentInvestigations: maximum,
        resourceLimits: {
          maxCpuPercent,
          maxMemoryMb,
          minimumFreeDiskMb,
          maxExecutionMinutes,
        },
        engineSettings: {
          adapterId: engineAdapterId,
          ...(engineAccountId.trim()
            ? { accountId: engineAccountId.trim() }
            : {}),
          sandboxMode,
          approvalPolicy,
          networkAccessEnabled,
          ...(engineModel.trim() ? { model: engineModel.trim() } : {}),
        },
        engineRouting,
        ...(requestedVersion.trim()
          ? { requestedVersion: requestedVersion.trim() }
          : {}),
        allowDowngrade,
        ...(minimumVersion.trim()
          ? { minimumVersion: minimumVersion.trim() }
          : {}),
        updatePolicy,
        rolloutRing,
      }, expectedRevisionId);
      onSaved(state);
    } catch (caught) {
      setError(
        caught instanceof Error
          ? caught.message
          : "Agent policy could not be saved",
      );
    } finally {
      setBusy(false);
    }
  };

  return (
    <main className="station-policy-page">
      <div className="station-policy-command-bar">
        <div className="drawer-status">
          <StateBadge
            state={observed?.rejectionReason ? "rejected" : "desired-state"}
          />
          <span>Revision {expectedRevisionId}</span>
        </div>
        <button
          className="button primary"
          disabled={busy || !displayName.trim() || !environment.trim()}
          onClick={() => void submit()}
        >
          <Save size={16} aria-hidden="true" />
          Publish policy
        </button>
      </div>
      {error && <p className="form-error" role="alert">{error}</p>}
      <nav className="repository-tabs station-policy-tabs" aria-label="Agent configuration">
        {([
          ["general", "General"],
          ["capacity", "Capacity"],
          ...(agent.type === "developer" ? [["engine", "Developer"]] : []),
          ["updates", "Updates"],
        ] as Array<[PolicySection, string]>).map(([id, label]) => (
          <button
            key={id}
            type="button"
            className={activeSection === id ? "active" : ""}
            aria-current={activeSection === id ? "page" : undefined}
            onClick={() => setActiveSection(id)}
          >
            {label}
          </button>
        ))}
      </nav>
      <div className="station-policy-tab-panel">
      {activeSection === "general" && <>
      <section className="detail-section">
        <h3>Application status</h3>
        <dl className="metadata">
          <div>
            <dt>Publishing from</dt>
            <dd><code>{expectedRevisionId}</code></dd>
          </div>
          <div>
            <dt>Agent applied</dt>
            <dd>{observed?.appliedRevisionId ?? "Not reported"}</dd>
          </div>
          <div>
            <dt>Observed state</dt>
            <dd>
              <StateBadge
                state={
                  !observed
                    ? "not-reported"
                    : observed.rejectionReason
                      ? "rejected"
                      : "reported"
                }
              />
            </dd>
          </div>
        </dl>
        {observed?.rejectionReason && (
          <div className="callout warning">
            <p>
              <strong>The agent rejected its last desired state.</strong>{" "}
              {observed.rejectionReason}
            </p>
          </div>
        )}
      </section>

      <section className="detail-section">
        <h3>Identity and routing</h3>
        <div className="field-grid">
          <label>
            Display name
            <input
              value={displayName}
              onChange={(event) => setDisplayName(event.target.value)}
            />
          </label>
          <label>
            Environment
            <input
              value={environment}
              onChange={(event) => setEnvironment(event.target.value)}
            />
          </label>
        </div>
        <label className="dialog-field">
          Labels (one key=value per line)
          <textarea
            rows={3}
            value={labels}
            onChange={(event) => setLabels(event.target.value)}
          />
        </label>
        <label className="dialog-field">
          Logical groups (one per line)
          <textarea
            rows={3}
            value={logicalGroups}
            onChange={(event) => setLogicalGroups(event.target.value)}
          />
        </label>
        <CapabilityGroups
          capabilities={agent.capabilities}
          enabled={enabledCapabilities}
          onChange={setEnabledCapabilities}
        />
      </section>
      </>}

      {activeSection === "capacity" && (
      <section className="detail-section">
        <h3>Runtime limits</h3>
        <div className="field-grid">
          <label>
            Concurrent investigations
            <input
              type="number"
              min="1"
              max="32"
              value={maximum}
              onChange={(event) => setMaximum(Number(event.target.value))}
              disabled={agent.type !== "developer"}
            />
          </label>
          <label>
            CPU start ceiling (%)
            <input
              type="number"
              min="1"
              max="100"
              value={maxCpuPercent}
              onChange={(event) => setMaxCpuPercent(Number(event.target.value))}
            />
          </label>
          <label>
            Memory start ceiling (MiB)
            <input
              type="number"
              min="256"
              value={maxMemoryMb}
              onChange={(event) => setMaxMemoryMb(Number(event.target.value))}
            />
          </label>
          <label>
            Minimum free disk (MiB)
            <input
              type="number"
              min="128"
              value={minimumFreeDiskMb}
              onChange={(event) =>
                setMinimumFreeDiskMb(Number(event.target.value))}
            />
          </label>
          <label>
            Maximum run time (minutes)
            <input
              type="number"
              min="1"
              value={maxExecutionMinutes}
              onChange={(event) =>
                setMaxExecutionMinutes(Number(event.target.value))}
            />
          </label>
        </div>
      </section>
      )}

      {activeSection === "engine" && agent.type === "developer" && (
        <>
          <nav
            className="station-policy-subtabs"
            aria-label="Developer configuration sections"
            role="tablist"
          >
            {developerSubsections.map((subsection) => (
              <button
                key={subsection.id}
                type="button"
                role="tab"
                id={`developer-subtab-${subsection.id}`}
                aria-controls={`developer-subpanel-${subsection.id}`}
                aria-selected={developerSubsection === subsection.id}
                className={developerSubsection === subsection.id ? "active" : ""}
                onClick={() => setDeveloperSubsection(subsection.id)}
              >
                {subsection.label}
              </button>
            ))}
          </nav>
          <div
            id="developer-subpanel-checkout"
            role="tabpanel"
            aria-labelledby="developer-subtab-checkout"
            hidden={developerSubsection !== "checkout"}
          >
          <section className="detail-section">
            <h3>Checkout</h3>
            <label className="dialog-field">
              Main source folders (one absolute path per line)
              <textarea
                rows={4}
                value={sourceFolders}
                onChange={(event) => setSourceFolders(event.target.value)}
                placeholder={"D:\\src\nE:\\work"}
              />
            </label>
            <label className="dialog-field">
              Worktree root (optional)
              <input
                value={worktreeRoot}
                onChange={(event) => setWorktreeRoot(event.target.value)}
                placeholder="D:\\faultline-worktrees"
              />
            </label>
          </section>
          </div>
          <div
            id="developer-subpanel-engine"
            role="tabpanel"
            aria-labelledby="developer-subtab-engine"
            hidden={developerSubsection !== "engine"}
          >
          <section className="detail-section">
            <h3>Engine</h3>
            <div className="field-grid">
              <label>
                Engine adapter
                <select
                  value={engineAdapterId}
                  onChange={(event) => {
                    setEngineAdapterId(event.target.value);
                    setEngineAccountId("");
                  }}
                >
                  {engineAdapterIds.map((adapterId) => (
                    <option key={adapterId}>{adapterId}</option>
                  ))}
                </select>
              </label>
              <label>
                Selected account
                <select
                  value={engineAccountId}
                  onChange={(event) => setEngineAccountId(event.target.value)}
                >
                  <option value="">Adapter default account</option>
                  {engineAccountId
                    && !engineAccounts.some(
                      (account) => account.id === engineAccountId,
                    ) && (
                      <option value={engineAccountId}>
                        {engineAccountId} · not currently reported
                      </option>
                    )}
                  {engineAccounts.map((account) => (
                    <option key={account.id} value={account.id}>
                      {account.label}{account.active ? " · active" : ""}
                    </option>
                  ))}
                </select>
              </label>
              <label>
                Engine sandbox
                <select
                  value={sandboxMode}
                  onChange={(event) =>
                    setSandboxMode(event.target.value as typeof sandboxMode)}
                >
                  <option value="workspace-write">Workspace write</option>
                  <option value="read-only">Read only</option>
                </select>
              </label>
              <label>
                Approval policy
                <select
                  value={approvalPolicy}
                  onChange={(event) =>
                    setApprovalPolicy(
                      event.target.value as typeof approvalPolicy,
                    )}
                >
                  <option value="never">Never</option>
                  <option value="on-request">On request</option>
                  <option value="on-failure">On failure</option>
                  <option value="untrusted">Untrusted</option>
                </select>
              </label>
              <label>
                Force one model for every task (optional)
                <input
                  value={engineModel}
                  onChange={(event) => setEngineModel(event.target.value)}
                  placeholder="Prefer per-task routing below"
                />
              </label>
            </div>
            {engineModel.trim() && (
              <div className="callout warning">
                <p>
                  This global override bypasses least-cost per-task model
                  selection. Clear it to use the routing policy below.
                </p>
              </div>
            )}
            <label className="binding-choice">
              <input
                type="checkbox"
                checked={networkAccessEnabled}
                onChange={() =>
                  setNetworkAccessEnabled(!networkAccessEnabled)}
              />
              <span>
                <strong>Engine network access</strong>
                <small>
                  Off by default; provider credentials still remain outside the
                  engine environment.
                </small>
              </span>
            </label>
          </section>
          </div>
          <div
            id="developer-subpanel-routing"
            role="tabpanel"
            aria-labelledby="developer-subtab-routing"
            hidden={developerSubsection !== "routing"}
          >
            <EngineRoutingPolicyEditor
              policy={engineRouting}
              observation={observed?.engineRouting}
              onChange={setEngineRouting}
            />
          </div>
          <div
            id="developer-subpanel-escalation"
            role="tabpanel"
            aria-labelledby="developer-subtab-escalation"
            hidden={developerSubsection !== "escalation"}
          >
            <EngineEscalationEditor
              policy={engineRouting}
              onChange={setEngineRouting}
            />
          </div>
          <div
            id="developer-subpanel-effective"
            role="tabpanel"
            aria-labelledby="developer-subtab-effective"
            hidden={developerSubsection !== "effective"}
          >
            <EngineRoutingStatus observation={observed?.engineRouting} />
          </div>
        </>
      )}

      {activeSection === "updates" && <>
      <section className="detail-section">
        <h3>Agent rollout</h3>
        <div className="field-grid">
          <label>
            Rollout ring
            <select
              value={rolloutRing}
              onChange={(event) =>
                setRolloutRing(event.target.value as "canary" | "stable")}
              disabled={agent.type !== "developer"}
            >
              <option value="stable">Stable</option>
              {agent.type === "developer" && (
                <option value="canary">Canary (one per tenant)</option>
              )}
            </select>
          </label>
          <label>
            Requested agent version
            <input
              value={requestedVersion}
              onChange={(event) => setRequestedVersion(event.target.value)}
              placeholder="0.2.0"
            />
          </label>
          <label>
            Minimum accepted version
            <input
              value={minimumVersion}
              onChange={(event) => setMinimumVersion(event.target.value)}
              placeholder="0.2.0"
            />
          </label>
          <label>
            Update behavior
            <select
              value={updatePolicy}
              onChange={(event) =>
                setUpdatePolicy(event.target.value as "drain" | "emergency")}
            >
              <option value="drain">Drain active work</option>
              <option value="emergency">Emergency interruption</option>
            </select>
          </label>
          <label className="check-control">
            <input
              type="checkbox"
              checked={allowDowngrade}
              onChange={(event) => setAllowDowngrade(event.target.checked)}
            />
            <span>
              <strong>Authorize downgrade</strong>
              <small>Allow this station to install an older signed release.</small>
            </span>
          </label>
        </div>
      </section>

      {updatePolicy === "emergency" && (
        <div className="callout warning">
          <p>
            Emergency updates may interrupt active investigations. Use only for
            a security or data-safety release.
          </p>
        </div>
      )}
      {rolloutRing === "stable" && requestedVersion.trim() && (
        <div className="callout">
          <p>
            The broker accepts this stable version only after the designated
            canary reports the same version healthy.
          </p>
        </div>
      )}
      </>}
      </div>
    </main>
  );
}

function parseLabels(value: string): Record<string, string> {
  return Object.fromEntries(splitLines(value).map((line) => {
    const separator = line.indexOf("=");
    if (separator < 1) {
      throw new Error(`Invalid label ${line}; use key=value.`);
    }
    return [
      line.slice(0, separator).trim(),
      line.slice(separator + 1).trim(),
    ];
  }));
}

function splitLines(value: string, acceptCommas = false): string[] {
  return value
    .split(acceptCommas ? /\r?\n|,/ : /\r?\n/)
    .map((item) => item.trim())
    .filter(Boolean);
}
