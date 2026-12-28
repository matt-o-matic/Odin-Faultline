import type {
  MonitorSourceDefinition,
  RepositoryDesiredState,
} from "@faultline/contracts";
import { useMemo, useState } from "react";
import { clientUuid } from "@faultline/broker-client";
import { saveMonitorSource, type MonitorTarget } from "../../api.js";
import { Dialog } from "../../components/Dialog.js";
import {
  deferredAdapters,
  implementedAdapters,
  isImplementedAdapter,
  sourceDetails,
  splitLines,
  type ImplementedSourceAdapterId,
  type ImplementedSourceDefinition,
} from "./source-view.js";

export function SourceDialog({
  source,
  monitors,
  initialIntakeId,
  repositories,
  expectedRevisionId,
  onClose,
  onEnroll,
  onSaved,
}: {
  source?: ImplementedSourceDefinition;
  monitors: MonitorTarget[];
  initialIntakeId?: string;
  repositories: string[];
  expectedRevisionId: string;
  onClose(): void;
  onEnroll(): void;
  onSaved(state: RepositoryDesiredState): void;
}) {
  const [adapterId, setAdapterId] = useState<ImplementedSourceAdapterId>(
    source?.adapterId ?? "pm2",
  );
  const [label, setLabel] = useState(source?.label ?? "");
  const [environment, setEnvironment] = useState(
    source?.environment ?? "production",
  );
  const [monitorAgentIds, setMonitorAgentIds] = useState<string[]>(
    source?.monitorAgentIds
      ?? (initialIntakeId ? [initialIntakeId] : firstCompatibleMonitor(monitors, source?.adapterId ?? "pm2")),
  );
  const [enabled, setEnabled] = useState(source?.enabled ?? true);
  const [repositorySlug, setRepositorySlug] = useState(
    source?.repositorySlug ?? "",
  );
  const [details, setDetails] = useState(
    source ? sourceDetails(source) : "",
  );
  const [query, setQuery] = useState(
    source?.adapterId === "app-insights" ? source.query : "",
  );
  const [pollIntervalSeconds, setPollIntervalSeconds] = useState(
    source?.pollIntervalSeconds ?? 60,
  );
  const [credentialReference, setCredentialReference] = useState(
    source?.adapterId === "app-insights"
      ? (source.credentialReference ?? "")
      : "",
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const compatibleMonitors = useMemo(
    () => monitors.filter((monitor) =>
      monitor.supportedAdapterIds.includes(adapterId)),
    [adapterId, monitors],
  );
  const missingMonitorIds = monitorAgentIds.filter((monitorId) =>
    !monitors.some((monitor) => monitor.id === monitorId));
  const unsupportedSelections = monitorAgentIds.filter((monitorId) => {
    const monitor = monitors.find((candidate) => candidate.id === monitorId);
    return monitor && !monitor.supportedAdapterIds.includes(adapterId);
  });
  const setAdapter = (
    next: MonitorSourceDefinition["adapterId"],
  ) => {
    if (!isImplementedAdapter(next)) return;
    setAdapterId(next);
    setDetails("");
    setQuery("");
    const retained = monitorAgentIds.filter((monitorId) =>
      monitors.find((monitor) => monitor.id === monitorId)
        ?.supportedAdapterIds.includes(next));
    setMonitorAgentIds(
      retained.length ? retained : firstCompatibleMonitor(monitors, next),
    );
  };
  const toggleMonitor = (monitorId: string) => {
    setMonitorAgentIds((current) =>
      current.includes(monitorId)
        ? current.filter((id) => id !== monitorId)
        : [...current, monitorId]);
  };
  const submit = async () => {
    setBusy(true);
    setError(undefined);
    try {
      const base = {
        id: source?.id ?? `src_${clientUuid()}`,
        label,
        environment,
        enabled,
        monitorAgentIds,
        ...(repositorySlug ? { repositorySlug } : {}),
      };
      const definition: ImplementedSourceDefinition =
        adapterId === "pm2"
          ? { ...base, adapterId, processNames: splitLines(details) }
          : adapterId === "flat-file"
            ? { ...base, adapterId, paths: splitLines(details) }
            : {
                ...base,
                adapterId,
                workspaceId: details.trim(),
                query: query.trim(),
                pollIntervalSeconds,
                ...(credentialReference.trim()
                  ? { credentialReference: credentialReference.trim() }
                  : {}),
              };
      onSaved(await saveMonitorSource(definition, expectedRevisionId));
    } catch (caught) {
      setError(
        caught instanceof Error ? caught.message : "Source could not be saved",
      );
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog
      open
      title={source ? "Edit telemetry source" : "Add telemetry source"}
      description="The broker publishes this desired state to every selected Intake agent."
      onClose={onClose}
    >
      <div className="field-grid">
        <label>
          Adapter
          <select
            value={adapterId}
            onChange={(event) => setAdapter(
              event.target.value as MonitorSourceDefinition["adapterId"],
            )}
          >
            <optgroup label="Available in this release">
              {implementedAdapters.map((adapter) => (
                <option key={adapter.id} value={adapter.id}>
                  {adapter.label}
                </option>
              ))}
            </optgroup>
            <optgroup label="Defined, not yet available">
              {deferredAdapters.map((adapter) => (
                <option key={adapter.id} value={adapter.id} disabled>
                  {adapter.label} · unavailable
                </option>
              ))}
            </optgroup>
          </select>
        </label>
        <label>
          Display name
          <input
            value={label}
            onChange={(event) => setLabel(event.target.value)}
            placeholder="Production API errors"
          />
        </label>
        <label>
          Environment
          <input
            value={environment}
            onChange={(event) => setEnvironment(event.target.value)}
          />
        </label>
        <label>
          Repository
          <select
            value={repositorySlug}
            onChange={(event) => setRepositorySlug(event.target.value)}
          >
            <option value="">Use repository association mappings</option>
            {repositories.map((slug) => (
              <option key={slug}>{slug}</option>
            ))}
          </select>
        </label>
      </div>
      <label className="binding-choice source-enabled-choice">
        <input
          type="checkbox"
          checked={enabled}
          onChange={() => setEnabled(!enabled)}
        />
        <span>
          <strong>Enabled by desired state</strong>
          <small>
            Disable to stop collection durably; Pause remains an operational
            command that can be resumed without editing policy.
          </small>
        </span>
      </label>
      <section className="source-target-picker">
        <h3>Intake targets</h3>
        <p className="prose">
          The source is installed only on selected agents that advertise this
          adapter.
        </p>
        {monitors.length === 0 && (
          <div className="callout warning">
            <div>
              <p>No Intake agent is enrolled for this tenant.</p>
              <button
                className="button secondary callout-action"
                onClick={onEnroll}
              >
                Install a Device
              </button>
            </div>
          </div>
        )}
        {(monitors.length > 0 || missingMonitorIds.length > 0) && (
          <div className="binding-list">
            {monitors.map((monitor) => {
              const supported = monitor.supportedAdapterIds.includes(adapterId);
              return (
                <label className="binding-choice" key={monitor.id}>
                  <input
                    type="checkbox"
                    checked={monitorAgentIds.includes(monitor.id)}
                    disabled={!supported}
                    onChange={() => toggleMonitor(monitor.id)}
                  />
                  <span>
                    <strong>{monitor.displayName}</strong>
                    <small>
                      {monitor.platform
                        ? `${monitor.platform.os} · ${monitor.platform.architecture} · `
                        : ""}
                      {supported
                        ? monitor.status
                        : `${adapterLabel(adapterId)} unavailable`}
                    </small>
                  </span>
                </label>
              );
            })}
            {missingMonitorIds.map((monitorId) => (
              <label className="binding-choice" key={monitorId}>
                <input
                  type="checkbox"
                  checked
                  onChange={() => toggleMonitor(monitorId)}
                />
                <span>
                  <strong>{monitorId}</strong>
                  <small>Unavailable · deselect before publishing</small>
                </span>
              </label>
            ))}
          </div>
        )}
        {monitors.length > 0 && compatibleMonitors.length === 0 && (
          <div className="callout warning">
            <p>
              No enrolled Intake agent advertises {adapterLabel(adapterId)}.
              Update the agents before publishing this source.
            </p>
          </div>
        )}
      </section>
      <label className="dialog-field">
        {adapterId === "pm2"
          ? "Process names (one per line; blank means all)"
          : adapterId === "flat-file"
            ? "Absolute log paths (one per line)"
            : "Log Analytics workspace ID"}
        <textarea
          rows={adapterId === "app-insights" ? 2 : 4}
          value={details}
          onChange={(event) => setDetails(event.target.value)}
        />
      </label>
      {adapterId === "app-insights" && (
        <>
          <label className="dialog-field">
            KQL query
            <textarea
              rows={7}
              value={query}
              onChange={(event) => setQuery(event.target.value)}
            />
          </label>
          <div className="field-grid">
            <label>
              Poll interval (seconds)
              <input
                type="number"
                min="5"
                max="86400"
                value={pollIntervalSeconds}
                onChange={(event) =>
                  setPollIntervalSeconds(Number(event.target.value))}
              />
            </label>
            <label>
              Local credential reference (optional)
              <input
                value={credentialReference}
                onChange={(event) =>
                  setCredentialReference(event.target.value)}
                placeholder="azure-production"
              />
            </label>
          </div>
          <p className="prose">
            The reference names a credential already protected on each target
            agent. The Hub never receives the credential itself.
          </p>
        </>
      )}
      {missingMonitorIds.length > 0 && (
        <div className="callout warning">
          <p>
            This source still references unavailable monitor IDs:{" "}
            {missingMonitorIds.join(", ")}. Select a replacement before saving.
          </p>
        </div>
      )}
      {unsupportedSelections.length > 0 && (
        <div className="callout warning">
          <p>
            One or more selected agents do not support the chosen adapter.
          </p>
        </div>
      )}
      <div className="callout">
        <p>
          systemd journal, Windows Event Log, macOS unified logging, and
          container adapters are contract-defined but intentionally unavailable
          in the first release.
        </p>
      </div>
      {error && (
        <div className="callout warning">
          <p>{error}</p>
        </div>
      )}
      <div className="dialog-actions">
        <button className="button secondary" onClick={onClose}>
          Cancel
        </button>
        <button
          className="button primary"
          disabled={
            busy
            || !label.trim()
            || !environment.trim()
            || monitorAgentIds.length === 0
            || missingMonitorIds.length > 0
            || unsupportedSelections.length > 0
            || (adapterId !== "pm2" && !details.trim())
            || (adapterId === "app-insights"
              && (!query.trim()
                || pollIntervalSeconds < 5
                || pollIntervalSeconds > 86_400))
          }
          onClick={() => void submit()}
        >
          Publish source
        </button>
      </div>
    </Dialog>
  );
}

function firstCompatibleMonitor(
  monitors: MonitorTarget[],
  adapterId: ImplementedSourceAdapterId,
): string[] {
  const first = monitors.find((monitor) =>
    monitor.supportedAdapterIds.includes(adapterId));
  return first ? [first.id] : [];
}

function adapterLabel(adapterId: ImplementedSourceAdapterId): string {
  return implementedAdapters.find((adapter) => adapter.id === adapterId)
    ?.label ?? adapterId;
}
