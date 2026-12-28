import type {
  Incident,
  IncidentListResponse,
  IncidentListItem,
} from "@faultline/contracts";
import { IncidentAttentionSchema, portalRolesAllow } from "@faultline/contracts";
import {
  Pencil,
  Play,
  RefreshCw,
  Search,
  X,
} from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { useNavigate, useSearchParams } from "react-router-dom";
import {
  emitTestError,
  fetchIncidentLinkedDuplicates,
  fetchIncidentCombinedChildren,
  fetchIncidents,
  incidentStates,
  incidentStatuses,
} from "../api.js";
import { useAuth } from "../auth.js";
import { Popover, Toast, Tooltip } from "../components/overlays.js";
import { ScreenHeader } from "../components/Shell.js";
import { StateFilter } from "../components/StateFilter.js";
import {
  EmptyState,
  humanize,
  ListSkeleton,
  Pagination,
} from "../components/ui.js";
import { RefreshGate, type RefreshIntent } from "../refresh-gate.js";
import { useRevisionRefresh } from "../revision-refresh.js";
import { useSystem } from "../system.js";
import {
  readStoredListFilters,
  writeStoredListFilters,
} from "../list-filter-storage.js";
import { IncidentBulkEditDialog } from "./incidents/IncidentBulkEditDialog.js";
import { setRunPrBabysitting } from "./run-conversation-api.js";
import { IncidentListPanel } from "./incidents/IncidentListPanel.js";
import { InvestigationLaunchDialog } from "../components/InvestigationLaunchDialog.js";
import { queueInvestigation } from "../investigation-launch-api.js";
import { decodeListSort, encodeListSort, SortableHeading, SortSelect, type ListSort, type SortColumn } from "../components/SortableHeading.js";

type IncidentSortKey = "title" | "service" | "agent" | "cost" | "status" | "state" | "lastSeen";
const incidentColumns: SortColumn<IncidentSortKey>[] = [
  { label: "Signal", key: "title" },
  { label: "Service", key: "service" },
  { label: "Agent", key: "agent" },
  { label: "Cost", key: "cost", firstDirection: "desc" },
  { label: "Status", key: "status" },
  { label: "State", key: "state" },
  { label: "Last seen", key: "lastSeen", firstDirection: "desc" },
];
const incidentSortKeys = incidentColumns.flatMap((column) => column.key ? [column.key] : []);
const incidentSortPresets = [
  { value: "attention", label: "Attention priority" },
  { value: "newest", label: "Newest activity" },
  { value: "priority", label: "Queue priority" },
  { value: "oldest", label: "Oldest activity" },
  { value: "occurrences", label: "Most frequent" },
];
/** The heading a sort highlights; the newest and oldest presets are the Last seen column. */
function incidentHeadingSort(sort: string): ListSort<IncidentSortKey> | undefined {
  if (sort === "newest") return { key: "lastSeen", direction: "desc" };
  if (sort === "oldest") return { key: "lastSeen", direction: "asc" };
  return decodeListSort(sort, incidentSortKeys);
}

const empty: IncidentListResponse = { items: [], page: 1, pageSize: 12, total: 0 };
const filterStorageKey = "faultline.incidents.filters.v1";
const defaultIncidentStates = incidentStates.filter((state) => state !== "closed");

export function IncidentsScreen() {
  const { revisions } = useSystem();
  const { auth } = useAuth();
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const attentionReason = IncidentAttentionSchema.shape.reason.safeParse(searchParams.get("attentionReason")).data;
  const attention = searchParams.get("attention") === "true" || Boolean(attentionReason);
  const sourceId = searchParams.get("sourceId") ?? undefined;
  const repositoryId = searchParams.get("repositoryId") ?? undefined;
  const initialFilters = useRef(readIncidentFilters()).current;
  const [data, setData] = useState(empty);
  const [dataRevision, setDataRevision] = useState(0);
  const [query, setQuery] = useState(initialFilters.query);
  const [states, setStates] = useState(initialFilters.states);
  const [statuses, setStatuses] = useState(initialFilters.statuses);
  const [sort, setSort] = useState(attention ? "attention" : initialFilters.sort);
  const [from, setFrom] = useState(initialFilters.from);
  const [to, setTo] = useState(initialFilters.to);
  const [dateOpen, setDateOpen] = useState(false);
  const [page, setPage] = useState(1);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string>();
  const [selection, setSelection] = useState<Map<string, IncidentListItem>>(new Map());
  const selectedIds = new Set(selection.keys());
  const [combineOpen, setCombineOpen] = useState(false);
  const [bulkEditOpen, setBulkEditOpen] = useState(false);
  const [notice, setNotice] = useState<string>();
  const refreshGate = useRef(new RefreshGate()).current;

  useEffect(() => {
    writeStoredListFilters(filterStorageKey, {
      query,
      states,
      statuses,
      sort,
      from,
      to,
    });
  }, [from, query, sort, states, statuses, to]);

  const refresh = useCallback(async (intent: RefreshIntent = "manual") => {
    if (intent === "manual") setLoading(true);
    try {
      await refreshGate.run(intent, async (apiOptions) => {
        setData(await fetchIncidents({ query, states, statuses, sort, page, from, to, attention, attentionReason, sourceId, repositoryId }, apiOptions));
        setDataRevision((current) => current + 1);
        setError(undefined);
      });
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "The broker is unavailable");
    } finally {
      if (!refreshGate.running) setLoading(false);
    }
  }, [from, page, query, refreshGate, sort, states, statuses, to, attention, attentionReason, sourceId, repositoryId]);
  useRevisionRefresh(revisions.incidents + revisions.runStates + revisions.approvals, refresh, {
    minimumIntervalMilliseconds: 1_000,
  });

  useEffect(() => {
    setSelection((current) => {
      if (!current.size) return current;
      const next = new Map(current);
      for (const incident of data.items) if (next.has(incident.id)) next.set(incident.id, incident);
      return next;
    });
  }, [data.items]);

  const openIncident = (incident: Incident) => {
    const reason = data.items.find((item) => item.id === incident.id)?.attention?.find((item) => !attentionReason || item.reason === attentionReason);
    const route = `/incidents/${encodeURIComponent(incident.id)}`;
    if (reason?.reason === "duplicate-suggestion") navigate(`${route}?section=related`);
    else if (reason?.runId) navigate(`${route}?section=investigation&run=${encodeURIComponent(reason.runId)}`);
    else navigate(route);
  };
  const flash = (message: string) => { setNotice(message); window.setTimeout(() => setNotice(undefined), 3_000); };
  const pageIds = data.items.map((incident) => incident.id);
  const selectedOnPage = pageIds.filter((id) => selectedIds.has(id)).length;
  const canBulkEdit = auth.state === "authenticated"
    && portalRolesAllow(
      auth.user.roles ?? (auth.method === "local" ? ["tenant-admin"] : []),
      ["incidents:acknowledge"],
    );

  const canManageInvestigations = auth.state === "authenticated"
    && portalRolesAllow(auth.user.roles ?? (auth.method === "local" ? ["tenant-admin"] : []), ["investigations:manage"]);
  const changePrBabysitting = async (jobId: string, enabled: boolean) => {
    await setRunPrBabysitting(jobId, enabled);
    await refresh("automatic");
  };

  return (
    <>
      <ScreenHeader title="Incidents" description={`${data.total} grouped signal${data.total === 1 ? "" : "s"} across connected sources`}>
        {import.meta.env.DEV && <button className="button secondary compact-on-mobile" aria-label="Send test event" onClick={() => void emitTestError().then(() => flash("Synthetic event accepted")).catch((caught: Error) => flash(caught.message))}><Play size={16} aria-hidden="true" /><span>Test event</span></button>}
        <Tooltip content="Refresh" placement="bottom"><button className="icon-button" aria-label="Refresh incidents" onClick={() => void refresh("manual")}><RefreshCw size={17} aria-hidden="true" /></button></Tooltip>
      </ScreenHeader>

      <section className="toolbar" aria-label="Incident filters">
        <button className={`button ${attention ? "primary" : "secondary"}`} aria-pressed={attention} onClick={() => {
          const next = new URLSearchParams(searchParams);
          if (attention) { next.delete("attention"); next.delete("attentionReason"); } else next.set("attention", "true");
          setSearchParams(next);
          setSort(attention ? "newest" : "attention");
          setPage(1);
        }}>Needs attention</button>
        <label className="select-control"><span className="sr-only">Attention reason</span>
          <select value={attentionReason ?? ""} onChange={(event) => {
            const next = new URLSearchParams(searchParams);
            if (event.target.value) { next.set("attentionReason", event.target.value); next.set("attention", "true"); setSort("attention"); }
            else next.delete("attentionReason");
            setSearchParams(next); setPage(1);
          }}><option value="">All attention reasons</option>{IncidentAttentionSchema.shape.reason.options.map((reason) => <option key={reason} value={reason}>{humanize(reason)}</option>)}</select>
        </label>
        {(sourceId || repositoryId) && <button className="button secondary" onClick={() => {
          const next = new URLSearchParams(searchParams);
          next.delete("sourceId"); next.delete("repositoryId"); setSearchParams(next); setPage(1);
        }}>Clear {sourceId ? "source" : "repository"} scope</button>}
        <label className="search-control"><Search size={16} aria-hidden="true" /><span className="sr-only">Search incidents</span><input value={query} onChange={(event) => { setQuery(event.target.value); setPage(1); }} placeholder="Search error, service, repository…" />{query && <button aria-label="Clear search" onClick={() => setQuery("")}><X size={14} /></button>}</label>
        <StateFilter
          label="Filter incident states"
          values={incidentStates}
          selected={states}
          defaultSelected={defaultIncidentStates}
          defaultLabel="Open incidents"
          onChange={(values) => {
            setStates(values);
            setPage(1);
          }}
        />
        <StateFilter
          label="Filter incident statuses"
          values={incidentStatuses}
          selected={statuses}
          defaultSelected={incidentStatuses}
          defaultLabel="All statuses"
          selectionNoun="statuses"
          onChange={(values) => {
            setStatuses(values);
            setPage(1);
          }}
        />
        <SortSelect label="Sort incidents" columns={incidentColumns} presets={incidentSortPresets} desktop value={sort} onChange={(value) => { setSort(value); setPage(1); }} />
        <Popover open={dateOpen} onOpenChange={setDateOpen} label="Date range" className="date-popover" alignment="start" trigger={<button className="button secondary date-filter-trigger">Date range</button>}><label>From<input type="date" value={from} onChange={(event) => { setFrom(event.target.value); setPage(1); }} /></label><label>To<input type="date" value={to} onChange={(event) => { setTo(event.target.value); setPage(1); }} /></label>{(from || to) && <button className="text-button" onClick={() => { setFrom(""); setTo(""); }}>Clear dates</button>}</Popover>
      </section>

      {selectedIds.size > 0 && (canBulkEdit || canManageInvestigations) && (
        <section className="bulk-action-bar" aria-label="Bulk incident actions">
          <strong>{selectedIds.size} selected</strong>
          <span className="bulk-action-spacer" />
          {canManageInvestigations && selectedIds.size > 1 && <button className="button primary" onClick={() => setCombineOpen(true)}>
            <Play size={15} aria-hidden="true" />Investigate together
          </button>}
          {canBulkEdit && <button className="button secondary" onClick={() => setBulkEditOpen(true)}>
            <Pencil size={15} aria-hidden="true" />
            Edit selected
          </button>}
          <button className="button secondary" onClick={() => setSelection(new Map())}>
            Clear
          </button>
        </section>
      )}

      <section className="list-panel" aria-label="Incident queue">
        {canBulkEdit || canManageInvestigations ? <div className="incident-selection-heading">
          <SelectionCheckbox
            ariaLabel="Select all incidents on this page"
            checked={pageIds.length > 0 && selectedOnPage === pageIds.length}
            indeterminate={selectedOnPage > 0 && selectedOnPage < pageIds.length}
            disabled={pageIds.length === 0}
            onChange={(checked) => setSelection((current) => {
              const next = new Map(current);
              for (const incident of data.items) { if (checked) next.set(incident.id, incident); else next.delete(incident.id); }
              return next;
            })}
          />
          <span className="mobile-selection-label">Select page</span>
          <SortableHeading className="list-heading incident-grid" columns={incidentColumns} sort={incidentHeadingSort(sort)} onSort={(next) => { setSort(encodeListSort(next)); setPage(1); }} />
        </div> : <SortableHeading className="list-heading incident-grid" columns={incidentColumns} sort={incidentHeadingSort(sort)} onSort={(next) => { setSort(encodeListSort(next)); setPage(1); }} />}
        {loading ? <ListSkeleton /> : error ? <EmptyState error title="Broker unavailable" detail={error} onRetry={() => void refresh("manual")} /> : data.items.length === 0 ? <EmptyState title="No incidents match" detail="Try changing the filters, or wait for a connected Intake to report an error." /> : <IncidentListPanel onPrBabysitting={canManageInvestigations ? changePrBabysitting : undefined} items={data.items} loadLinkedDuplicates={fetchIncidentLinkedDuplicates} loadCombinedChildren={fetchIncidentCombinedChildren} onOpen={openIncident} revisionToken={dataRevision} selectedIds={selectedIds} selectable={canBulkEdit || canManageInvestigations} onSelect={(incidentId, checked) => setSelection((current) => { const next = new Map(current); const incident = data.items.find((item) => item.id === incidentId); if (checked && incident) next.set(incidentId, incident); else next.delete(incidentId); return next; })} />}
        <Pagination page={page} pageSize={data.pageSize} total={data.total} onPage={setPage} />
      </section>

      <IncidentBulkEditDialog
        incidentIds={[...selectedIds]}
        open={bulkEditOpen}
        onClose={() => setBulkEditOpen(false)}
        onComplete={async (message) => {
          setSelection(new Map());
          flash(message);
          await refresh("manual");
        }}
      />
      {combineOpen && selection.size > 1 && <InvestigationLaunchDialog
        open
        mode="start"
        incidentId={[...selection.keys()][0]!}
        incidents={[...selection.values()]}
        onClose={() => setCombineOpen(false)}
        onSubmit={async (input) => {
          const primaryId = [...selection.keys()][0]!;
          const job = await queueInvestigation(primaryId, input);
          setCombineOpen(false);
          setSelection(new Map());
          navigate(`/incidents/${encodeURIComponent(primaryId)}?section=investigation&run=${encodeURIComponent(job.id)}`);
        }}
      />}
      {notice && <Toast>{notice}</Toast>}
    </>
  );
}

function readIncidentFilters(): {
  query: string;
  states: string[];
  statuses: string[];
  sort: string;
  from: string;
  to: string;
} {
  const stored = readStoredListFilters(filterStorageKey);
  const validStates = new Set<string>(incidentStates);
  const validStatuses = new Set<string>(incidentStatuses);
  const validSorts = new Set(["newest", "priority", "oldest", "occurrences", "attention"]);
  const date = (value: unknown) =>
    typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value)
      ? value
      : "";
  return {
    query: typeof stored.query === "string" ? stored.query : "",
    states: Array.isArray(stored.states)
      ? stored.states.filter((value): value is string =>
          typeof value === "string" && validStates.has(value))
      : [],
    statuses: Array.isArray(stored.statuses)
      ? stored.statuses.filter((value): value is string =>
          typeof value === "string" && validStatuses.has(value))
      : [],
    sort: typeof stored.sort === "string"
      && (validSorts.has(stored.sort) || decodeListSort(stored.sort, incidentSortKeys))
      ? stored.sort
      : "newest",
    from: date(stored.from),
    to: date(stored.to),
  };
}

function SelectionCheckbox({
  ariaLabel,
  checked,
  indeterminate,
  disabled,
  onChange,
}: {
  ariaLabel: string;
  checked: boolean;
  indeterminate: boolean;
  disabled: boolean;
  onChange(checked: boolean): void;
}) {
  const reference = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (reference.current) reference.current.indeterminate = indeterminate;
  }, [indeterminate]);
  return (
    <label className="row-selection heading-selection">
      <input
        ref={reference}
        type="checkbox"
        aria-label={ariaLabel}
        checked={checked}
        disabled={disabled}
        onChange={(event) => onChange(event.target.checked)}
      />
    </label>
  );
}
