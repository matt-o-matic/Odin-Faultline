import type {
  MonitorSourceDefinition,
  ProviderRegistration,
  RepositoryCatalogResponse,
  RepositoryPolicy,
} from "@faultline/contracts";
import { ArrowRight, ExternalLink } from "lucide-react";
import { useCallback, useRef, useState, type ReactNode } from "react";
import { Link } from "react-router-dom";
import { fetchIncidents, fetchRuns } from "../../api.js";
import { humanize, StateBadge } from "../../components/ui.js";
import { RefreshGate, type RefreshIntent } from "../../refresh-gate.js";
import { useScopedChangeRefresh } from "../../scoped-change-refresh.js";
import { directSources, formatCommands } from "./repository-associations.js";

export type RepositoryTab =
  | "overview" | "devices" | "verification" | "publication" | "runs" | "providers" | "bindings";

type StationStatus = NonNullable<RepositoryCatalogResponse["stations"]>[number];

/** A read-only summary of the saved repository policy; editing happens on the tabs. */
export function RepositoryOverview({ policy, stations, providers, monitorSources, onTab }: {
  policy: RepositoryPolicy;
  stations: StationStatus[];
  providers: ProviderRegistration[];
  monitorSources: MonitorSourceDefinition[];
  onTab(tab: RepositoryTab): void;
}) {
  const assigned = stations.filter((station) =>
    !policy.eligibleStationIds.length || policy.eligibleStationIds.includes(station.id));
  const ready = assigned.filter((station) => readinessFor(station, policy.slug)?.eligible).length;
  const fullSuite = formatCommands(policy.verification.fullSuite).split("\n").filter(Boolean);
  const sources = directSources(monitorSources, policy.slug);
  const registration = (id?: string) => providers.find((item) => item.id === id);
  const scm = registration(policy.scm.registrationId);
  const tracker = registration(policy.tracker.registrationId);
  const { processes, logPaths, services } = policy.associations;

  return <div className="repository-overview">
    <OverviewCard wide title="Devices" tab="devices" onTab={onTab}
      summary={assigned.length ? `${ready} of ${assigned.length} ready` : "No developer device assigned"}>
      {assigned.length > 0 && <ul className="overview-device-list">
        {assigned.map((station) => {
          const readiness = readinessFor(station, policy.slug);
          const checkout = station.checkouts.find((item) => item.repositorySlug === policy.slug);
          return <li key={station.id}>
            <span className="overview-device-name">
              <strong>{station.label}</strong>
              <DeviceLink id={station.id} label={station.label} />
            </span>
            <StateBadge state={readiness?.eligible ? "ready" : "not-ready"} />
            <small>
              {station.connected ? "Online" : "Offline"}
              {" · "}{checkoutPhrase(checkout?.status)}
              {readiness && !readiness.eligible ? ` · ${readiness.reason}` : ""}
            </small>
          </li>;
        })}
      </ul>}
    </OverviewCard>

    <OverviewCard title="Verification" tab="verification" onTab={onTab}
      summary={fullSuite.length ? `${fullSuite.length} full-suite command${fullSuite.length === 1 ? "" : "s"}` : "No full verification commands"}>
      <dl className="overview-facts">
        {fullSuite[0] && <div><dt>Full suite</dt><dd><code>{fullSuite[0]}</code>{fullSuite.length > 1 ? ` +${fullSuite.length - 1}` : ""}</dd></div>}
        <div><dt>Focused rules</dt><dd>{policy.verification.focused.length || "None"}</dd></div>
        <div><dt>Setup docs</dt><dd>{policy.setupDocs.length}</dd></div>
      </dl>
    </OverviewCard>

    <OverviewCard title="Publication" tab="publication" onTab={onTab}
      summary={policy.publication.mode === "live" ? "Live: opens issues and pull requests" : "Dry run: no provider writes"}>
      <dl className="overview-facts">
        <div><dt>Pull requests</dt><dd>{policy.publication.changeRequestApprovalRequired ? "Ask for approval" : "Automatic after verification"}</dd></div>
        <div><dt>Default branch</dt><dd><code>{policy.defaultBranch}</code></dd></div>
      </dl>
    </OverviewCard>

    <ActivityCard repositorySlug={policy.slug} onTab={onTab} />

    <div className="overview-secondary">
    <OverviewCard muted title="Providers" tab="providers" onTab={onTab}
      summary={scm?.enabled && tracker?.enabled ? "Registrations enabled" : "Registration missing or disabled"}>
      <dl className="overview-facts">
        <div><dt>Source control</dt><dd>{scm?.label ?? "Not selected"}</dd></div>
        <div><dt>Tracker</dt><dd>{tracker?.label ?? humanize(policy.tracker.adapterId)}{policy.tracker.projectKey ? ` · ${policy.tracker.projectKey}` : ""}</dd></div>
      </dl>
    </OverviewCard>

    <OverviewCard muted title="Bindings" tab="bindings" onTab={onTab}
      summary={processes.length + logPaths.length + services.length + sources.length ? "Incident routing configured" : "No bindings"}>
      <dl className="overview-facts">
        <div><dt>Processes · logs · services</dt><dd>{processes.length} · {logPaths.length} · {services.length}</dd></div>
        {sources.length > 0 && <div><dt>Direct sources</dt><dd>{sources.map((source, index) => <span key={source.id}>{index ? ", " : ""}<Link to={`/sources?source=${encodeURIComponent(source.id)}`}>{source.label}</Link></span>)}</dd></div>}
      </dl>
    </OverviewCard>
    </div>
  </div>;
}

/** "checkout available", "checkout required": a station's checkout state as a phrase. */
export function checkoutPhrase(status: string | undefined, enrolled = true): string {
  if (!status) return enrolled ? "checkout not reported" : "checkout after enrollment";
  const words = status.replaceAll("-", " ");
  return words.startsWith("checkout") ? words : `checkout ${words}`;
}

function readinessFor(station: StationStatus, slug: string) {
  return station.repositoryReadiness?.find((item) => item.repositorySlug === slug);
}

export function DeviceLink({ id, label }: { id: string; label: string }) {
  return <Link className="device-open-link" to={`/devices?endpoint=${encodeURIComponent(id)}`}
    aria-label={`Open ${label} in Devices`} title={`Open ${label} in Devices`}>
    <ExternalLink size={13} aria-hidden="true" />
  </Link>;
}

function OverviewCard({ title, summary, tab, onTab, wide, muted, children }: {
  title: string;
  summary: string;
  tab: RepositoryTab;
  onTab(tab: RepositoryTab): void;
  wide?: boolean;
  muted?: boolean;
  children?: ReactNode;
}) {
  return <section className={["overview-card", wide ? "wide" : "", muted ? "muted" : ""].filter(Boolean).join(" ")}>
    <header>
      <h3>{title}</h3>
      <button type="button" className="text-button" onClick={() => onTab(tab)} aria-label={`Open ${title.toLowerCase()} tab`}>
        {tab === "runs" ? "View" : "Edit"} <ArrowRight size={14} aria-hidden="true" />
      </button>
    </header>
    <p className="overview-summary">{summary}</p>
    {children}
  </section>;
}

/** Open incident and retained worktree counts, refreshed only by this repository's events. */
function ActivityCard({ repositorySlug, onTab }: { repositorySlug: string; onTab(tab: RepositoryTab): void }) {
  const [counts, setCounts] = useState<{ incidents: number; retained: number }>();
  const gate = useRef(new RefreshGate()).current;
  const load = useCallback(async (intent: RefreshIntent) => {
    await gate.run(intent, async (apiOptions) => {
      const [incidents, retained] = await Promise.all([
        fetchIncidents({ repositoryId: repositorySlug, query: "", states: [], statuses: [], sort: "newest", page: 1, from: "", to: "" }, apiOptions),
        fetchRuns({ repositoryId: repositorySlug, workspace: "retained", pageSize: 1, query: "", states: [], sort: "newest", page: 1, archived: "include" }, apiOptions),
      ]);
      setCounts({ incidents: incidents.total, retained: retained.total });
    }).catch(() => undefined);
  }, [gate, repositorySlug]);
  useScopedChangeRefresh(load, (eventName, event) => eventName === "stream.reset"
    || ((eventName.startsWith("incident.") || eventName.startsWith("job."))
      && event?.payload.repositorySlug === repositorySlug));
  return <OverviewCard title="Runs" tab="runs" onTab={onTab}
    summary={counts ? `${counts.incidents} open incident${counts.incidents === 1 ? "" : "s"}` : "Loading activity"}>
    {counts && <dl className="overview-facts">
      <div><dt>Retained worktrees</dt><dd>{counts.retained}</dd></div>
    </dl>}
  </OverviewCard>;
}
