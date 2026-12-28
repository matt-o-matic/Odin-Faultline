import type { ProviderRegistration } from "@faultline/contracts";
import { Info } from "lucide-react";
import { Tooltip } from "../../components/overlays.js";

export interface ProviderPairingProps {
  registrations: ProviderRegistration[];
  trackerAdapter: "github" | "jira" | "azure-devops";
  scmRegistrationId: string;
  trackerRegistrationId: string;
  trackerProjectKey: string;
  trackerCloseStatus: string;
  enabledGitHubRegistrations: ProviderRegistration[];
  enabledTrackerRegistrations: ProviderRegistration[];
  onTrackerAdapter(value: "github" | "jira" | "azure-devops"): void;
  onScmRegistrationId(value: string): void;
  onTrackerRegistrationId(value: string): void;
  onTrackerProjectKey(value: string): void;
  onTrackerCloseStatus(value: string): void;
}

export function ProviderPairing({
  registrations,
  trackerAdapter,
  scmRegistrationId,
  trackerRegistrationId,
  trackerProjectKey,
  trackerCloseStatus,
  enabledGitHubRegistrations,
  enabledTrackerRegistrations,
  onTrackerAdapter,
  onScmRegistrationId,
  onTrackerRegistrationId,
  onTrackerProjectKey,
  onTrackerCloseStatus,
}: ProviderPairingProps) {
  return (
    <section className="detail-section repository-form-section">
      <div className="section-heading">
        <h3>Source control and issue tracker</h3>
          <Tooltip content="GitHub provides source control. Issue tracking can use GitHub Issues, Jira, or a Hub-connected Azure DevOps account.">
          <button
            className="field-help"
            type="button"
            aria-label="About source control and issue tracker"
          >
            <Info size={16} />
          </button>
        </Tooltip>
      </div>
      {(!enabledGitHubRegistrations.length
        || !enabledTrackerRegistrations.length) && (
        <div className="callout warning">
          <p>
            Add or enable the required provider registrations before saving
            this repository.
          </p>
        </div>
      )}
      <div className="field-grid">
        <label>
          SCM provider
          <select
            value={scmRegistrationId}
            onChange={(event) => onScmRegistrationId(event.target.value)}
          >
            <option value="">Select a GitHub registration</option>
            {enabledGitHubRegistrations.map((provider) => (
              <option key={provider.id} value={provider.id}>
                {provider.label}
              </option>
            ))}
          </select>
        </label>
        <label>
          Tracker adapter
          <select
            value={trackerAdapter}
            onChange={(event) => {
              const adapter = event.target.value as "github" | "jira" | "azure-devops";
              const next = registrations.find(
                (provider) =>
                  provider.enabled && provider.adapterId === adapter,
              );
              onTrackerAdapter(adapter);
              onTrackerRegistrationId(next?.id ?? "");
              onTrackerProjectKey(
                adapter !== "github"
                  ? next?.organizationOrProject ?? ""
                  : "",
              );
            }}
          >
            <option value="github">GitHub Issues</option>
            <option value="jira">Jira</option>
            <option value="azure-devops">Azure DevOps</option>
          </select>
        </label>
        <label>
          Tracker registration
          <select
            value={trackerRegistrationId}
            onChange={(event) => {
              const id = event.target.value;
              const registration = registrations.find(
                (provider) => provider.id === id,
              );
              onTrackerRegistrationId(id);
              if (trackerAdapter !== "github") {
                onTrackerProjectKey(
                  registration?.organizationOrProject ?? "",
                );
              }
            }}
          >
            <option value="">Select a tracker registration</option>
            {enabledTrackerRegistrations.map((provider) => (
              <option key={provider.id} value={provider.id}>
                {provider.label}
              </option>
            ))}
          </select>
        </label>
        {trackerAdapter !== "github" && (
          <label>
            {trackerAdapter === "jira" ? "Jira project key" : "Azure DevOps project"}
            <input
              value={trackerProjectKey}
              onChange={(event) => onTrackerProjectKey(event.target.value)}
              placeholder="OPS"
            />
          </label>
        )}
        {trackerAdapter === "jira" && (
          <label htmlFor="repository-jira-close-status">
            <span>Jira status after merge <Tooltip content="Required to close linked Jira issues automatically. Use the exact name of a status in Jira’s Done category.">
              <button className="field-help" type="button" aria-label="About Jira status after merge"><Info size={16} /></button>
            </Tooltip></span>
            <input id="repository-jira-close-status" value={trackerCloseStatus} onChange={(event) => onTrackerCloseStatus(event.target.value)} placeholder="Done" />
          </label>
        )}
      </div>
    </section>
  );
}
