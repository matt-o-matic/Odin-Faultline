import { Activity, ArrowRight, BadgeCheck, GitBranch, Info, LockKeyhole, Moon, RefreshCw, ShieldCheck, Sun, TriangleAlert } from "lucide-react";
import { FormEvent, type ReactNode, useState } from "react";
import { useAuth } from "../auth.js";
import { useTheme } from "../theme.js";
import { BrandLogo } from "./BrandLogo.js";
import { Tooltip } from "./overlays.js";

export function AuthScreen({ mode }: { mode: "setup" | "login" }) {
  const { auth, login, setup } = useAuth();
  const { resolved, toggle } = useTheme();
  const [displayName, setDisplayName] = useState("");
  const [password, setPassword] = useState("");
  const [confirmation, setConfirmation] = useState("");
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const oidc = mode === "login" && auth.state === "login" && auth.method === "oidc";

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (mode === "setup" && password !== confirmation) { setError("Passwords do not match"); return; }
    setBusy(true); setError(undefined);
    try { if (mode === "setup") await setup(displayName, password); else await login(password); }
    catch (caught) { setError(caught instanceof Error ? caught.message : "Authentication failed"); }
    finally { setBusy(false); }
  };

  return (
    <AuthLayout resolvedTheme={resolved} onToggleTheme={toggle}>
      <section className="auth-panel" aria-labelledby="auth-title">
        <span className="auth-icon">{mode === "setup" ? <ShieldCheck size={21} /> : <LockKeyhole size={21} />}</span>
        <h1 id="auth-title">{mode === "setup" ? "Create local administrator" : "Welcome back"}</h1>
        <p>{mode === "setup" ? "Secure this local Faultline environment." : oidc ? "Use your organization account to continue to Faultline." : "Sign in to this local Faultline environment."}</p>
        {oidc ? <a className="button primary auth-submit" href={`/api/v1/auth/oidc/start?returnTo=${encodeURIComponent(window.location.pathname)}`}>Continue to sign in<ArrowRight size={16} /></a> : <form onSubmit={(event) => void submit(event)}>
          {mode === "setup" && <label>Display name<input autoComplete="name" value={displayName} onChange={(event) => setDisplayName(event.target.value)} required minLength={2} maxLength={80} /></label>}
          <label>Password<input type="password" autoComplete={mode === "setup" ? "new-password" : "current-password"} value={password} onChange={(event) => setPassword(event.target.value)} required minLength={10} /></label>
          {mode === "setup" && <label>Confirm password<input type="password" autoComplete="new-password" value={confirmation} onChange={(event) => setConfirmation(event.target.value)} required minLength={10} /></label>}
          {error && <p className="form-error" role="alert">{error}</p>}
          <button className="button primary auth-submit" disabled={busy}>{mode === "setup" ? "Create administrator" : "Sign in"}</button>
        </form>}
        <div className="auth-assurance">
          <ShieldCheck size={16} aria-hidden="true" />
          <span>{oidc ? "Secure organization sign-in" : "Protected local session"}</span>
          <Tooltip content={oidc ? "Your password stays with your identity provider." : "Credentials remain on this machine."} placement="bottom"><button type="button" aria-label="About sign-in security"><Info size={15} /></button></Tooltip>
        </div>
      </section>
    </AuthLayout>
  );
}

export function AuthUnavailableScreen() {
  const { auth, retry } = useAuth();
  const { resolved, toggle } = useTheme();
  const [busy, setBusy] = useState(false);
  const oidc = auth.state === "unavailable" && auth.method === "oidc";
  return (
    <AuthLayout resolvedTheme={resolved} onToggleTheme={toggle}>
      <section className="auth-panel" aria-labelledby="auth-title">
        <span className="auth-icon"><TriangleAlert size={21} /></span>
        <h1 id="auth-title">Authentication unavailable</h1>
        <p>{oidc ? "Faultline could not confirm your organization sign-in method. Retry when the Hub is reachable." : "Faultline could not determine the configured sign-in method. No local password was requested or accepted."}</p>
        <button className="button primary auth-submit" disabled={busy} onClick={() => {
          setBusy(true);
          void retry().finally(() => setBusy(false));
        }}><RefreshCw size={16} />Retry</button>
      </section>
    </AuthLayout>
  );
}

function AuthLayout({
  children,
  resolvedTheme,
  onToggleTheme,
}: {
  children: ReactNode;
  resolvedTheme: "dark" | "light";
  onToggleTheme(): void;
}) {
  return (
    <main className="auth-shell">
      <header className="auth-brand">
        <BrandLogo variant="horizontal" />
        <Tooltip content="Change theme" placement="bottom"><button className="icon-button" aria-label="Change theme" onClick={onToggleTheme}>{resolvedTheme === "dark" ? <Sun size={17} /> : <Moon size={17} />}</button></Tooltip>
      </header>
      <div className="auth-stage">
        <section className="auth-intro" aria-label="Faultline workflow">
          <span className="auth-kicker">Operational intelligence</span>
          <h2>From signal to verified fix.</h2>
          <div className="auth-path" aria-hidden="true">
            <span><Activity size={17} />Detect</span>
            <i />
            <span><GitBranch size={17} />Investigate</span>
            <i />
            <span><BadgeCheck size={17} />Verify</span>
          </div>
        </section>
        {children}
      </div>
    </main>
  );
}
