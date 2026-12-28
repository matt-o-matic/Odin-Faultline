import { useEffect, useState } from "react";
import type { RepositoryCatalogResponse } from "@faultline/contracts";
import { fetchRepositoryCatalog } from "../../api.js";
import { EmptyState } from "../../components/ui.js";
import { ProviderRegistrationsDialog } from "../repositories/ProviderRegistrationsDialog.js";

export function IntegrationsPanel() {
  const [catalog, setCatalog] = useState<RepositoryCatalogResponse>();
  const [error, setError] = useState<string>();
  const [open, setOpen] = useState(false);
  const load = () => fetchRepositoryCatalog().then((value) => { setCatalog(value); setError(undefined); }).catch((caught: Error) => setError(caught.message));
  useEffect(() => { void load(); }, []);
  return <section className="settings-section">
    <h2>Provider registrations</h2>
    {error ? <EmptyState error title="Integrations unavailable" detail={error} onRetry={() => void load()} /> : <>
      <p>Manage provider locations and scopes. Repository setup selects from these registrations.</p>
      <button className="button secondary" disabled={!catalog} onClick={() => setOpen(true)}>Manage providers</button>
    </>}
    {open && catalog && <ProviderRegistrationsDialog registrations={catalog.configuration.providerRegistrations} stations={catalog.stations ?? []} expectedRevisionId={catalog.desiredState.revisionId} onClose={() => setOpen(false)} onChanged={() => { void load(); }} />}
  </section>;
}
