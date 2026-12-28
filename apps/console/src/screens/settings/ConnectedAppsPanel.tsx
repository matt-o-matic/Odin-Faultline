import { PlugZap } from "lucide-react";
import { useEffect, useState } from "react";
import { fetchConnectedApps, revokeConnectedApp, type ConnectedApp, type ConnectedAppsResponse } from "../../api-connected-apps.js";
import { Dialog } from "../../components/Dialog.js";
import { EmptyState, formatDate, ListSkeleton, StateBadge } from "../../components/ui.js";

const revocationLabels: Record<string, string> = {
  user: "revoked by its member",
  administrator: "revoked by an administrator",
  "code-replayed": "revoked after a reused sign-in code",
  "refresh-replayed": "revoked after a reused refresh token",
  "membership-disabled": "ended when the membership was disabled",
  "membership-changed": "ended when the member's roles changed",
  "upstream-revoked": "ended by the identity provider",
};

/**
 * Apps such as ChatGPT connected to Faultline over MCP. Each member sees and
 * revokes their own; membership administrators can view and revoke everyone's.
 */
export function ConnectedAppsPanel() {
  const [scope, setScope] = useState<"mine" | "all">("mine");
  const [data, setData] = useState<ConnectedAppsResponse>();
  const [error, setError] = useState<string>();
  const [pending, setPending] = useState<ConnectedApp>();
  const [busy, setBusy] = useState(false);
  const load = (selected = scope) => fetchConnectedApps(selected)
    .then((value) => { setData(value); setError(undefined); })
    .catch((caught: Error) => setError(caught.message));
  useEffect(() => { void load(scope); }, [scope]);
  const revoke = async () => {
    if (!pending) return;
    setBusy(true);
    try {
      await revokeConnectedApp(pending.grantId);
      setPending(undefined);
      await load();
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "The app could not be revoked.");
    } finally {
      setBusy(false);
    }
  };
  return <section className="settings-section connected-apps">
    <div className="settings-copy"><span className="settings-icon"><PlugZap size={18} /></span><div>
      <h2>Connected apps</h2>
      <p>Assistants you approved to act in Faultline as you. They never exceed your current role, expire after 30 days, and stop working if your membership is disabled or your roles change.</p>
    </div></div>
    {data?.canManageAll && <div className="segmented" aria-label="Connected apps shown">
      {(["mine", "all"] as const).map((value) => <button key={value} className={scope === value ? "active" : ""} aria-pressed={scope === value} onClick={() => setScope(value)}>{value === "mine" ? "Mine" : "Everyone"}</button>)}
    </div>}
    {error ? <EmptyState error title="Connected apps unavailable" detail={error} onRetry={() => void load()} />
      : !data ? <ListSkeleton />
        : !data.grants.length ? <EmptyState title="No connected apps" detail="Connect an MCP client such as ChatGPT to this Hub's /mcp address, sign in, and approve it here in Faultline." />
          : <div className="data-list azure-list">
            {data.grants.map((grant) => <div className="data-row azure-row connected-app-row" key={grant.grantId}>
              <div className="email-item-copy">
                <strong>{grant.clientName ?? grant.clientHost}</strong>
                <small>{grant.clientHost} · {grant.scopes.join(", ")}{data.scope === "all" ? ` · ${grant.displayName}` : ""}</small>
                <small>Approved {formatDate(grant.createdAt)} · {grant.lastUsedAt ? `last used ${formatDate(grant.lastUsedAt)}` : "not used yet"} · {grant.status === "active" ? `expires ${formatDate(grant.expiresAt)}` : grant.revocationReason ? revocationLabels[grant.revocationReason] ?? "revoked" : "expired"}</small>
              </div>
              <div className="azure-row-state"><StateBadge state={grant.status} /></div>
              <div className="email-account-actions">
                {grant.status === "active" && <button type="button" className="button secondary danger" onClick={() => setPending(grant)} aria-label={`Revoke ${grant.clientName ?? grant.clientHost}`}>Revoke</button>}
              </div>
            </div>)}
          </div>}
    {pending && <Dialog open title="Revoke connected app?" description={`${pending.clientName ?? pending.clientHost} loses access immediately. Reconnecting needs a new approval.`} onClose={() => { if (!busy) setPending(undefined); }}>
      <div className="dialog-actions">
        <button className="button secondary" disabled={busy} onClick={() => setPending(undefined)}>Cancel</button>
        <button className="button danger" disabled={busy} onClick={() => void revoke()}>{busy ? "Revoking…" : "Revoke"}</button>
      </div>
    </Dialog>}
  </section>;
}
