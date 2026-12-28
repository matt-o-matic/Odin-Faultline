import { portalRolesAllow, type AgentInventory } from "@faultline/contracts";
import { useEffect, useRef, useState } from "react";
import { fetchAgents } from "../api.js";
import { useAuth } from "../auth.js";
import { encryptT3Token, runT3Command, tokenSession, T3RecoveryError, type T3TokenSession } from "../t3-recovery.js";

export function T3RecoveryPanel({ agentId, displayName, onRecovered }: {
  agentId: string;
  displayName: string;
  onRecovered(): Promise<void> | void;
}) {
  const { auth } = useAuth();
  const allowed = auth.state === "authenticated" && portalRolesAllow(
    auth.user.roles ?? (auth.method === "local" ? ["tenant-admin"] : []), ["commands:create"],
  );
  const [agent, setAgent] = useState<AgentInventory>();
  const [loaded, setLoaded] = useState(false);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<string>();
  const [error, setError] = useState<string>();
  const [session, setSession] = useState<T3TokenSession>();
  const [token, setToken] = useState("");
  const active = useRef<AbortController | undefined>(undefined);
  useEffect(() => {
    let cancelled = false;
    void fetchAgents().then((inventory) => {
      if (!cancelled) { setAgent(inventory.agents.find((item) => item.id === agentId)); setLoaded(true); }
    }).catch(() => { if (!cancelled) { setError("Unable to load Device capabilities. Reopen recovery to try again."); setLoaded(true); } });
    return () => { cancelled = true; active.current?.abort(); active.current = undefined; };
  }, [agentId]);
  const supported = agent?.capabilities.some((item) => item.id === "engine.t3.auth-recovery" && item.version === 1);
  const enabled = allowed && supported && agent?.status === "active";
  const perform = async (action: "reconnect" | "verify" | "prepare" | "submit") => {
    if (!enabled || active.current) return;
    const controller = new AbortController();
    active.current = controller;
    setBusy(true);
    setError(undefined);
    setStatus(undefined);
    let verified = false;
    try {
      const data = action === "submit" && session
        ? await encryptT3Token(agentId, session, token)
        : {};
      if (action === "submit") { setToken(""); setSession(undefined); }
      controller.signal.throwIfAborted();
      const command = await runT3Command(agentId, {
        type: `developer.engine.auth.${action}`, data,
      } as Parameters<typeof runT3Command>[1], controller.signal, () => undefined);
      if (action === "prepare") {
        setSession(tokenSession(command.result));
        setStatus("Ready for your access token.");
      } else {
        verified = true;
        await onRecovered();
        controller.signal.throwIfAborted();
        const inventory = await fetchAgents();
        controller.signal.throwIfAborted();
        const observed = inventory.observedStates.find((item) => item.agentId === agentId);
        const catalogs = observed?.engineRouting?.catalogs ?? [];
        const hasModels = catalogs.some((catalog) => catalog.adapterId === "t3" && catalog.availability === "available" && catalog.models.some((model) => model.available));
        setStatus(hasModels ? "T3 connected. Device status and models refreshed." : "T3 authenticated. No models are available yet. Check the T3 provider configuration.");
      }
    } catch (caught) {
      if (controller.signal.aborted || (caught instanceof Error && caught.name === "AbortError")) return;
      setToken("");
      setSession(undefined);
      setStatus(undefined);
      setError(verified
        ? "T3 authenticated, but the page could not refresh. Refresh Devices or reopen the launch dialog."
        : caught instanceof T3RecoveryError
          ? caught.message
        : caught instanceof DOMException && caught.name === "TimeoutError"
        ? "The Device did not finish within three minutes. Check its connection, then verify again."
        : "T3 recovery did not complete. Check that T3 is running and the token is valid, then verify again.");
    } finally {
      active.current = undefined; setBusy(false);
    }
  };
  return <section className="t3-recovery-panel" aria-label={`Reconnect T3 on ${displayName}`}>
    <p>Restore Faultline's connection to T3 on {displayName}.</p>
    {loaded && agent && !supported && <div className="callout warning"><p>Agent upgrade needed. This Device does not support T3 recovery from the portal yet.</p></div>}
    {loaded && !agent && !error && <p>This Device's Developer agent is no longer available. Refresh Devices to check its enrollment.</p>}
    {loaded && agent && agent.status !== "active" && <div className="callout warning"><p>This agent is not active. Activate it before reconnecting T3.</p></div>}
    {agent?.healthState === "offline" && <div className="callout warning"><p>This Device is offline. Verification will wait for it to reconnect.</p></div>}
    {!allowed && <p>You need command permission to reconnect this Device. Ask an operator or administrator.</p>}
    {enabled && <>
      <div className="dialog-actions">
        <button className="button primary" disabled={busy} onClick={() => void perform("reconnect")}>Reconnect automatically</button>
        <button className="button secondary" disabled={busy} onClick={() => void perform("verify")}>Verify connection</button>
        <button className="button secondary" disabled={busy} onClick={() => void perform("prepare")}>Enter access token</button>
      </div>
      {session && <form onSubmit={(event) => { event.preventDefault(); void perform("submit"); }}>
        <label className="dialog-field">T3 access token
          <input type="password" autoComplete="off" spellCheck={false} value={token} maxLength={4096}
            disabled={busy} onChange={(event) => setToken(event.target.value)} />
        </label>
        <p>The token is encrypted for this Device before it leaves your browser.</p>
        <div className="dialog-actions"><button className="button primary" disabled={busy || !token.trim()}>Verify and save</button></div>
      </form>}
    </>}
    {status && <p role="status">{status}</p>}
    {error && <div className="callout warning" role="alert"><p>{error}</p></div>}
  </section>;
}
