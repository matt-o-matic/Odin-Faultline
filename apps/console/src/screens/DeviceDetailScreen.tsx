import type {
  AgentInventory,
  RepositoryDesiredState,
} from "@faultline/contracts";
import {
  ArrowLeft,
  Laptop,
  RefreshCw,
  Server,
} from "lucide-react";
import {
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";
import {
  Link,
  useNavigate,
  useParams,
  useSearchParams,
} from "react-router-dom";
import {
  fetchAgents,
  fetchConfiguration,
  fetchDevices,
  refreshCodexAuth,
  setAgentStatus,
  type AgentListResponse,
  type DeviceWithEndpoints,
} from "../api.js";
import { Dialog } from "../components/Dialog.js";
import { DeviceEngineAttention } from "../components/DeviceEngineAttention.js";
import { Toast, Tooltip } from "../components/overlays.js";
import { ScreenHeader } from "../components/Shell.js";
import {
  EmptyState,
  formatDate,
  HealthIndicator,
  StateBadge,
} from "../components/ui.js";
import { RefreshGate, type RefreshIntent } from "../refresh-gate.js";
import { useSystem } from "../system.js";
import { DeviceAgentPanel } from "./devices/DeviceAgentPanel.js";
import { DeviceOverviewPanel } from "./devices/DeviceOverviewPanel.js";
import {
  deviceConfigurationPath,
  deviceDetailPath,
  deviceTabs,
  deviceTabFromSearch,
} from "./devices/device-navigation.js";
import {
  EngineAccountsPanel,
} from "./devices/EngineAccountsPanel.js";
import { PairingKeyDialog } from "./devices/PairingKeyDialog.js";
import { ScopedRuns } from "./runs/ScopedRuns.js";
import { StationPolicyEditor } from "./devices/StationPolicyDrawer.js";

const emptyAgents: AgentListResponse = { agents: [], observedStates: [] };
export function DeviceDetailScreen() {
  const { deviceId = "", agentRole } = useParams();
  const decodedDeviceId = safeDecode(deviceId);
  const navigate = useNavigate();
  const [params] = useSearchParams();
  const activeTab = deviceTabFromSearch(params);
  const { health, refresh: refreshHealth, revisions } = useSystem();
  const [data, setData] = useState(emptyAgents);
  const [devices, setDevices] = useState<DeviceWithEndpoints[]>([]);
  const [configuration, setConfiguration] = useState<RepositoryDesiredState>();
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string>();
  const [notice, setNotice] = useState<string>();
  const [pairingTarget, setPairingTarget] = useState<DeviceWithEndpoints>();
  const [confirm, setConfirm] = useState<{
    agent: AgentInventory;
    status: "active" | "revoked";
  }>();
  const refreshGate = useRef(new RefreshGate()).current;
  const observedRevision = useRef(revisions.devices);
  const refresh = useCallback(async (intent: RefreshIntent = "manual", afterRecovery = false) => {
    if (intent === "manual") setLoading(true);
    try {
      if (afterRecovery && refreshGate.running) {
        await refreshGate.run("manual", async () => undefined).catch(() => undefined);
      }
      const completed = await refreshGate.run(intent, async (apiOptions) => {
        const [deviceInventory, inventory, desiredState] = await Promise.all([
          fetchDevices(apiOptions),
          fetchAgents(apiOptions),
          fetchConfiguration(apiOptions),
        ]);
        setDevices(deviceInventory);
        setData(inventory);
        setConfiguration(desiredState);
        setError(undefined);
      });
      if (completed && intent === "manual") {
        await refreshHealth().catch(() => undefined);
      }
    } catch (caught) {
      setError(caught instanceof Error
        ? caught.message
        : "Unable to load this Device");
      if (afterRecovery) throw caught;
    } finally {
      if (!refreshGate.running) setLoading(false);
    }
  }, [refreshGate, refreshHealth]);

  useEffect(() => {
    void refresh("manual");
  }, [refresh]);
  useEffect(() => {
    if (observedRevision.current === revisions.devices) return;
    observedRevision.current = revisions.devices;
    const timer = window.setTimeout(() => void refresh("automatic"), 500);
    return () => window.clearTimeout(timer);
  }, [refresh, revisions.devices]);

  const device = devices.find((candidate) =>
    candidate.deviceId === decodedDeviceId);
  const localDevice = !device && health?.device?.id === decodedDeviceId
    ? health.device
    : undefined;
  const flash = (message: string) => {
    setNotice(message);
    window.setTimeout(() => setNotice(undefined), 3_000);
  };

  if (loading && !device && !localDevice) {
    return (
      <>
        <DevicePageHeader title="Device" description={decodedDeviceId} />
        <div className="queue-skeleton"><span /><span /><span /></div>
      </>
    );
  }
  if (error && !device && !localDevice) {
    return (
      <>
        <DevicePageHeader title="Device unavailable" description={decodedDeviceId} />
        <EmptyState
          error
          title="Device details unavailable"
          detail={error}
          onRetry={() => void refresh("manual")}
        />
      </>
    );
  }
  if (localDevice) {
    return (
      <>
        <DevicePageHeader
          title={localDevice.label}
          description={`${localDevice.id} · local compatibility mode`}
          loading={loading}
          onRefresh={() => void refresh("manual")}
        />
        <LocalDevicePanel
          device={localDevice}
          onFlash={flash}
          onRefresh={refreshHealth}
        />
        {notice && <Toast>{notice}</Toast>}
      </>
    );
  }
  if (!device) {
    return (
      <>
        <DevicePageHeader title="Device not found" description={decodedDeviceId} />
        <EmptyState
          title="This Device is no longer available"
          detail="Return to Devices to choose an active enrollment."
        />
      </>
    );
  }

  const configurationRole = agentRole === "developer" || agentRole === "intake"
    ? agentRole
    : undefined;
  if (configurationRole) {
    const configurationEndpoint = device.endpoints.find((candidate) =>
      candidate.role === configurationRole);
    const configurationAgent = data.agents.find((candidate) =>
      candidate.id === configurationEndpoint?.endpointId);
    if (!configurationAgent || !configuration) {
      return (
        <>
          <DevicePageHeader
            title="Agent configuration unavailable"
            description={device.friendlyName}
          />
          <EmptyState
            title={`No ${configurationRole} agent is enrolled`}
            detail="Return to the Device and enroll this role before configuring it."
          />
        </>
      );
    }
    return (
      <>
        <ScreenHeader
          title={`Configure ${configurationAgent.displayName}`}
          description={`${device.friendlyName} · ${configurationRole}`}
        >
          <Link
            className="button secondary compact-on-mobile"
            to={deviceDetailPath(device.deviceId, configurationRole)}
          >
            <ArrowLeft size={16} aria-hidden="true" />
            <span>Back to Device</span>
          </Link>
          <Tooltip content="Refresh configuration" placement="bottom">
            <button
              className="icon-button"
              aria-label="Refresh configuration"
              disabled={loading}
              onClick={() => void refresh("manual")}
            >
              <RefreshCw size={17} aria-hidden="true" />
            </button>
          </Tooltip>
        </ScreenHeader>
        <StationPolicyEditor
          key={`${configurationAgent.id}:${configuration.revisionId}`}
          agent={configurationAgent}
          expectedRevisionId={configuration.revisionId}
          observed={data.observedStates.find((state) =>
            state.agentId === configurationAgent.id)}
          policy={configuration.configuration.stations.find((station) =>
            station.stationId === configurationAgent.id)}
          onSaved={(next) => {
            setConfiguration(next);
            flash("Agent desired state published");
          }}
        />
        {notice && <Toast>{notice}</Toast>}
      </>
    );
  }

  const endpoint = activeTab === "overview"
    ? undefined
    : device.endpoints.find((candidate) => candidate.role === activeTab);
  const agent = data.agents.find((candidate) =>
    candidate.id === endpoint?.endpointId);
  const observed = data.observedStates.find((candidate) =>
    candidate.agentId === agent?.id);
  const policy = configuration?.configuration.stations.find((candidate) =>
    candidate.stationId === agent?.id);

  return (
    <>
      <DevicePageHeader
        title={device.friendlyName}
        description={`${device.hostname} · ${device.deviceId}`}
        loading={loading}
        onRefresh={() => void refresh("manual")}
      />
      <DeviceEngineAttention device={device} onRecovered={() => refresh("manual", true)} />
      <nav className="device-tabs" aria-label="Device sections">
        {deviceTabs.map((tab) => {
          const tabEndpoint = tab === "overview"
            ? undefined
            : device.endpoints.find((candidate) => candidate.role === tab);
          const Icon = tab === "developer"
            ? Laptop
            : tab === "intake"
              ? Server
              : undefined;
          return (
            <Link
              key={tab}
              className={activeTab === tab ? "active" : ""}
              to={deviceDetailPath(device.deviceId, tab)}
              aria-current={activeTab === tab ? "page" : undefined}
            >
              {Icon && <Icon size={16} aria-hidden="true" />}
              <span>{tab === "overview" ? "Overview" : tab === "developer" ? "Developer" : tab === "runs" ? "Runs" : "Intake"}</span>
              {tab !== "overview" && tab !== "runs" && (
                <HealthIndicator
                  state={tabEndpoint?.healthState ?? "not-installed"}
                  label={tab === "developer" ? "Developer health" : "Intake health"}
                />
              )}
            </Link>
          );
        })}
      </nav>
      <section className="device-tab-panel" aria-live="polite">
        {activeTab === "overview" ? (
          <DeviceOverviewPanel
            device={device}
            onChange={() => refresh("manual")}
            onAddRole={setPairingTarget}
            onFlash={flash}
          />
        ) : activeTab === "runs" ? (
          device.endpoints.find((candidate) => candidate.role === "developer")
            ? <ScopedRuns key={device.deviceId} developerId={device.endpoints.find((candidate) => candidate.role === "developer")!.endpointId} />
            : <EmptyState title="No Developer service" detail="Runs belong to this Device's Developer endpoint." />
        ) : (
          <DeviceAgentPanel
            role={activeTab}
            endpoint={endpoint}
            agent={agent}
            observed={observed}
            policy={policy}
            sources={(configuration?.configuration.monitorSources ?? [])
              .filter((source) => agent
                && source.monitorAgentIds.includes(agent.id))}
            onAction={setConfirm}
            onAddRole={() => setPairingTarget(device)}
            onConfigure={() => navigate(deviceConfigurationPath(
              device.deviceId,
              activeTab === "intake" ? "intake" : "developer",
            ))}
            onFlash={flash}
            onRecovered={() => refresh("manual", true)}
          />
        )}
      </section>
      <PairingKeyDialog
        open={Boolean(pairingTarget)}
        targetDevice={pairingTarget}
        onClose={() => setPairingTarget(undefined)}
      />
      <AgentStatusDialog
        value={confirm}
        onClose={() => setConfirm(undefined)}
        onComplete={() => {
          setConfirm(undefined);
          void refresh();
        }}
      />
      {notice && <Toast>{notice}</Toast>}
    </>
  );
}

function DevicePageHeader({
  title,
  description,
  loading,
  onRefresh,
}: {
  title: string;
  description: string;
  loading?: boolean;
  onRefresh?(): void;
}) {
  return (
    <ScreenHeader title={title} description={description}>
      <Link
        className="button secondary compact-on-mobile"
        to="/devices"
        aria-label="All Devices"
      >
        <ArrowLeft size={16} aria-hidden="true" />
        <span>All Devices</span>
      </Link>
      {onRefresh && (
        <Tooltip content="Refresh Device" placement="bottom">
          <button
            className="icon-button"
            aria-label="Refresh Device"
            disabled={loading}
            onClick={onRefresh}
          >
            <RefreshCw size={17} aria-hidden="true" />
          </button>
        </Tooltip>
      )}
    </ScreenHeader>
  );
}

function LocalDevicePanel({
  device,
  onFlash,
  onRefresh,
}: {
  device: NonNullable<
    NonNullable<ReturnType<typeof useSystem>["health"]>["device"]
  >;
  onFlash(message: string): void;
  onRefresh(): Promise<void>;
}) {
  return (
    <section className="agent-detail-panel">
      <div className="drawer-status">
        <StateBadge state={device.status} />
        <span>{device.worker.writeMode === "live"
          ? "Live provider writes enabled"
          : "Dry-run protection enabled"}</span>
      </div>
      <dl className="metadata">
        <div><dt>Codex</dt><dd>{device.codex.authenticated ? "Authenticated" : "Needs login"}</dd></div>
        <div><dt>Automation</dt><dd>{device.worker.writeMode}</dd></div>
        <div><dt>Active job</dt><dd>{device.worker.activeJob ?? "Idle"}</dd></div>
        <div><dt>Eligible repositories</dt><dd>{device.worker.eligibleRepositories} / {device.worker.repositoryPolicies}</dd></div>
        <div><dt>Last run</dt><dd>{formatDate(device.worker.lastRunAt)}</dd></div>
        <div><dt>Last failure</dt><dd>{device.worker.lastFailure ?? "None"}</dd></div>
      </dl>
      {device.engineAccounts && (
        <EngineAccountsPanel
          reports={[device.engineAccounts]}
          onRefresh={async () => {
            const result = await refreshCodexAuth();
            onFlash(result.authenticated
              ? "Codex account refreshed"
              : result.detail);
            await onRefresh();
          }}
        />
      )}
    </section>
  );
}

function AgentStatusDialog({
  value,
  onClose,
  onComplete,
}: {
  value?: {
    agent: AgentInventory;
    status: "active" | "revoked";
  };
  onClose(): void;
  onComplete(): void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  if (!value) return null;
  const activate = value.status === "active";
  const submit = async () => {
    setBusy(true);
    try {
      await setAgentStatus(value.agent.id, value.status);
      setError(undefined);
      onComplete();
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Agent update failed");
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog
      open
      title={activate ? "Activate agent?" : "Revoke agent?"}
      description={activate
        ? "Activation allows this Device to receive tenant commands."
        : "Revocation immediately denies new sessions and commands."}
      onClose={onClose}
    >
      {error && <div className="callout warning"><p>{error}</p></div>}
      <div className="dialog-actions">
        <button className="button secondary" onClick={onClose}>Cancel</button>
        <button
          className={`button ${activate ? "primary" : "danger"}`}
          disabled={busy}
          onClick={() => void submit()}
        >
          {activate ? "Activate" : "Revoke"}
        </button>
      </div>
    </Dialog>
  );
}

function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}
