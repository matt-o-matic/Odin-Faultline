import type {
  ProviderRegistration,
  RepositoryCatalogResponse,
  RepositoryDesiredState,
} from "@faultline/contracts";
import { Plus, ShieldCheck } from "lucide-react";
import { useState } from "react";
import {
  removeProviderRegistration,
  saveProviderRegistration,
} from "../../api.js";
import { Dialog } from "../../components/Dialog.js";
import { BindingChoice } from "./BindingChoice.js";
import { providerRegistrationCoverage } from "./provider-authentication.js";

export function ProviderRegistrationsDialog({
  registrations,
  stations,
  expectedRevisionId,
  onClose,
  onChanged,
}: {
  registrations: ProviderRegistration[];
  stations: NonNullable<RepositoryCatalogResponse["stations"]>;
  expectedRevisionId: string;
  onClose(): void;
  onChanged(state: RepositoryDesiredState): void;
}) {
  const [editing, setEditing] = useState<ProviderRegistration | "new">();
  const [removeId, setRemoveId] = useState<string>();
  const [label, setLabel] = useState("");
  const [adapterId, setAdapterId] = useState<"github" | "jira">("github");
  const [baseUrl, setBaseUrl] = useState("");
  const [scope, setScope] = useState("");
  const [enabled, setEnabled] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();

  const begin = (value: ProviderRegistration | "new") => {
    setEditing(value);
    setRemoveId(undefined);
    setError(undefined);
    setLabel(value === "new" ? "" : value.label);
    setAdapterId(
      value === "new" || value.adapterId !== "jira" ? "github" : "jira",
    );
    setBaseUrl(value === "new" ? "" : value.baseUrl ?? "");
    setScope(value === "new" ? "" : value.organizationOrProject ?? "");
    setEnabled(value === "new" ? true : value.enabled);
  };

  const save = async () => {
    setBusy(true);
    setError(undefined);
    try {
      const state = await saveProviderRegistration(
        {
          ...(editing !== "new" && editing ? { id: editing.id } : {}),
          adapterId,
          label: label.trim(),
          ...(baseUrl.trim() ? { baseUrl: baseUrl.trim() } : {}),
          ...(scope.trim() ? { organizationOrProject: scope.trim() } : {}),
          enabled,
        },
        expectedRevisionId,
      );
      onChanged(state);
      setEditing(undefined);
    } catch (caught) {
      setError(
        caught instanceof Error
          ? caught.message
          : "Provider registration could not be saved",
      );
    } finally {
      setBusy(false);
    }
  };

  const remove = async (id: string) => {
    setBusy(true);
    setError(undefined);
    try {
      onChanged(await removeProviderRegistration(id, expectedRevisionId));
      setRemoveId(undefined);
    } catch (caught) {
      setError(
        caught instanceof Error
          ? caught.message
          : "Provider registration could not be removed",
      );
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog
      open
      title="Provider registrations"
      description="Register safe provider locations and scopes. Credentials remain in each developer station's local CLI."
      onClose={onClose}
    >
      {error && (
        <div className="callout warning"><p>{error}</p></div>
      )}
      {editing
        ? (
          <>
            <div className="field-grid">
              <label>
                Adapter
                <select
                  value={adapterId}
                  onChange={(event) => setAdapterId(
                    event.target.value as "github" | "jira",
                  )}
                >
                  <option value="github">GitHub</option>
                  <option value="jira">Jira</option>
                </select>
              </label>
              <label>
                Label
                <input
                  value={label}
                  onChange={(event) => setLabel(event.target.value)}
                  placeholder="Acme GitHub"
                />
              </label>
              <label>
                Base URL
                <input
                  value={baseUrl}
                  onChange={(event) => setBaseUrl(event.target.value)}
                  placeholder={
                    adapterId === "jira"
                      ? "https://acme.atlassian.net"
                      : "https://github.com"
                  }
                />
              </label>
              <label>
                Organization / project scope
                <input
                  value={scope}
                  onChange={(event) => setScope(event.target.value)}
                  placeholder={adapterId === "jira" ? "OPS" : "acme"}
                />
              </label>
            </div>
            <div className="binding-list">
              <BindingChoice
                checked={enabled}
                label="Enabled"
                detail="Disabled registrations remain configured but cannot receive new work."
                icon={<ShieldCheck size={16} />}
                onChange={() => setEnabled(!enabled)}
              />
            </div>
            <div className="dialog-actions">
              <button
                className="button secondary"
                onClick={() => setEditing(undefined)}
              >
                Back
              </button>
              <button
                className="button primary"
                disabled={
                  busy
                  || !label.trim()
                  || (adapterId === "jira" && !baseUrl.trim())
                }
                onClick={() => void save()}
              >
                Save provider
              </button>
            </div>
          </>
        )
        : (
          <ProviderList
            registrations={registrations}
            stations={stations}
            removeId={removeId}
            busy={busy}
            onBegin={begin}
            onRemoveId={setRemoveId}
            onRemove={remove}
            onClose={onClose}
          />
        )}
    </Dialog>
  );
}

function ProviderList({
  registrations,
  stations,
  removeId,
  busy,
  onBegin,
  onRemoveId,
  onRemove,
  onClose,
}: {
  registrations: ProviderRegistration[];
  stations: NonNullable<RepositoryCatalogResponse["stations"]>;
  removeId?: string;
  busy: boolean;
  onBegin(value: ProviderRegistration | "new"): void;
  onRemoveId(value: string | undefined): void;
  onRemove(id: string): Promise<void>;
  onClose(): void;
}) {
  return (
    <>
      <div className="provider-registration-list">
        {registrations.length === 0
          ? (
            <p className="form-empty">
              No provider registrations yet. Add the provider locations that
              repositories may use; credentials remain local to each station.
            </p>
          )
          : registrations.map((registration) => (
            <article key={registration.id}>
              <span>
                <strong>{registration.label}</strong>
                <small>
                  {registration.enabled ? "enabled" : "disabled"}
                  {" · "}
                  {registration.adapterId}
                  {" · "}
                  {registration.baseUrl ?? "provider default"}
                  {registration.organizationOrProject
                    ? ` · ${registration.organizationOrProject}`
                    : ""}
                </small>
                <ProviderReadiness
                  registration={registration}
                  stations={stations}
                />
              </span>
              {removeId === registration.id
                ? (
                  <span className="inline-actions">
                    <button
                      className="button danger"
                      disabled={busy}
                      onClick={() => void onRemove(registration.id)}
                    >
                      Confirm remove
                    </button>
                    <button
                      className="button secondary"
                      onClick={() => onRemoveId(undefined)}
                    >
                      Keep
                    </button>
                  </span>
                )
                : (
                  <span className="inline-actions">
                    <button
                      className="button secondary"
                      onClick={() => onBegin(registration)}
                    >
                      Edit
                    </button>
                    <button
                      className="button danger"
                      onClick={() => onRemoveId(registration.id)}
                    >
                      Remove
                    </button>
                  </span>
                )}
            </article>
          ))}
      </div>
      <div className="dialog-actions">
        <button className="button secondary" onClick={onClose}>
          Done
        </button>
        <button className="button primary" onClick={() => onBegin("new")}>
          <Plus size={15} />
          Add provider
        </button>
      </div>
    </>
  );
}

function ProviderReadiness({
  registration,
  stations,
}: {
  registration: ProviderRegistration;
  stations: NonNullable<RepositoryCatalogResponse["stations"]>;
}) {
  if (stations.length === 0) {
    return (
      <span className="provider-readiness unavailable">
        No active Developer stations
      </span>
    );
  }
  const { ready, details } = providerRegistrationCoverage(
    registration,
    stations,
  );
  return (
    <span
      className={`provider-readiness ${
        ready.length === stations.length ? "ready" : "attention"
      }`}
      title={details.join("\n")}
    >
      {ready.length} / {stations.length} stations authenticated
    </span>
  );
}
