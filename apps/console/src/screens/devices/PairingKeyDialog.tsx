import type {
  DeviceInstallerArtifact,
  DeviceRole,
  EnrollmentTransactionSummary,
  PairingKeyCreateResponse,
  PairingKeySummary,
} from "@faultline/contracts";
import {
  Check,
  Clipboard,
  Download,
  Eye,
  KeyRound,
  RefreshCw,
  ShieldCheck,
  ShieldX,
} from "lucide-react";
import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { deviceDetailPath } from "./device-navigation.js";
import {
  createPairingKey,
  fetchDeviceReleases,
  fetchEnrollmentTransactions,
  fetchPairingKeys,
  revealPairingKey,
  revokePairingKey,
  type DeviceWithEndpoints,
} from "../../api.js";
import { Dialog } from "../../components/Dialog.js";
import { Tooltip } from "../../components/overlays.js";
import { formatDate, StateBadge } from "../../components/ui.js";

export function PairingKeyDialog({ open, onClose, targetDevice }: {
  open: boolean;
  onClose(): void;
  targetDevice?: DeviceWithEndpoints;
}) {
  const [platform, setPlatform] = useState<"windows" | "macos" | "linux">(detectedPlatform);
  const [architecture, setArchitecture] = useState<"x64" | "arm64">("x64");
  const [releases, setReleases] = useState<DeviceInstallerArtifact[]>([]);
  const [roles, setRoles] = useState<DeviceRole[]>(["developer"]);
  const [reason, setReason] = useState("");
  const [keys, setKeys] = useState<PairingKeySummary[]>([]);
  const [transactions, setTransactions] = useState<EnrollmentTransactionSummary[]>([]);
  const [secret, setSecret] = useState<PairingKeyCreateResponse>();
  const [copied, setCopied] = useState(false);
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(false);
  const [releaseLoading, setReleaseLoading] = useState(false);
  const [error, setError] = useState<string>();

  const load = async () => {
    setLoading(true);
    try {
      const [pairingKeys, enrollments] = await Promise.all([
        fetchPairingKeys(),
        fetchEnrollmentTransactions(),
      ]);
      setKeys(pairingKeys);
      setTransactions(enrollments.items);
      setError(undefined);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Pairing keys could not be loaded");
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    if (!open) return;
    const installed = new Set(
      targetDevice?.endpoints.map((endpoint) => endpoint.role) ?? [],
    );
    setRoles(targetDevice
      ? (["developer", "intake"] as DeviceRole[]).filter((role) =>
          !installed.has(role))
      : ["developer"]);
    setSecret(undefined);
    setCopied(false);
    setError(undefined);
    setPlatform(detectedPlatform());
    setReleaseLoading(true);
    void Promise.all([fetchDeviceReleases(), detectedArchitecture()])
      .then(([catalog, detected]) => {
        setReleases(catalog.releases);
        setArchitecture(detected);
      })
      .catch((caught: Error) => setError(caught.message))
      .finally(() => setReleaseLoading(false));
    void load();
  }, [open, targetDevice]);
  const selectedRelease = releases.find((release) =>
    release.platform === platform && release.architecture === architecture);
  const visibleKeys = keys
    .filter((key) => !targetDevice
      || key.existingDeviceId === targetDevice.deviceId)
    .slice(0, 10);

  const toggleRole = (role: DeviceRole) => {
    setRoles((current) => current.includes(role)
      ? current.length === 1 ? current : current.filter((value) => value !== role)
      : [...current, role]);
  };
  const create = async () => {
    setBusy(true);
    setError(undefined);
    try {
      const created = await createPairingKey({
        roles,
        ...(targetDevice ? { existingDeviceId: targetDevice.deviceId } : {}),
        ...(reason.trim() ? { reason: reason.trim() } : {}),
      });
      setSecret(created);
      setReason("");
      await load();
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Pairing key could not be created");
    } finally {
      setBusy(false);
    }
  };
  const reveal = async (pairingKeyId: string) => {
    setBusy(true);
    setError(undefined);
    try {
      setSecret(await revealPairingKey(pairingKeyId));
      setCopied(false);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Pairing key cannot be displayed");
    } finally {
      setBusy(false);
    }
  };
  const revoke = async (pairingKeyId: string) => {
    setBusy(true);
    setError(undefined);
    try {
      await revokePairingKey(pairingKeyId);
      if (secret?.pairingKeyId === pairingKeyId) setSecret(undefined);
      await load();
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Pairing key could not be revoked");
    } finally {
      setBusy(false);
    }
  };
  const copy = async () => {
    if (!secret) return;
    await navigator.clipboard.writeText(secret.secret);
    setCopied(true);
  };

  return (
    <Dialog
      open={open}
      title={targetDevice ? `Add a service to ${targetDevice.friendlyName}` : "Install a Device"}
      onClose={onClose}
    >
      {!targetDevice && <section className="detail-section">
        <h3>1. Download the signed installer</h3>
        <div className="installer-selector">
          <label className="dialog-field">
            Platform
            <select value={platform} onChange={(event) => setPlatform(event.target.value as typeof platform)}>
              <option value="windows">Windows</option>
              <option value="macos">macOS</option>
              <option value="linux">Linux</option>
            </select>
          </label>
          <label className="dialog-field">
            Architecture
            <select value={architecture} onChange={(event) => setArchitecture(event.target.value as typeof architecture)}>
              <option value="x64">x64</option>
              <option value="arm64">ARM64</option>
            </select>
          </label>
        </div>
        {releaseLoading ? null : selectedRelease ? (
          <div className="release-download">
            <span className="release-download__detail">
              <ShieldCheck size={18} aria-hidden="true" />
              <span><strong>Faultline {selectedRelease.version}</strong><small>{formatBytes(selectedRelease.size)} · SHA-256 {selectedRelease.sha256.slice(0, 12)}…</small></span>
            </span>
            <a className="button primary" href={selectedRelease.downloadPath} download={selectedRelease.filename}>
              <Download size={16} aria-hidden="true" />Download
            </a>
          </div>
        ) : (
          <div className="callout warning">
            <p>No signed {platformLabel(platform)} {architectureLabel(architecture)} installer is published on this Hub yet.</p>
          </div>
        )}
      </section>}

      <section className="detail-section">
        <h3>{targetDevice ? "Create a 24-hour add-service key" : "2. Create a 24-hour pairing key"}</h3>
        {targetDevice ? (
          <div className="callout neutral">
            <p>
              This key authorizes {formatRoles(roles)} only for{" "}
              <strong>{targetDevice.friendlyName}</strong>. The installer must
              prove that Device's existing identity before it can reserve the key.
            </p>
          </div>
        ) : <div className="choice-stack">
          <label className="binding-choice">
            <input type="checkbox" checked={roles.includes("developer")} onChange={() => toggleRole("developer")} />
            <span><strong>Developer</strong><small>Runs one investigation at a time by default using locally linked engine and provider accounts.</small></span>
          </label>
          <label className="binding-choice">
            <input type="checkbox" checked={roles.includes("intake")} onChange={() => toggleRole("intake")} />
            <span><strong>Intake</strong><small>Collects PM2, explicit flat-file, and Azure Application Insights telemetry.</small></span>
          </label>
        </div>}
        <label className="dialog-field pairing-reason">
          Reason (optional)
          <input value={reason} maxLength={1_000} onChange={(event) => setReason(event.target.value)} placeholder="Production workstation" />
        </label>
        <button className="button primary" disabled={busy || roles.length === 0} onClick={() => void create()}>
          <KeyRound size={16} aria-hidden="true" />Create pairing key
        </button>
      </section>

      {secret && (
        <section className="detail-section secret-result" aria-live="polite">
          <h3>Pairing key</h3>
          <div className="callout success">
            <p>Valid until {formatDate(secret.expiresAt)} for {formatRoles(secret.roles)}. It may be displayed again until it is consumed, revoked, or expires.</p>
          </div>
          <div className="secret-token">
            <code>{secret.secret}</code>
            <Tooltip content={copied ? "Copied" : "Copy key"}><button className="icon-button" aria-label="Copy pairing key" onClick={() => void copy()}>
              {copied ? <Check size={16} /> : <Clipboard size={16} />}
            </button></Tooltip>
          </div>
        </section>
      )}

      <section className="detail-section">
        <header className="section-heading">
          <h3>Recent keys</h3>
          <Tooltip content="Refresh keys and setup progress"><button className="icon-button" aria-label="Refresh pairing keys and setup progress" disabled={loading} onClick={() => void load()}>
            <RefreshCw size={16} aria-hidden="true" />
          </button></Tooltip>
        </header>
        {loading && visibleKeys.length === 0 ? null : visibleKeys.length === 0 ? (
          <p className="prose">{targetDevice ? "No add-service keys have been created for this Device." : "No pairing keys have been created for this tenant."}</p>
        ) : (
          <div className="pairing-key-list">
            {visibleKeys.map((key) => {
              const transaction = transactions.find((candidate) =>
                candidate.pairingKeyId === key.pairingKeyId);
              return (
              <article key={key.pairingKeyId}>
                <span>
                  <strong>{formatRoles(key.roles)}</strong>
                  <small>{formatDate(key.expiresAt)} · {key.reason || key.pairingKeyId}</small>
                </span>
                <StateBadge state={key.status} />
                <span className="inline-actions">
                  {key.status === "consumed" && transaction?.completedDeviceId && <Link className="button secondary" to={deviceDetailPath(transaction.completedDeviceId, key.roles.includes("developer") ? "developer" : "intake")} onClick={onClose}>Open Device status</Link>}
                  {(key.status === "available" || key.status === "reserved") && (
                    <Tooltip content="Show key"><button className="icon-button" aria-label={`Show ${formatRoles(key.roles)} pairing key`} disabled={busy} onClick={() => void reveal(key.pairingKeyId)}>
                      <Eye size={16} aria-hidden="true" />
                    </button></Tooltip>
                  )}
                  {(key.status === "available" || key.status === "reserved") && (
                    <Tooltip content="Revoke key"><button className="icon-button" aria-label={`Revoke ${formatRoles(key.roles)} pairing key`} disabled={busy} onClick={() => void revoke(key.pairingKeyId)}>
                      <ShieldX size={16} aria-hidden="true" />
                    </button></Tooltip>
                  )}
                </span>
                {transaction && (
                  <div className="pairing-progress">
                    <span>
                      <strong>{transaction.proposedFriendlyName}</strong>
                      <small>{completedStepCount(transaction)} of {expectedStepCount(transaction)} setup steps · {transaction.hostname}</small>
                    </span>
                    <StateBadge state={transaction.state} />
                    <progress
                      max={expectedStepCount(transaction)}
                      value={completedStepCount(transaction)}
                      aria-label={`${completedStepCount(transaction)} of ${expectedStepCount(transaction)} setup steps completed`}
                    />
                  </div>
                )}
              </article>
              );
            })}
          </div>
        )}
      </section>
      {error && <p className="form-error" role="alert">{error}</p>}
      <div className="dialog-actions">
        <button className="button secondary" onClick={onClose}>Close</button>
      </div>
    </Dialog>
  );
}

function formatRoles(roles: DeviceRole[]): string {
  if (roles.length === 2) return "Developer + Intake";
  return roles[0] === "developer" ? "Developer" : "Intake";
}

function detectedPlatform(): "windows" | "macos" | "linux" {
  const agent = navigator.userAgent.toLowerCase();
  if (agent.includes("windows")) return "windows";
  if (agent.includes("mac") || agent.includes("iphone") || agent.includes("ipad")) return "macos";
  return "linux";
}

async function detectedArchitecture(): Promise<"x64" | "arm64"> {
  const userAgentData = (navigator as Navigator & {
    userAgentData?: {
      getHighEntropyValues?(hints: string[]): Promise<{ architecture?: string }>;
    };
  }).userAgentData;
  const architecture = await userAgentData?.getHighEntropyValues?.(["architecture"])
    .then((value) => value.architecture?.toLowerCase())
    .catch(() => undefined);
  if (architecture?.includes("arm")) return "arm64";
  return /(?:arm64|aarch64)/i.test(navigator.userAgent) ? "arm64" : "x64";
}

function platformLabel(platform: "windows" | "macos" | "linux"): string {
  return platform === "macos" ? "macOS" : `${platform[0]!.toUpperCase()}${platform.slice(1)}`;
}

function architectureLabel(architecture: "x64" | "arm64"): string {
  return architecture === "arm64" ? "ARM64" : "x64";
}

function formatBytes(bytes: number): string {
  if (bytes < 1024 * 1024) return `${Math.ceil(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function expectedStepCount(transaction: EnrollmentTransactionSummary): number {
  return 3 + transaction.requestedRoles.length;
}

function completedStepCount(transaction: EnrollmentTransactionSummary): number {
  return transaction.steps.filter((step) => step.state === "succeeded").length;
}
