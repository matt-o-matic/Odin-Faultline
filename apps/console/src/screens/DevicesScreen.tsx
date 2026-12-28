import type {
  DeviceInstallerArtifact,
  RepositoryDesiredState,
} from "@faultline/contracts";
import { Plus, RefreshCw, Rocket, Search, ShieldAlert, X } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useNavigate, useSearchParams } from "react-router-dom";
import {
  fetchAgents,
  fetchConfiguration,
  fetchDeviceReleases,
  fetchDevices,
  type AgentListResponse,
  type DeviceWithEndpoints,
} from "../api.js";
import { Toast, Tooltip } from "../components/overlays.js";
import { DeviceEngineAttention } from "../components/DeviceEngineAttention.js";
import { ScreenHeader } from "../components/Shell.js";
import {
  EmptyState,
  formatDate,
  Pagination,
  StateBadge,
} from "../components/ui.js";
import { RefreshGate, type RefreshIntent } from "../refresh-gate.js";
import { useSystem } from "../system.js";
import { AssuranceMark } from "./devices/AssuranceMark.js";
import { AgentVersionDialog } from "./devices/AgentVersionDialog.js";
import { deviceDetailPath } from "./devices/device-navigation.js";
import { DeviceQueuePanel } from "./devices/DeviceQueuePanel.js";
import { queueCounts, queueLabel, queueStationId, useRunQueue } from "./devices/run-queue.js";
import { decodeListSort, encodeListSort, SortableHeading, SortSelect, sortRows, type SortColumn } from "../components/SortableHeading.js";
import { PairingKeyDialog } from "./devices/PairingKeyDialog.js";

const emptyAgents: AgentListResponse = { agents: [], observedStates: [] };

type DeviceSortKey = "name" | "services" | "queue" | "state" | "lastSeen";
const deviceColumns: SortColumn<DeviceSortKey>[] = [
  { label: "Device", key: "name" },
  { label: "Services", key: "services" },
  { label: "Queue", key: "queue", firstDirection: "desc" },
  { label: "State", key: "state" },
  { label: "Last seen", key: "lastSeen", firstDirection: "desc" },
];
const deviceSortKeys = deviceColumns.flatMap((column) => column.key ? [column.key] : []);

export function DevicesScreen() {
  const { health, revisions } = useSystem();
  const [params] = useSearchParams();
  const navigate = useNavigate();
  const [data, setData] = useState(emptyAgents);
  const [devices, setDevices] = useState<DeviceWithEndpoints[]>([]);
  const [releases, setReleases] = useState<DeviceInstallerArtifact[]>([]);
  const [query, setQuery] = useState("");
  const [status, setStatus] = useState("");
  const [sort, setSort] = useState(encodeListSort({ key: "name", direction: "asc" }));
  const [page, setPage] = useState(1);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string>();
  const [notice, setNotice] = useState<string>();
  const [pairingOpen, setPairingOpen] = useState(false);
  const [configuration, setConfiguration] = useState<RepositoryDesiredState>();
  const [rolloutOpen, setRolloutOpen] = useState(false);
  const [rolloutLoading, setRolloutLoading] = useState(false);
  const refreshGate = useRef(new RefreshGate()).current;
  const observedRevision = useRef(revisions.devices);
  const pageSize = 12;
  const runQueue = useRunQueue();
  const stationLabel = (stationId: string) =>
    devices.find((device) => device.endpoints.some((endpoint) => endpoint.endpointId === stationId))?.friendlyName
      ?? runQueue.data?.items.find((run) => run.workspaceOwner?.stationId === stationId)?.workspaceOwner?.label
      ?? stationId;
  const deviceQueue = (device: DeviceWithEndpoints) => {
    const stations = device.endpoints
      .filter((endpoint) => endpoint.role === "developer")
      .map((endpoint) => endpoint.endpointId);
    if (!stations.length || !runQueue.data) return undefined;
    return queueCounts(runQueue.data.items.filter((run) =>
      stations.includes(queueStationId(run) ?? "")));
  };
  const listSort = decodeListSort(sort, deviceSortKeys) ?? { key: "name" as const, direction: "asc" as const };
  const refresh = useCallback(async (intent: RefreshIntent = "manual", afterRecovery = false) => {
    if (intent === "manual") setLoading(true);
    try {
      if (afterRecovery && refreshGate.running) {
        await refreshGate.run("manual", async () => undefined).catch(() => undefined);
      }
      await refreshGate.run(intent, async (apiOptions) => {
        const deviceInventory = await fetchDevices(apiOptions);
        setDevices(deviceInventory);
        setError(undefined);
      });
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Unable to load Devices");
      if (afterRecovery) throw caught;
    } finally {
      if (!refreshGate.running) setLoading(false);
    }
  }, [refreshGate]);
  useEffect(() => { void refresh("manual"); }, [refresh]);
  useEffect(() => {
    if (observedRevision.current === revisions.devices) return;
    observedRevision.current = revisions.devices;
    const timer = window.setTimeout(() => void refresh("automatic"), 500);
    return () => window.clearTimeout(timer);
  }, [refresh, revisions.devices]);
  const filteredDevices = useMemo(() => devices
    .filter((device) => !query || [
      device.friendlyName,
      device.hostname,
      device.deviceId,
      device.platform.os,
      ...device.endpoints.map((endpoint) => `${endpoint.role} ${endpoint.endpointId}`),
    ].join(" ").toLowerCase().includes(query.toLowerCase()))
    .filter((device) => !status || device.lifecycleState === status || device.healthState === status),
  [devices, query, status]);
  const sortedDevices = sortRows(filteredDevices, listSort, {
    name: (device) => device.friendlyName,
    services: (device) => formatDeviceRoles(device),
    queue: (device) => {
      const counts = deviceQueue(device);
      return counts ? counts.running + counts.queued : undefined;
    },
    state: (device) => `${device.lifecycleState}:${device.healthState}`,
    lastSeen: (device) => device.lastSeenAt,
  });
  const items = sortedDevices.slice((page - 1) * pageSize, page * pageSize);
  const flash = (message: string) => { setNotice(message); window.setTimeout(() => setNotice(undefined), 3_000); };
  const openAgentVersions = async () => {
    setRolloutLoading(true);
    try {
      const [inventory, desiredState, releaseCatalog] = await Promise.all([
        fetchAgents(),
        fetchConfiguration(),
        fetchDeviceReleases(),
      ]);
      setData(inventory);
      setConfiguration(desiredState);
      setReleases(releaseCatalog.releases);
      setRolloutOpen(true);
    } catch (caught) {
      flash(caught instanceof Error
        ? caught.message
        : "Unable to load Agent versions");
    } finally {
      setRolloutLoading(false);
    }
  };
  useEffect(() => {
    const legacyEndpointId = params.get("endpoint");
    const legacyEndpointDevice = legacyEndpointId
      ? devices.find((device) => device.endpointIds.includes(legacyEndpointId))
      : undefined;
    if (legacyEndpointId && !legacyEndpointDevice) return;
    const legacyDeviceId = params.get("device")
      ?? legacyEndpointDevice?.deviceId;
    if (!legacyDeviceId) return;
    const legacyRole = legacyEndpointDevice?.endpoints.find((endpoint) =>
      endpoint.endpointId === legacyEndpointId)?.role;
    navigate(
      deviceDetailPath(legacyDeviceId, legacyRole ?? "overview"),
      { replace: true },
    );
  }, [devices, navigate, params]);

  return <>
    <ScreenHeader title="Devices" description={`${devices.length} enrolled physical Device${devices.length === 1 ? "" : "s"}`}>
      <button className="button secondary compact-on-mobile" aria-label="Manage agent versions" disabled={rolloutLoading} onClick={() => void openAgentVersions()}><Rocket size={16} /><span>Agent versions</span></button>
      <button className="button primary compact-on-mobile" aria-label="Install a Device" onClick={() => setPairingOpen(true)}><Plus size={16} /><span>Install Device</span></button>
      <Tooltip content="Refresh" placement="bottom"><button className="icon-button" aria-label="Refresh devices" disabled={loading} onClick={() => void refresh("manual")}><RefreshCw size={17} /></button></Tooltip>
    </ScreenHeader>
    {devices.map((device) => <DeviceEngineAttention key={device.deviceId} device={device} onRecovered={() => refresh("manual", true)} />)}
    <DeviceQueuePanel queue={runQueue} stationLabel={stationLabel} />
    <section className="toolbar" aria-label="Device filters">
      <label className="search-control"><Search size={16} /><span className="sr-only">Search devices</span><input value={query} onChange={(event) => { setQuery(event.target.value); setPage(1); }} placeholder="Search station, type, or platform…" />{query && <button aria-label="Clear search" onClick={() => setQuery("")}><X size={14} /></button>}</label>
      <label className="select-control"><span className="sr-only">Filter by Device status</span><select value={status} onChange={(event) => { setStatus(event.target.value); setPage(1); }}><option value="">All states</option><option value="active">Active</option><option value="decommission_pending">Uninstall queued</option><option value="healthy">Healthy</option><option value="degraded">Degraded</option><option value="offline">Offline</option><option value="stale">Stale</option><option value="revoked">Revoked</option></select></label>
      <SortSelect label="Sort devices" columns={deviceColumns} value={encodeListSort(listSort)} onChange={setSort} />
    </section>
    <section className="list-panel">
      <SortableHeading className="list-heading device-grid" columns={deviceColumns} sort={listSort} onSort={(next) => { setSort(encodeListSort(next)); setPage(1); }} />
      {loading ? <div className="queue-skeleton"><span /><span /><span /></div> : error ? <EmptyState error title="Devices unavailable" detail={error} onRetry={() => void refresh("manual")} /> : <div className="data-list">
        {items.map((device) => <button className="data-row device-grid" key={device.deviceId} onClick={() => navigate(deviceDetailPath(device.deviceId))}>
          <span className="signal-cell"><AssuranceMark device={device} /><span><strong>{device.friendlyName}</strong><small>{device.hostname} · {device.platform.os}</small></span></span>
          <span className="service-cell"><strong>{formatDeviceRoles(device)}</strong><small>v{device.currentReleaseVersion} · {device.platform.architecture}</small></span>
          <DeviceQueueCell counts={deviceQueue(device)} />
          <span className="device-state-cell"><StateBadge state={device.healthState} />{device.engineAttention && <StateBadge state="needs-attention" />}{device.lifecycleState !== "active" && <StateBadge state={device.lifecycleState} />}</span>
          <time>{formatDate(device.lastSeenAt)}</time>
        </button>)}
        {devices.length === 0 && health?.device && <button className="data-row device-grid" onClick={() => navigate(deviceDetailPath(health.device!.id))}>
          <span className="signal-cell"><Tooltip content="Compatibility-only local process; not enrolled as a hardware-bound Device"><span className="assurance-mark reduced" tabIndex={0} aria-label="Compatibility-only local process; not enrolled as a hardware-bound Device" role="img"><ShieldAlert size={16} /></span></Tooltip><span><strong>{health.device.label}</strong><small>{health.device.id}</small></span></span>
          <span className="service-cell"><strong>Local compatibility</strong><small>Loopback transport</small></span>
          <DeviceQueueCell />
          <StateBadge state={health.device.status} />
          <time>{formatDate(health.device.worker.lastRunAt)}</time>
        </button>}
        {items.length === 0 && devices.length > 0 && <EmptyState title="No Devices match" detail="Try another search or state." />}
        {devices.length === 0 && !health?.device && <EmptyState title="No Devices enrolled" detail="Create a pairing key to install the Developer service, Intake service, or both." />}
      </div>}
      <Pagination page={page} pageSize={pageSize} total={filteredDevices.length} onPage={setPage} />
    </section>
    <PairingKeyDialog
      open={pairingOpen}
      onClose={() => setPairingOpen(false)}
    />
    <AgentVersionDialog open={rolloutOpen} agents={data.agents} devices={devices} releases={releases} configuration={configuration} onClose={() => setRolloutOpen(false)} onSaved={(next, message) => { setConfiguration(next); flash(message); void refresh(); }} />
    {notice && <Toast>{notice}</Toast>}
  </>;
}

/** A Developer Device's running and queued runs; Intake-only Devices run none. */
function DeviceQueueCell({ counts }: { counts?: { running: number; queued: number } }) {
  const busy = counts && counts.running + counts.queued > 0;
  return <span className={`device-queue-cell${busy ? " busy" : ""}`}>{counts ? queueLabel(counts) : "—"}</span>;
}

function formatDeviceRoles(device: DeviceWithEndpoints): string {
  const roles = new Set(device.endpoints.map((endpoint) => endpoint.role));
  if (roles.has("developer") && roles.has("intake")) return "Developer + Intake";
  return roles.has("developer") ? "Developer" : roles.has("intake") ? "Intake" : "No services";
}
