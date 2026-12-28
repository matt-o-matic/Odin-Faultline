import type { MonitorSourceDefinition } from "@faultline/contracts";
import {
  ArrowLeft,
  Pause,
  Pencil,
  Play,
  Trash2,
  Zap,
} from "lucide-react";
import { useState, type ReactNode } from "react";
import { Link } from "react-router-dom";
import {
  createMonitorSourceCommand,
  type MonitorSourceCommand,
} from "../../api.js";
import {
  formatDate,
  StateBadge,
} from "../../components/ui.js";
import {
  configurationState,
  isImplementedSource,
  type ImplementedSourceDefinition,
  type SourceView,
} from "./source-view.js";
import { SourceObservationStats } from "./SourceObservationStats.js";

export function SourceDetailView({
  value,
  onClose,
  onEdit,
  onRemove,
  onFlash,
}: {
  value?: SourceView;
  onClose(): void;
  onEdit(source: ImplementedSourceDefinition): void;
  onRemove(source: MonitorSourceDefinition): void;
  onFlash(message: string): void;
}) {
  const [commandBusy, setCommandBusy] = useState(false);
  const [activeTab, setActiveTab] = useState<
    "overview" | "configuration" | "targets"
  >("overview");
  if (!value) return null;
  const { definition, health, targets } = value;
  const editable = isImplementedSource(definition);
  const allPaused = targets.length > 0 && targets.every(
    (target) => target.health?.status === "paused",
  );
  const command = async (type: MonitorSourceCommand["type"]) => {
    if (!definition) {
      throw new Error(
        "This unmanaged source is not centrally addressable.",
      );
    }
    setCommandBusy(true);
    try {
      const results = await Promise.all(
        targets.map(({ monitorId, target }) => {
          if (!target) {
            throw new Error(`Intake agent ${monitorId} is unavailable.`);
          }
          return createMonitorSourceCommand(target, {
            type,
            data: { sourceId: definition.id },
          });
        }),
      );
      const directMessage = results.find((result) => result.message)?.message;
      const action = type.split(".").at(-1);
      onFlash(
        directMessage
          ?? `${action} queued for ${targets.length} Intake agent${targets.length === 1 ? "" : "s"}`,
      );
    } finally {
      setCommandBusy(false);
    }
  };
  const runCommand = (type: MonitorSourceCommand["type"]) => {
    void command(type).catch((error: Error) => onFlash(error.message));
  };
  return (
    <main className="source-detail-page">
      <header className="repository-detail-header">
        <div>
          <button className="text-button repository-back" onClick={onClose}>
            <ArrowLeft size={16} aria-hidden="true" /> Sources
          </button>
          <h1>{health.label}</h1>
          <p>{health.id}</p>
        </div>
        {definition && (
          <div className="repository-detail-actions">
            <button
              className="button primary"
              disabled={commandBusy || !definition.enabled || targets.length === 0}
              onClick={() => runCommand("monitor.source.test")}
            >
              <Zap size={15} /> Test source
            </button>
            <button
              className="button secondary"
              disabled={commandBusy || !definition.enabled || targets.length === 0}
              onClick={() => runCommand(
                allPaused ? "monitor.source.resume" : "monitor.source.pause",
              )}
            >
              {allPaused ? <Play size={15} /> : <Pause size={15} />}
              {allPaused ? "Resume" : "Pause"}
            </button>
            {editable && (
              <button
                className="button secondary"
                disabled={commandBusy}
                onClick={() => onEdit(definition)}
              >
                <Pencil size={15} /> Edit
              </button>
            )}
          </div>
        )}
      </header>
      <div className="drawer-status">
        <StateBadge state={health.status} />
        <span>{health.detail}</span>
      </div>
      <nav className="repository-tabs" aria-label="Source sections">
        {([
          ["overview", "Overview"],
          ["configuration", "Configuration"],
          ["targets", "Targets"],
        ] as const).map(([id, label]) => (
          <button
            key={id}
            type="button"
            className={activeTab === id ? "active" : ""}
            aria-current={activeTab === id ? "page" : undefined}
            onClick={() => setActiveTab(id)}
          >
            {label}
          </button>
        ))}
      </nav>
      <div className="repository-tab-panel">
      {activeTab === "overview" && (
      <dl className="metadata">
        <div>
          <dt>Adapter</dt>
          <dd>{definition?.adapterId ?? "Unmanaged"}</dd>
        </div>
        <div>
          <dt>Desired collection</dt>
          <dd>
            {definition
              ? (definition.enabled ? "Enabled" : "Disabled")
              : "Not configured"}
          </dd>
        </div>
        <div>
          <dt>Environment</dt>
          <dd>{definition?.environment ?? "Unknown"}</dd>
        </div>
        <div>
          <dt>Repository</dt>
          <dd>{definition?.repositorySlug ? <Link to={`/repositories/${definition.repositorySlug}`}>{definition.repositorySlug}</Link> : "Uses association mappings"}</dd>
        </div>
        <div>
          <dt>Incidents</dt>
          <dd><Link to={`/incidents?sourceId=${encodeURIComponent(health.id)}`}>View incidents from this source</Link></dd>
        </div>
        <div>
          <dt>Intake targets</dt>
          <dd>{targets.length || "None"}</dd>
        </div>
        <div>
          <dt>Last activity</dt>
          <dd>{formatDate(health.lastActivityAt)}</dd>
        </div>
      </dl>
      )}
      {activeTab === "overview" && <section className="detail-section"><h3>Collection observations</h3>{targets.length ? targets.map(({ monitorId, target, health: targetHealth }) => <article key={monitorId}><Link to={`/devices?endpoint=${encodeURIComponent(monitorId)}`}>{target?.displayName ?? monitorId}</Link><p>{target?.status === "online" ? `Last report ${formatDate(target.observedAt)}` : "Intake offline or unobserved; reported collection data may be stale."}</p><SourceObservationStats definition={definition} health={targetHealth} /></article>) : <p>No collection observations reported.</p>}</section>}
      {activeTab === "configuration" && definition && (
        <section className="detail-section">
          <h3>Adapter configuration</h3>
          <div className="source-configuration">
            {adapterConfiguration(definition)}
          </div>
        </section>
      )}
      {activeTab === "targets" && <section className="detail-section">
        <h3>Target application</h3>
        {targets.length === 0 ? (
          <div className="callout warning">
            <p>No Intake agent is configured for this source.</p>
          </div>
        ) : (
          <div className="source-target-status-list">
            {targets.map(({ monitorId, target, health: targetHealth }) => {
              const state = target ? configurationState(target) : "offline";
              return (
                <article key={monitorId}>
                  <div>
                    <Link to={`/devices?endpoint=${encodeURIComponent(monitorId)}`}>{target?.displayName ?? monitorId}</Link>
                    <small>
                      {target
                        ? `${target.detail} Last report ${formatDate(target.observedAt)}.`
                        : "This configured Intake agent is no longer available."}
                    </small>
                  </div>
                  <div className="source-target-badges">
                    <StateBadge state={state} />
                    <StateBadge state={targetHealth?.status ?? "unobserved"} />
                  </div>
                  {target?.rejectionReason && state === "rejected" && (
                    <p>{target.rejectionReason}</p>
                  )}
                  {targetHealth?.detail && <p>{targetHealth.detail}</p>}
                  <SourceObservationStats
                    definition={definition}
                    health={targetHealth}
                  />
                </article>
              );
            })}
          </div>
        )}
      </section>}
      {activeTab === "configuration" && definition && !editable && (
        <div className="callout warning">
          <p>This source type is not editable from the Hub.</p>
        </div>
      )}
      {activeTab === "configuration" && value.unmanaged && (
        <div className="callout warning">
          <p>This source is reported by an Intake agent but is not in desired state.</p>
        </div>
      )}
      {activeTab === "configuration" && definition && (
        <section className="detail-section danger-zone">
          <h3>Source policy</h3>
          <button
            className="button danger"
            disabled={commandBusy}
            onClick={() => onRemove(definition)}
          >
            <Trash2 size={15} />
            Remove source
          </button>
        </section>
      )}
      </div>
    </main>
  );
}

function adapterConfiguration(
  source: MonitorSourceDefinition,
): ReactNode {
  if (source.adapterId === "pm2") {
    return (
      <>
        <strong>Process names</strong>
        <span>
          {source.processNames.length ? source.processNames.join(", ") : "All"}
        </span>
      </>
    );
  }
  if (source.adapterId === "flat-file") {
    return (
      <>
        <strong>Paths</strong>
        <span>{source.paths.join(", ")}</span>
      </>
    );
  }
  if (source.adapterId === "app-insights") {
    return (
      <>
        <strong>Workspace</strong>
        <span>{source.workspaceId}</span>
        <strong>Poll interval</strong>
        <span>{source.pollIntervalSeconds} seconds</span>
        <strong>Credential reference</strong>
        <span>{source.credentialReference ?? "Agent default"}</span>
        <strong>Query</strong>
        <code>{source.query}</code>
      </>
    );
  }
  return (
    <>
      <strong>Availability</strong>
      <span>Deferred beyond the first release</span>
    </>
  );
}
