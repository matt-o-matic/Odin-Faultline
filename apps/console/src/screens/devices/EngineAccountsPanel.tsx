import type {
  AgentObservedState,
  EngineAccount,
  EngineAccountReport,
} from "@faultline/contracts";
import { Gauge, Link2, RefreshCw } from "lucide-react";
import { useState } from "react";
import { formatDate, StateBadge } from "../../components/ui.js";

interface EngineAccountsPanelProps {
  reports: EngineAccountReport[];
  onLink?(adapterId: string): Promise<void>;
  onRefresh?(adapterId: string, accountId?: string): Promise<void>;
}

export function observedEngineReports(
  observed?: AgentObservedState,
): EngineAccountReport[] {
  return observed?.engineAccountReports
    ?? (observed?.engineAccounts ? [observed.engineAccounts] : []);
}

export function EngineAccountsPanel({
  reports,
  onLink,
  onRefresh,
}: EngineAccountsPanelProps) {
  const [busy, setBusy] = useState<string>();
  const [error, setError] = useState<string>();
  const perform = async (key: string, action: () => Promise<void>) => {
    setBusy(key);
    setError(undefined);
    try {
      await action();
    } catch (caught) {
      setError(
        caught instanceof Error
          ? caught.message
          : "Engine account operation failed.",
      );
    } finally {
      setBusy(undefined);
    }
  };
  return (
    <section className="detail-section">
      <h3>Engine accounts and limits</h3>
      {reports.length === 0 ? (
        <div className="callout warning">
          <p>
            This station has not reported an engine account yet. Refresh its
            status after completing the engine login locally.
          </p>
        </div>
      ) : (
        <div className="engine-adapter-list">
          {reports.map((report) => (
            <article className="engine-adapter" key={report.adapterId}>
              <EngineAttentionStrip report={report} />
              <header>
                <span>
                  <strong>{report.adapterLabel}</strong>
                  <small>
                    {report.adapterId} · observed {formatDate(report.observedAt)}
                  </small>
                </span>
                <div className="engine-adapter-actions">
                  {onRefresh && report.supportsLimitReporting && (
                    <button
                      className="button secondary"
                      disabled={Boolean(busy)}
                      onClick={() => void perform(
                        `refresh:${report.adapterId}`,
                        () => onRefresh(report.adapterId),
                      )}
                    >
                      <RefreshCw size={16} />
                      Refresh limits
                    </button>
                  )}
                  {onLink && report.supportsAccountLinking && (
                    <button
                      className="button secondary"
                      disabled={Boolean(busy)}
                      onClick={() => void perform(
                        `link:${report.adapterId}`,
                        () => onLink(report.adapterId),
                      )}
                    >
                      <Link2 size={16} />
                      Link another account
                    </button>
                  )}
                </div>
              </header>
              {!report.supportsLimitReporting && (
                <div className="callout warning">
                  <p>
                    This engine has not supplied usage-limit data.
                  </p>
                </div>
              )}
              {report.accounts.length === 0 ? (
                <div className="callout warning">
                  <p>No linked account identity was reported.</p>
                </div>
              ) : (
                <div className="engine-account-list">
                  {report.accounts.map((account) => (
                    <EngineAccountCard
                      account={account}
                      adapterLabel={report.adapterLabel}
                      key={account.id}
                    />
                  ))}
                </div>
              )}
            </article>
          ))}
        </div>
      )}
      {error && (
        <div className="callout warning" role="alert"><p>{error}</p></div>
      )}
      <p className="section-copy">
        When available, these are actual engine-reported windows. Faultline
        displays them but never uses them to throttle or block investigations.
      </p>
    </section>
  );
}

function EngineAttentionStrip({ report }: { report: EngineAccountReport }) {
  const healthy = report.accounts.some(
    (account) => account.active && account.authenticated,
  );
  if (healthy) return null;
  const attentionAccount = report.accounts.find(
    (account) => account.active && !account.authenticated,
  ) ?? report.accounts.find((account) => !account.authenticated);
  const reason = attentionAccount?.limits.reason
    ?? "The station has not reported an authenticated engine account.";
  const needsStationToken = report.adapterId === "t3"
    && report.accounts.some((account) => account.id === "t3:environment");
  return (
    <div className="catalog-strip attention" role="status">
      <Gauge size={17} aria-hidden="true" />
      <span>
        <strong>{report.adapterLabel} needs attention</strong>
        {reason}
      </span>
      {needsStationToken && <code>t3 auth session issue --token-only</code>}
    </div>
  );
}

function EngineAccountCard({
  account,
  adapterLabel,
}: {
  account: EngineAccount;
  adapterLabel: string;
}) {
  return (
    <article className="engine-account">
      <header>
        <span className="settings-icon"><Gauge size={17} /></span>
        <span>
          <strong>{account.label}</strong>
          <small>
            {[account.plan ?? adapterLabel, account.active ? "Active" : "Linked"]
              .filter(Boolean)
              .join(" · ")}
          </small>
        </span>
        <StateBadge
          state={account.authenticated ? "authenticated" : "needs-auth"}
        />
      </header>
      {account.email && (
        <div className="engine-account-identity">
          <span>Account identity</span>
          <strong>{account.email}</strong>
        </div>
      )}
      {account.limits.availability === "available" ? (
        <>
          <div className="limit-list">
            {account.limits.windows.map((window) => (
              <div className="limit-window" key={window.id}>
                <div>
                  <strong>{window.label}</strong>
                  <span>
                    {formatUsedPercent(window.usedPercent)}% used ·{" "}
                    {formatUsedPercent(100 - window.usedPercent)}% remaining
                  </span>
                </div>
                <progress
                  max="100"
                  value={window.usedPercent}
                  aria-label={`${window.label}: ${formatUsedPercent(window.usedPercent)} percent used`}
                />
                <small>
                  {window.resetsAt
                    ? `Resets ${formatDate(window.resetsAt)}`
                    : "Reset time not reported"}
                  {window.windowDurationMinutes
                    ? ` · ${formatWindow(window.windowDurationMinutes)}`
                    : ""}
                </small>
              </div>
            ))}
          </div>
          <p className="engine-limit-source">
            Collected {formatDate(account.limits.collectedAt)} from{" "}
            {account.limits.source === "t3"
              ? "T3 Code"
              : account.limits.source === "app-server"
                ? "the local app-server"
                : "the authenticated vendor usage endpoint"}.
          </p>
        </>
      ) : (
        <div className="callout warning">
          <p>
            <strong>Limit data unavailable.</strong>{" "}
            {account.limits.reason}
          </p>
        </div>
      )}
    </article>
  );
}

function formatWindow(minutes: number): string {
  if (minutes >= 24 * 60 && minutes % (24 * 60) === 0) {
    return `${minutes / (24 * 60)}d window`;
  }
  if (minutes >= 60 && minutes % 60 === 0) {
    return `${minutes / 60}h window`;
  }
  return `${Math.round(minutes)}m window`;
}

function formatUsedPercent(value: number): string {
  return value.toFixed(2).replace(/\.?0+$/, "");
}
