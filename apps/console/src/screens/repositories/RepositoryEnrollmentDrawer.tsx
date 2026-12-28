import type { GitHubRepositorySummary } from "@faultline/contracts";
import { ArrowLeft, ExternalLink, FolderGit2, Info, Link2 } from "lucide-react";
import { Link } from "react-router-dom";
import { Tooltip } from "../../components/overlays.js";
import { StateBadge } from "../../components/ui.js";
import type { RepositoryStationStatus } from "./provider-authentication.js";

interface RepositoryEnrollmentDrawerProps {
  repository: GitHubRepositorySummary;
  stationStatuses: RepositoryStationStatus[];
  selectedStation?: RepositoryStationStatus;
  selectedStationId: string;
  defaultBranch: string;
  trackerAdapter: "github" | "jira" | "azure-devops";
  trackerProjectKey: string;
  providersReady: boolean;
  saving: boolean;
  error?: string;
  verificationCommandError?: string;
  onClose(): void;
  onSelectStation(stationId: string): void;
  onDefaultBranchChange(value: string): void;
  onTrackerAdapterChange(adapter: "github" | "jira" | "azure-devops"): void;
  onTrackerProjectKeyChange(value: string): void;
  onSave(): void;
}

export function RepositoryEnrollmentDrawer({
  repository,
  stationStatuses,
  selectedStation,
  selectedStationId,
  defaultBranch,
  trackerAdapter,
  trackerProjectKey,
  providersReady,
  saving,
  error,
  verificationCommandError,
  onClose,
  onSelectStation,
  onDefaultBranchChange,
  onTrackerAdapterChange,
  onTrackerProjectKeyChange,
  onSave,
}: RepositoryEnrollmentDrawerProps) {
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
            disabled={
              saving
              || !providersReady
              || !selectedStationId
              || Boolean(verificationCommandError)
            }
            onClick={onSave}
          >
            <Link2 size={16} />
            Assign repository
          </button>
          <a
            className="button secondary"
            href={repository.url}
            target="_blank"
            rel="noreferrer"
          >
            <ExternalLink size={16} /> GitHub
          </a>
        </div>
      </header>
      <div className="drawer-status">
        <StateBadge state="available" />
        <span>
          {repository.isPrivate ? "Private" : "Public"}
          {" · "}
          {repository.viewerPermission.toLowerCase()} access
        </span>
      </div>

      <Link className="button secondary" to="/settings?tab=integrations">Manage provider registrations</Link>
      <section className="detail-section repository-enrollment-section">
        <div className="section-heading">
          <h3>Developer device</h3>
          <Tooltip content="Faultline searches this device's configured source folders for an existing Git checkout before offering to clone.">
            <button
              className="field-help"
              type="button"
              aria-label="About checkout discovery"
            >
              <Info size={16} />
            </button>
          </Tooltip>
        </div>
        <div className="field-grid single">
          <label>
            Device
            <select
              aria-label="Developer device"
              value={selectedStationId}
              onChange={(event) => onSelectStation(event.target.value)}
            >
              {stationStatuses.map((station) => (
                <option key={station.id} value={station.id}>
                  {station.label}{station.connected ? "" : " (offline)"}
                </option>
              ))}
            </select>
          </label>
        </div>
        <div className="checkout-summary repository-enrollment-checkout">
          <span className={`source-glyph ${selectedStation?.connected ? "online" : "idle"}`}>
            <FolderGit2 size={16} />
          </span>
          <div>
            <strong>
              {selectedStation?.connected
                ? "Ready to check this device"
                : "Device is offline"}
            </strong>
            <small>
              {(selectedStation?.sourceFolders.length ?? 0) > 0
                ? selectedStation!.sourceFolders.join(" · ")
                : "No source folders are configured for this device."}
            </small>
          </div>
        </div>
        <div className="field-grid single">
          <label>
            Default branch
            <input
              value={defaultBranch}
              onChange={(event) => onDefaultBranchChange(event.target.value)}
            />
          </label>
        </div>
      </section>

      <section className="detail-section repository-enrollment-section">
        <h3>Issue tracker</h3>
        <div className="field-grid single">
          <label>
            Tracker
            <select
              value={trackerAdapter}
              onChange={(event) => onTrackerAdapterChange(
                event.target.value as "github" | "jira" | "azure-devops",
              )}
            >
              <option value="github">GitHub Issues</option>
              <option value="jira">Jira</option>
              <option value="azure-devops">Azure DevOps</option>
            </select>
          </label>
          {trackerAdapter !== "github" && (
            <label>
              {trackerAdapter === "jira" ? "Jira project key" : "Azure DevOps project"}
              <input
                value={trackerProjectKey}
                onChange={(event) =>
                  onTrackerProjectKeyChange(event.target.value)}
              />
            </label>
          )}
        </div>
      </section>

      {!providersReady && (
        <p className="form-error" role="alert">
          Enable the required provider registration before enrolling this repository.
        </p>
      )}
      {error && <p className="form-error" role="alert">{error}</p>}
    </main>
  );
}
