import type {
  MonitorSourceDefinition,
  RepositoryDesiredState,
} from "@faultline/contracts";
import {
  CircleDot,
  Mail,
  Plus,
  Radio,
  RefreshCw,
  Search,
  X,
} from "lucide-react";
import { useCallback, useMemo, useRef, useState } from "react";
import { useNavigate, useParams, useSearchParams } from "react-router-dom";
import {
  fetchConfiguration,
  fetchMonitorTargets,
  type MonitorTarget,
} from "../api.js";
import {
  fetchHubSourceSummaries,
  type HubSourceSummary,
} from "../api-hub-sources.js";
import { Popover, Toast, Tooltip } from "../components/overlays.js";
import { ScreenHeader } from "../components/Shell.js";
import {
  EmptyState,
  formatDate,
  Pagination,
  StateBadge,
} from "../components/ui.js";
import { RefreshGate, type RefreshIntent } from "../refresh-gate.js";
import { useRevisionRefresh } from "../revision-refresh.js";
import { useSystem } from "../system.js";
import { RemoveSourceDialog } from "./sources/RemoveSourceDialog.js";
import { SourceDialog } from "./sources/SourceDialog.js";
import { SourceDetailView } from "./sources/SourceDrawer.js";
import { SettingsScreen } from "./SettingsScreen.js";
import {
  isImplementedSource,
  hubSourceView,
  mergeSources,
  type ImplementedSourceDefinition,
} from "./sources/source-view.js";
import { decodeListSort, encodeListSort, SortableHeading, SortSelect, sortRows, type SortColumn } from "../components/SortableHeading.js";

type SourceSortKey = "source" | "detail" | "state" | "activity";
const sourceColumns: SortColumn<SourceSortKey>[] = [
  { label: "Source", key: "source" },
  { label: "Detail", key: "detail" },
  { label: "State", key: "state" },
  { label: "Last activity", key: "activity", firstDirection: "desc" },
];
const sourceSortKeys = sourceColumns.flatMap((column) => column.key ? [column.key] : []);

export function SourcesScreen() {
  const { sourceId } = useParams();
  const { revisions } = useSystem();
  const [configuration, setConfiguration] = useState<RepositoryDesiredState>();
  const [monitorTargets, setMonitorTargets] = useState<MonitorTarget[]>([]);
  const [hubSources, setHubSources] = useState<HubSourceSummary[]>([]);
  const [params, setParams] = useSearchParams();
  const navigate = useNavigate();
  const [query, setQuery] = useState("");
  const [status, setStatus] = useState("");
  const [sort, setSort] = useState(encodeListSort({ key: "source", direction: "asc" }));
  const listSort = decodeListSort(sort, sourceSortKeys) ?? { key: "source" as const, direction: "asc" as const };
  const [page, setPage] = useState(1);
  const [editing, setEditing] = useState<
    ImplementedSourceDefinition | "new"
  >();
  const [removeTarget, setRemoveTarget] =
    useState<MonitorSourceDefinition>();
  const [notice, setNotice] = useState<string>();
  const [error, setError] = useState<string>();
  const [addOpen, setAddOpen] = useState(false);
  const refreshGate = useRef(new RefreshGate()).current;
  const pageSize = 12;
  const load = useCallback(async (intent: RefreshIntent = "manual") => {
    try {
      await refreshGate.run(intent, async (apiOptions) => {
        const [next, targets, hub] = await Promise.all([
          fetchConfiguration(apiOptions),
          fetchMonitorTargets(apiOptions),
          fetchHubSourceSummaries(apiOptions),
        ]);
        setConfiguration(next);
        setMonitorTargets(targets.targets);
        setHubSources(hub.sources);
        setError(undefined);
      });
    } catch (caught) {
      setError(
        caught instanceof Error
          ? caught.message
          : "Source configuration is unavailable",
      );
    }
  }, [refreshGate]);
  useRevisionRefresh(revisions.sources, load);
  const views = useMemo(
    () => [
      ...mergeSources(
        configuration?.configuration.monitorSources ?? [],
        monitorTargets,
      ),
      ...hubSources.map(hubSourceView),
    ],
    [configuration, hubSources, monitorTargets],
  );
  const sources = useMemo(
    () =>
      sortRows(views
        .filter(
          (source) =>
            !query
            || `${source.health.label} ${source.health.detail} ${source.health.id} ${source.definition?.adapterId ?? source.hub?.adapterId ?? ""}`
              .toLowerCase()
              .includes(query.toLowerCase()),
        )
        .filter((source) => !status || source.health.status === status), listSort, {
        source: (source) => source.health.label,
        detail: (source) => source.health.detail,
        state: (source) => source.health.status,
        activity: (source) => source.health.lastActivityAt,
      }),
    [query, listSort.key, listSort.direction, status, views],
  );
  const items = sources.slice((page - 1) * pageSize, page * pageSize);
  const selected = views.find(
    (source) => source.health.id === (sourceId ?? params.get("source")),
  );
  const requestedEdit = views.find(
    (source) => source.health.id === params.get("edit"),
  )?.definition;
  const activeEditor = editing
    ?? (params.get("new") === "1" ? "new" : undefined)
    ?? (isImplementedSource(requestedEdit) ? requestedEdit : undefined);
  const closeEditor = () => {
    const sourceId = activeEditor && activeEditor !== "new"
      ? activeEditor.id
      : undefined;
    setEditing(undefined);
    if (params.has("edit") || params.has("new")) {
      setParams(sourceId ? { source: sourceId } : {}, { replace: true });
    }
  };
  const flash = (message: string) => {
    setNotice(message);
    window.setTimeout(() => setNotice(undefined), 3_000);
  };
  const applyConfiguration = (
    next: RepositoryDesiredState,
    message: string,
  ) => {
    setConfiguration(next);
    setMonitorTargets((current) => current.map((target) => ({
      ...target,
      desiredRevisionId: next.revisionId,
    })));
    flash(message);
  };
  const adapter = params.get("adapter");
  if (adapter === "email" || adapter === "azure-devops") return <SettingsScreen intakeAdapter={adapter} />;
  if (selected?.hub) return <SettingsScreen key={selected.hub.id} intakeAdapter={selected.hub.adapterId} sourceSummary={selected.hub} />;
  if (selected && !selected.hub) {
    return (
      <>
        <SourceDetailView
          value={selected}
          onClose={() => navigate("/sources")}
          onEdit={(source) => setEditing(source)}
          onRemove={setRemoveTarget}
          onFlash={flash}
        />
        {activeEditor && configuration && (
          <SourceDialog
            source={activeEditor === "new" ? undefined : activeEditor}
            monitors={monitorTargets}
            initialIntakeId={params.get("intake") ?? undefined}
            repositories={configuration.configuration.repositories.map(
              (repository) => repository.slug,
            )}
            expectedRevisionId={configuration.revisionId}
            onClose={closeEditor}
            onEnroll={() => navigate("/devices")}
            onSaved={(next) => {
              applyConfiguration(next, "Source desired state published");
              closeEditor();
            }}
          />
        )}
        <RemoveSourceDialog
          source={removeTarget}
          expectedRevisionId={configuration?.revisionId}
          onClose={() => setRemoveTarget(undefined)}
          onRemoved={(next) => {
            applyConfiguration(next, "Source removed from desired state");
            setRemoveTarget(undefined);
            navigate("/sources");
          }}
        />
        {notice && <Toast>{notice}</Toast>}
      </>
    );
  }
  return (
    <>
      <ScreenHeader
        title="Sources"
        description={`${views.length} configured source${views.length === 1 ? "" : "s"}`}
      >
        <Popover
          open={addOpen}
          onOpenChange={setAddOpen}
          label="Add source"
          className="source-add-popover"
          trigger={<button
            className="button primary compact-on-mobile"
            aria-label="Add source"
          >
            <Plus size={16} aria-hidden="true" />
            <span>Add source</span>
          </button>}
        >
          <button onClick={() => {
            setAddOpen(false);
            setEditing("new");
          }}><Radio size={16} /><span><strong>Telemetry</strong><small>Device-collected logs and metrics</small></span></button>
          <button onClick={() => navigate("/sources?adapter=email&section=filters")}><Mail size={16} /><span><strong>Email</strong><small>Mailbox routing filters</small></span></button>
          <button onClick={() => navigate("/sources?adapter=azure-devops&section=filters")}><CircleDot size={16} /><span><strong>Azure DevOps</strong><small>Work-item routing filters</small></span></button>
        </Popover>
        <Tooltip content="Refresh" placement="bottom"><button
          className="icon-button"
          aria-label="Refresh sources"
          onClick={() => void load("manual")}
        >
          <RefreshCw size={17} aria-hidden="true" />
        </button></Tooltip>
      </ScreenHeader>
      <section className="toolbar" aria-label="Source filters">
        <label className="search-control">
          <Search size={16} aria-hidden="true" />
          <span className="sr-only">Search sources</span>
          <input
            value={query}
            onChange={(event) => {
              setQuery(event.target.value);
              setPage(1);
            }}
            placeholder="Search source or capability…"
          />
          {query && (
            <button aria-label="Clear search" onClick={() => setQuery("")}>
              <X size={14} aria-hidden="true" />
            </button>
          )}
        </label>
        <label className="select-control">
          <span className="sr-only">Filter by source status</span>
          <select
            value={status}
            onChange={(event) => {
              setStatus(event.target.value);
              setPage(1);
            }}
          >
            <option value="">All states</option>
            <option value="online">Online</option>
            <option value="idle">Idle</option>
            <option value="paused">Paused</option>
            <option value="offline">Offline</option>
            <option value="disabled">Disabled</option>
          </select>
        </label>
        <SortSelect label="Sort sources" columns={sourceColumns} value={encodeListSort(listSort)} onChange={setSort} />
      </section>
      <section className="list-panel">
        <SortableHeading
          className="list-heading source-grid"
          columns={sourceColumns}
          sort={listSort}
          onSort={(next) => { setSort(encodeListSort(next)); setPage(1); }}
        />
        {error ? (
          <EmptyState
            error
            title="Sources unavailable"
            detail={error}
            onRetry={() => void load("manual")}
          />
        ) : !configuration ? (
          <div className="queue-skeleton">
            <span />
            <span />
            <span />
          </div>
        ) : items.length === 0 ? (
          <EmptyState
            title="No sources match"
            detail="Add a source or try another filter."
          />
        ) : (
          <div className="data-list">
            {items.map(({ health: source, definition, unmanaged, hub }) => (
              <button
                className="data-row source-grid"
                key={source.id}
                aria-label={hub
                  ? `Configure ${source.label}`
                  : `View ${source.label}`}
                onClick={() => navigate(`/sources/${encodeURIComponent(source.id)}`)}
              >
                <span className="signal-cell">
                  <span className={`source-glyph ${source.status}`}>
                    <Radio size={16} aria-hidden="true" />
                  </span>
                  <span>
                    <strong>{source.label}</strong>
                    <small>
                      {hub
                        ? `${hub.adapterId === "email" ? "Email" : hub.adapterId === "odin" ? "Odin" : "Azure DevOps"} routing filter`
                        : definition?.adapterId ?? (unmanaged
                        ? "unmanaged source"
                        : source.id)}
                    </small>
                  </span>
                </span>
                <span className="detail-cell">{source.detail}</span>
                <StateBadge state={source.status} />
                <time>
                  {source.lastActivityAt
                    ? formatDate(source.lastActivityAt)
                    : "No activity"}
                </time>
              </button>
            ))}
          </div>
        )}
        <Pagination
          page={page}
          pageSize={pageSize}
          total={sources.length}
          onPage={setPage}
        />
      </section>
      {activeEditor && configuration && (
        <SourceDialog
          source={activeEditor === "new" ? undefined : activeEditor}
          monitors={monitorTargets}
          initialIntakeId={params.get("intake") ?? undefined}
          repositories={configuration.configuration.repositories.map(
            (repository) => repository.slug,
          )}
          expectedRevisionId={configuration.revisionId}
          onClose={closeEditor}
          onEnroll={() => {
            setEditing(undefined);
            navigate("/devices");
          }}
          onSaved={(next) => {
            applyConfiguration(next, "Source desired state published");
            closeEditor();
          }}
        />
      )}
      <RemoveSourceDialog
        source={removeTarget}
        expectedRevisionId={configuration?.revisionId}
        onClose={() => setRemoveTarget(undefined)}
        onRemoved={(next) => {
          applyConfiguration(next, "Source removed from desired state");
          setRemoveTarget(undefined);
          setParams({});
        }}
      />
      {notice && <Toast>{notice}</Toast>}
    </>
  );
}
