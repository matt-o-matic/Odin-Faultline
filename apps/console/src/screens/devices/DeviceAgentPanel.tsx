import type {
  AgentInventory,
  AgentObservedState,
  MonitorSourceDefinition,
  StationPolicy,
} from "@faultline/contracts";
import {
  ExternalLink,
  Laptop,
  MonitorCog,
  Plus,
  RefreshCw,
  Server,
  ShieldCheck,
} from "lucide-react";
import { Link } from "react-router-dom";
import { useState } from "react";
import { Dialog } from "../../components/Dialog.js";
import { T3RecoveryPanel } from "../../components/T3RecoveryPanel.js";
import {
  createAgentCommand,
  type DeviceWithEndpoints,
} from "../../api.js";
import {
  EmptyState,
  formatDate,
  HealthIndicator,
  StateBadge,
} from "../../components/ui.js";
import {
  EngineAccountsPanel,
  observedEngineReports,
} from "./EngineAccountsPanel.js";
import {
  EngineRoutingStatus,
} from "./EngineRoutingPolicyEditor.js";
import { SourceObservationStats } from "../sources/SourceObservationStats.js";

type DeviceRole = "developer" | "intake";

export function DeviceAgentPanel({
  role,
  endpoint,
  agent,
  observed,
  policy,
  sources,
  onAction,
  onAddRole,
  onConfigure,
  onFlash,
  onRecovered,
}: {
  role: DeviceRole;
  endpoint?: DeviceWithEndpoints["endpoints"][number];
  agent?: AgentInventory;
  observed?: AgentObservedState;
  policy?: StationPolicy;
  sources: MonitorSourceDefinition[];
  onAction(value: {
    agent: AgentInventory;
    status: "active" | "revoked";
  }): void;
  onAddRole(role: DeviceRole): void;
  onConfigure(agent: AgentInventory): void;
  onFlash(message: string): void;
  onRecovered?(): Promise<void> | void;
}) {
  const [recoveryOpen, setRecoveryOpen] = useState(false);
  const isDeveloper = role === "developer";
  const RoleIcon = isDeveloper ? Laptop : Server;

  if (!endpoint) {
    return (
      <section className="device-empty-tab">
        <EmptyState
          title={`${isDeveloper ? "Developer" : "Intake"} is not installed`}
          detail={`Add the ${isDeveloper ? "Developer" : "Intake"} service to this Device without replacing its existing enrollment.`}
        />
        <button className="button primary" onClick={() => onAddRole(role)}>
          <Plus size={16} aria-hidden="true" />
          Add {isDeveloper ? "Developer" : "Intake"}
        </button>
      </section>
    );
  }

  const refreshStatus = async () => {
    if (!agent) return;
    const payload = agent.type === "developer"
      ? { type: "developer.status.refresh" as const, data: {} }
      : { type: "agent.status.refresh" as const, data: {} };
    await createAgentCommand({
      target: { kind: "agent", agentId: agent.id },
      payload,
    });
    onFlash(`${isDeveloper ? "Developer" : "Intake"} status refresh queued`);
  };
  const queueCommand = async (
    payload: Parameters<typeof createAgentCommand>[0]["payload"],
    message: string,
  ) => {
    if (!agent) return;
    await createAgentCommand({
      target: { kind: "agent", agentId: agent.id },
      payload,
    });
    onFlash(message);
  };
  const capabilities = agent?.capabilities ?? endpoint.capabilities;
  const sourceHealth = observed?.sourceHealth ?? [];
  const configuredSourceIds = new Set(sources.map((source) => source.id));
  const sourceRows = [
    ...sources.map((definition) => ({
      definition,
      health: sourceHealth.find((source) => source.id === definition.id),
    })),
    ...sourceHealth
      .filter((source) => !configuredSourceIds.has(source.id))
      .map((health) => ({ definition: undefined, health })),
  ];

  return (
    <section className="agent-detail-panel">
      {!isDeveloper && <section className="detail-section">
        <h3>Intake readiness</h3>
        <dl className="metadata"><div><dt>Activation</dt><dd>{agent?.status ?? "Not reported"}</dd></div><div><dt>Reporting</dt><dd>{endpoint.healthState === "healthy" && observed ? "Connected" : "No current healthy observation"}</dd></div><div><dt>Assigned sources</dt><dd>{sources.length}</dd></div><div><dt>Reporting assigned sources</dt><dd>{endpoint.healthState === "healthy" && observed ? `${sources.filter((source) => sourceHealth.some((health) => health.id === source.id)).length} of ${sources.length}` : "No current healthy observation"}</dd></div></dl>
        <Link className="button secondary" to={`/sources?new=1&intake=${encodeURIComponent(endpoint.endpointId)}`}>Add source</Link>
      </section>}
      <header className="agent-detail-header">
        <span className="agent-role-mark"><RoleIcon size={18} aria-hidden="true" /></span>
        <div>
          <h2>{isDeveloper ? "Developer" : "Intake"}</h2>
          <p>{endpoint.endpointId}</p>
        </div>
        <div className="agent-state-cell">
          <StateBadge state={endpoint.lifecycleState} />
          <HealthIndicator
            state={endpoint.healthState}
            label={`${isDeveloper ? "Developer" : "Intake"} health`}
          />
        </div>
      </header>

      <div className="agent-detail-actions">
        {agent?.status === "pending" && (
          <button
            className="button primary"
            onClick={() => onAction({ agent, status: "active" })}
          >
            <ShieldCheck size={16} aria-hidden="true" />
            Activate agent
          </button>
        )}
        {agent?.status === "active" && (
          <>
            <button
              className="button secondary"
              onClick={() => void refreshStatus().catch((error: Error) =>
                onFlash(error.message))}
            >
              <RefreshCw size={16} aria-hidden="true" />
              Refresh status
            </button>
            <button
              className="button primary"
              onClick={() => onConfigure(agent)}
            >
              <MonitorCog size={16} aria-hidden="true" />
              Configure
            </button>
          </>
        )}
        {agent && agent.status !== "revoked" && (
          <button
            className="button danger"
            onClick={() => onAction({ agent, status: "revoked" })}
          >
            Revoke
          </button>
        )}
      </div>

      {!agent && (
        <div className="callout warning">
          <p>The Device reports this service, but its agent inventory record is not currently available.</p>
        </div>
      )}

      <dl className="metadata agent-metadata">
        <div><dt>Installed version</dt><dd>{endpoint.installedVersion}</dd></div>
        <div><dt>Readiness</dt><dd>{endpoint.readinessState.replaceAll("_", " ")}</dd></div>
        <div><dt>Last seen</dt><dd>{formatDate(endpoint.lastSeenAt)}</dd></div>
        <div><dt>Local user</dt><dd>{endpoint.owningUserLabel ?? "Machine scope"}</dd></div>
        <div><dt>Environment</dt><dd>{policy?.environment ?? "Not configured"}</dd></div>
        <div><dt>Groups</dt><dd>{policy?.logicalGroups.join(", ") || "None"}</dd></div>
        <div><dt>Applied revision</dt><dd>{observed?.appliedRevisionId ?? "Not reported"}</dd></div>
        <div><dt>Capacity</dt><dd>{observed?.capacity ? `${observed.capacity.active} / ${observed.capacity.maximum}` : "Not reported"}</dd></div>
        <div><dt>Rollout</dt><dd>{policy ? `${policy.rolloutRing}${policy.requestedVersion ? ` · ${policy.requestedVersion}` : ""}` : "Not configured"}</dd></div>
        <div><dt>Device key</dt><dd>{observed?.credentialProtection ? `${observed.credentialProtection.kind}${observed.credentialProtection.degraded ? " · degraded" : ""}` : "Not reported"}</dd></div>
        <div><dt>Minimum version</dt><dd>{observed?.update?.minimumVersion ?? policy?.minimumVersion ?? "Not enforced"}</dd></div>
        <div><dt>Compatibility</dt><dd><StateBadge state={observed?.update?.meetsMinimumVersion === false ? "below-minimum" : "compatible"} /></dd></div>
      </dl>

      <section className="detail-section">
        <h3>Capabilities</h3>
        <div className="tag-list">
          {capabilities.map((capability) => (
            <span key={capability.id}>{capability.id} · v{capability.version}</span>
          ))}
        </div>
      </section>

      {agent?.status === "active" && isDeveloper && (
        <section className="detail-section">
          <h3>Station operations</h3>
          <div className="action-list">
            {(observedEngineReports(observed).some((report) => report.adapterId === "t3")) && <button className="button secondary" onClick={() => setRecoveryOpen(true)}>Verify T3 connection</button>}
            <button
              className="button secondary"
              onClick={() => void queueCommand(
                { type: "developer.repositories.refresh", data: {} },
                "Repository discovery queued",
              ).catch((error: Error) => onFlash(error.message))}
            >
              Refresh repositories
            </button>
          </div>
        </section>
      )}
      {agent?.status === "active" && isDeveloper && (
        <EngineAccountsPanel
          reports={observedEngineReports(observed)}
          onRefresh={(adapterId, accountId) => queueCommand(
            {
              type: "developer.engine.usage.refresh",
              data: { adapterId, accountId },
            },
            `${adapterId} limit refresh queued`,
          )}
          onLink={(adapterId) => queueCommand(
            { type: "developer.engine.account.link", data: { adapterId } },
            `${adapterId} login queued; complete the local engine prompt and refresh this station`,
          )}
        />
      )}
      {agent?.status === "active" && isDeveloper && (
        <EngineRoutingStatus observation={observed?.engineRouting} />
      )}
      <Dialog open={recoveryOpen} title="Reconnect T3" onClose={() => setRecoveryOpen(false)}>
        {recoveryOpen && agent && <T3RecoveryPanel agentId={agent.id} displayName={agent.displayName} onRecovered={onRecovered ?? (() => undefined)} />}
      </Dialog>
      {agent?.status === "active" && !isDeveloper && (
        <section className="detail-section">
          <h3>Source health</h3>
          <div className="source-command-list">
            {sourceRows.length === 0 && (
              <div className="source-command-empty">
                No sources are assigned to this Intake agent.
              </div>
            )}
            {sourceRows.map(({ definition, health }) => {
              const sourceId = definition?.id ?? health!.id;
              const sourceLabel = definition?.label ?? sourceId;
              const sourceStatus = health?.status
                ?? (definition?.enabled ? "idle" : "disabled");
              const sourceUrl = `/sources?source=${encodeURIComponent(sourceId)}`;
              return (
                <article key={sourceId}>
                  <div className="source-command-summary">
                    <span>
                      <Link className="source-command-title" to={sourceUrl}>
                        {sourceLabel}
                      </Link>
                      <StateBadge state={sourceStatus} />
                    </span>
                    <small>
                      {definition
                        ? `${definition.adapterId} · ${sourceId}`
                        : `${sourceId} · unmanaged source`}
                    </small>
                    <p>
                      {health?.detail
                        ?? "Waiting for this Intake agent to report the source."}
                    </p>
                    <SourceObservationStats
                      definition={definition}
                      health={health}
                    />
                  </div>
                  <div className="source-command-actions">
                    {definition && (
                      <Link
                        className="button secondary"
                        to={`/sources?edit=${encodeURIComponent(sourceId)}`}
                      >
                        <ExternalLink size={15} aria-hidden="true" />
                        Edit source
                      </Link>
                    )}
                    <button
                      className="button secondary"
                      onClick={() => void queueCommand(
                        {
                          type: "monitor.source.test",
                          data: { sourceId },
                        },
                        `${sourceLabel} test queued`,
                      ).catch((error: Error) => onFlash(error.message))}
                    >
                      Test
                    </button>
                    <button
                      className="button secondary"
                      onClick={() => void queueCommand(
                        {
                          type: "monitor.source.pause",
                          data: { sourceId },
                        },
                        `${sourceLabel} pause queued`,
                      ).catch((error: Error) => onFlash(error.message))}
                    >
                      Pause
                    </button>
                    <button
                      className="button secondary"
                      onClick={() => void queueCommand(
                        {
                          type: "monitor.source.resume",
                          data: { sourceId },
                        },
                        `${sourceLabel} resume queued`,
                      ).catch((error: Error) => onFlash(error.message))}
                    >
                      Resume
                    </button>
                  </div>
                </article>
              );
            })}
          </div>
        </section>
      )}
      {observed?.rejectionReason && (
        <section className="detail-section">
          <h3>Configuration rejection</h3>
          <div className="callout warning"><p>{observed.rejectionReason}</p></div>
        </section>
      )}
    </section>
  );
}
