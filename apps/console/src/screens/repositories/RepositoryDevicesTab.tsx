import type {
  RepositoryCatalogResponse,
  RepositoryCheckoutState,
  StationPolicy,
} from "@faultline/contracts";
import { FolderGit2, Server } from "lucide-react";
import type { ReactNode } from "react";
import { BindingChoice } from "./BindingChoice.js";
import { providerReadinessLabel } from "./provider-authentication.js";
import { toggle } from "./repository-associations.js";
import { checkoutPhrase, DeviceLink } from "./RepositoryOverview.js";

type StationStatus = NonNullable<RepositoryCatalogResponse["stations"]>[number];

export function RepositoryDevicesTab({
  repositorySlug, enrolled, stations, stationStatuses, selectedStationId, checkout, checkingCheckout,
  assignedToSelectedStation, eligibleStationIds, scmRegistrationId, trackerAdapter, trackerRegistrationId,
  heading, onSelectStation, onChooseClone, onEligibleStationIds,
}: {
  repositorySlug: string;
  enrolled: boolean;
  stations: StationPolicy[];
  stationStatuses: StationStatus[];
  selectedStationId: string;
  checkout?: RepositoryCheckoutState;
  checkingCheckout: boolean;
  assignedToSelectedStation: boolean;
  eligibleStationIds: string[];
  scmRegistrationId: string;
  trackerAdapter: string;
  trackerRegistrationId: string;
  heading: ReactNode;
  onSelectStation(stationId: string): void;
  onChooseClone(): void;
  onEligibleStationIds(ids: string[]): void;
}) {
  // Station policies exist for every active device, Intake included; only
  // Developer devices (the catalog's station statuses) can claim work.
  const developers = stations.filter((station) =>
    stationStatuses.some((status) => status.id === station.stationId));
  const selectedStation = stationStatuses.find((station) => station.id === selectedStationId);

  return <>
    <section className="detail-section repository-form-section">
      {heading}
      {developers.length
        ? <div className="binding-list choice-stack">
          {developers.map((station) => {
            const status = stationStatuses.find((candidate) => candidate.id === station.stationId);
            const checkoutStatus = status?.checkouts.find((candidate) => candidate.repositorySlug === repositorySlug)?.status;
            return <BindingChoice
              key={station.stationId}
              checked={eligibleStationIds.includes(station.stationId)}
              label={station.displayName}
              labelAccessory={<DeviceLink id={station.stationId} label={station.displayName} />}
              detail={[
                status?.connected ? "online" : "offline",
                checkoutPhrase(checkoutStatus, enrolled),
                `SCM ${providerReadinessLabel(status, "github", scmRegistrationId)}`,
                `tracker ${providerReadinessLabel(status, trackerAdapter, trackerRegistrationId)}`,
                `${station.maxConcurrentInvestigations} concurrent`,
                station.rolloutRing,
              ].join(" · ")}
              icon={<Server size={16} />}
              onChange={() => onEligibleStationIds(toggle(eligibleStationIds, station.stationId))}
            />;
          })}
        </div>
        : <p className="form-empty">
          No Developer device has a published station policy yet. Configure an enrolled
          Developer device from Devices.
        </p>}
    </section>

    <section className="detail-section repository-form-section">
      <h3>Checkout</h3>
      <div className="field-grid single">
        <label>
          Device
          <select aria-label="Developer device" value={selectedStationId}
            onChange={(event) => onSelectStation(event.target.value)}>
            {stationStatuses.map((station) => (
              <option key={station.id} value={station.id}>
                {station.label}{station.connected ? "" : " (offline)"}
              </option>
            ))}
          </select>
        </label>
      </div>
      <div className="checkout-summary">
        <span className={`source-glyph ${checkout?.status === "available" ? "online" : checkout?.status === "failed" ? "offline" : "idle"}`}>
          <FolderGit2 size={16} />
        </span>
        <div>
          <strong>
            {checkingCheckout ? "Checking selected device"
              : !assignedToSelectedStation ? "Not assigned to this station"
                : checkout?.status === "available" ? "Checkout ready"
                  : checkout?.status === "cloning" ? "Checkout cloning"
                    : checkout?.status === "failed" ? "Checkout needs attention"
                      : "Checkout required"}
          </strong>
          <small>
            {checkingCheckout
              ? "Looking for an existing checkout before offering to clone."
              : checkout?.detail
              ?? (assignedToSelectedStation
                ? checkout?.status === "available"
                  ? "The selected device reported a matching Git checkout."
                  : "The station will search its configured source folders after this repository is enrolled."
                : "Assign this repository to the selected station before choosing a clone destination.")}
          </small>
        </div>
      </div>
      {selectedStation && <div className="checkout-location">
        <span>{checkout?.path ? "Checked-out source" : "Configured source folders"}</span>
        <code>{checkout?.path ?? (selectedStation.sourceFolders.join(" · ") || "None configured")}</code>
      </div>}
      {enrolled && assignedToSelectedStation && checkout?.status !== "available" && checkout?.status !== "cloning" && (
        <button className="button secondary" onClick={onChooseClone}>
          <FolderGit2 size={16} />
          Choose clone destination
        </button>
      )}
    </section>
  </>;
}
