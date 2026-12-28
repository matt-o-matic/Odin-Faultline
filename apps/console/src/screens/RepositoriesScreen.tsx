import type {
  GitHubRepositorySummary,
  RepositoryCatalogResponse,
  RepositoryDesiredState,
} from "@faultline/contracts";
import {
  GitFork,
  RefreshCw,
  Search,
  Settings2,
  X,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { useNavigate, useParams, useSearchParams } from "react-router-dom";
import {
  fetchRepositoryCatalog,
  refreshRepositoryCatalog,
} from "../api.js";
import { Toast } from "../components/overlays.js";
import { ScreenHeader } from "../components/Shell.js";
import {
  EmptyState,
  ListSkeleton,
  Pagination,
} from "../components/ui.js";
import { RefreshGate, type RefreshIntent } from "../refresh-gate.js";
import { useSystem } from "../system.js";
import { CloneDestinationDialog } from "./repositories/CloneDestinationDialog.js";
import { RepositoryDrawer } from "./repositories/RepositoryDrawer.js";
import { RepositoryRow } from "./repositories/RepositoryRow.js";
import {
  isAssignedToStation,
  repositoryBindingCount,
} from "./repositories/repository-bindings.js";
import { decodeListSort, encodeListSort, SortableHeading, SortSelect, sortRows, type SortColumn } from "../components/SortableHeading.js";

type RepositorySortKey = "repository" | "access" | "assignment" | "updated";
const repositoryColumns: SortColumn<RepositorySortKey>[] = [
  { label: "Repository", key: "repository" },
  { label: "Access", key: "access" },
  { label: "Assignment & bindings", key: "assignment", firstDirection: "desc" },
  { label: "Updated", key: "updated", firstDirection: "desc" },
];
const repositorySortKeys = repositoryColumns.flatMap((column) => column.key ? [column.key] : []);

const pageSize = 12;

export function RepositoriesScreen() {
  const [catalog, setCatalog] = useState<RepositoryCatalogResponse>();
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string>();
  const [notice, setNotice] = useState<string>();
  const [query, setQuery] = useState("");
  const [enrollment, setEnrollment] = useState("");
  const [visibility, setVisibility] = useState("");
  const [sort, setSort] = useState(encodeListSort({ key: "updated", direction: "desc" }));
  const [page, setPage] = useState(1);
  const [cloneTarget, setCloneTarget] = useState<GitHubRepositorySummary>();
  const [stationId, setStationId] = useState("");
  const [checkingCheckoutSlug, setCheckingCheckoutSlug] = useState<string>();
  const [params] = useSearchParams();
  const routeParams = useParams<{ owner?: string; name?: string }>();
  const navigate = useNavigate();
  const refreshGate = useRef(new RefreshGate()).current;
  const { revisions } = useSystem();

  const load = async (
    force = false,
    intent: RefreshIntent = "manual",
  ) => {
    setError(undefined);
    if (force) setRefreshing(true);
    else if (!catalog) setLoading(true);
    try {
      await refreshGate.run(intent, async (apiOptions) => {
        const next = await (
          force
            ? refreshRepositoryCatalog(stationId || undefined, apiOptions)
            : fetchRepositoryCatalog(stationId || undefined, apiOptions)
        );
        setCatalog(next);
      });
    } catch (caught) {
      setError(
        caught instanceof Error
          ? caught.message
          : "Repository catalog is unavailable",
      );
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  };

  useEffect(() => {
    void load(false, "automatic");
  }, [revisions.repositories, stationId]);

  const policies = catalog?.configuration.repositories ?? [];
  const policyBySlug = useMemo(
    () => new Map(policies.map((policy) => [policy.slug, policy])),
    [policies],
  );
  const checkoutBySlug = useMemo(
    () => new Map(
      (catalog?.station.checkouts ?? []).map(
        (checkout) => [checkout.repositorySlug, checkout],
      ),
    ),
    [catalog?.station.checkouts],
  );
  const repositories = useMemo(() => mergeRepositories(catalog), [catalog]);
  const selectedStationId = stationId || catalog?.station.id || "";
  const assignedRepositoryCount = useMemo(
    () => policies.filter((policy) =>
      isAssignedToStation(policy, selectedStationId)
    ).length,
    [policies, selectedStationId],
  );
  const selectedStationLabel = catalog?.stations?.find(
    (station) => station.id === selectedStationId,
  )?.label ?? "selected station";
  useEffect(() => {
    if (!checkingCheckoutSlug || !catalog) return;
    const checkout = catalog.station.checkouts.find(
      (candidate) => candidate.repositorySlug === checkingCheckoutSlug,
    );
    if (checkout?.status === "available") {
      setCheckingCheckoutSlug(undefined);
      flash(`${checkout.repositorySlug} is ready at ${checkout.path}.`);
    } else if (
      checkout?.status === "checkout-required"
      || checkout?.status === "failed"
    ) {
      const repository = mergeRepositories(catalog).find(
        (candidate) => candidate.slug === checkingCheckoutSlug,
      );
      setCheckingCheckoutSlug(undefined);
      if (repository) setCloneTarget(repository);
    }
  }, [catalog, checkingCheckoutSlug]);

  const listSort = decodeListSort(sort, repositorySortKeys) ?? { key: "updated" as const, direction: "desc" as const };
  const filtered = useMemo(
    () => sortRows(repositories
      .filter(
        (repository) =>
          !query
          || `${repository.slug} ${repository.description}`
            .toLowerCase()
            .includes(query.toLowerCase()),
      )
      .filter(
        (repository) =>
          !enrollment
          || (enrollment === "assigned") === isAssignedToStation(
            policyBySlug.get(repository.slug),
            selectedStationId,
          ),
      )
      .filter(
        (repository) =>
          !visibility
          || (visibility === "private") === repository.isPrivate,
      ), listSort, {
      repository: (repository) => repository.slug,
      access: (repository) => `${repository.isPrivate ? "private" : "public"}:${repository.viewerPermission}`,
      // Assigned repositories first, then by how many bindings they carry.
      assignment: (repository) =>
        (isAssignedToStation(policyBySlug.get(repository.slug), selectedStationId) ? 1_000 : 0)
        + (catalog ? repositoryBindingCount(catalog.configuration, repository.slug) : 0),
      updated: (repository) => repository.pushedAt,
    }),
    [
      catalog,
      enrollment,
      listSort.direction,
      listSort.key,
      policyBySlug,
      query,
      repositories,
      selectedStationId,
      visibility,
    ],
  );
  const items = filtered.slice((page - 1) * pageSize, page * pageSize);
  const selectedSlug = routeParams.owner && routeParams.name
    ? `${routeParams.owner}/${routeParams.name}`
    : params.get("repository");
  const selected = repositories.find(
    (repository) => repository.slug === selectedSlug,
  );
  const flash = (message: string) => {
    setNotice(message);
    window.setTimeout(() => setNotice(undefined), 3_500);
  };
  const updateDesiredState = (state: RepositoryDesiredState) => {
    setCatalog((current) =>
      current
        ? {
            ...current,
            configuration: state.configuration,
            desiredState: {
              revisionId: state.revisionId,
              authoredAt: state.authoredAt,
              authoredBy: state.authoredBy,
            },
          }
        : current
    );
  };

  if (selected && catalog) {
    return (
      <>
        <RepositoryDrawer
          key={selected.slug}
          repository={selected}
          policy={policyBySlug.get(selected.slug)}
          checkout={checkoutBySlug.get(selected.slug)}
          policies={policies}
          processes={catalog.processes}
          providerRegistrations={catalog.configuration.providerRegistrations}
          stations={catalog.configuration.stations}
          stationStatuses={catalog.stations ?? []}
          monitorSources={catalog.configuration.monitorSources}
          selectedStationId={catalog.station.id}
          checkingCheckout={checkingCheckoutSlug === selected.slug}
          expectedRevisionId={catalog.desiredState.revisionId}
          onClose={() => navigate("/repositories")}
          onChooseClone={() => setCloneTarget(selected)}
          onSelectStation={setStationId}
          onSaved={(state) => {
            updateDesiredState(state);
            const checkout = checkoutBySlug.get(selected.slug);
            const savedPolicy = state.configuration.repositories.find(
              (policy) => policy.slug === selected.slug,
            );
            const assigned = isAssignedToStation(
              savedPolicy,
              catalog.station.id,
            );
            if (assigned && !checkout) setCheckingCheckoutSlug(selected.slug);
            else if (assigned && checkout?.status === "checkout-required") {
              setCloneTarget(selected);
            }
            flash(`${selected.slug} was saved. Relevant agent updates are queued.`);
          }}
          onRemoved={(state) => {
            updateDesiredState(state);
            navigate("/repositories");
            flash(`${selected.slug} was removed from tenant policy.`);
          }}
        />
        {cloneTarget && (
          <CloneDestinationDialog
            repository={cloneTarget}
            stationId={catalog.station.id}
            sourceFolders={catalog.station.sourceFolders}
            expectedRevisionId={catalog.desiredState.revisionId}
            onClose={() => setCloneTarget(undefined)}
            onCloned={async (checkout) => {
              setCloneTarget(undefined);
              await load(true);
              flash(
                checkout.status === "cloning"
                  ? `${checkout.repositorySlug} clone queued on the selected station.`
                  : `${checkout.repositorySlug} is ready at ${checkout.path}.`,
              );
            }}
          />
        )}
        {notice && <Toast>{notice}</Toast>}
      </>
    );
  }

  return (
    <>
      <ScreenHeader
        title="Repositories"
        description={
          catalog
            ? `${repositories.length} visible to ${
                catalog.github.account
                  ? `@${catalog.github.account}`
                  : "this station"
              } · ${assignedRepositoryCount} assigned to ${selectedStationLabel}`
            : "GitHub repositories available to this developer station"
        }
      >
        <button
          className="button secondary compact-on-mobile"
          aria-label="Refresh GitHub repositories"
          disabled={refreshing}
          onClick={() => void load(true)}
        >
          <RefreshCw size={16} aria-hidden="true" />
          <span>Refresh GitHub</span>
        </button>
        <button
          className="button secondary compact-on-mobile"
          aria-label="Manage provider registrations"
          title="Providers"
          onClick={() => navigate("/settings?tab=integrations")}
        >
          <Settings2 size={16} aria-hidden="true" />
          <span>Providers</span>
        </button>
      </ScreenHeader>

      {catalog && (
        <div
          className={`catalog-strip ${
            catalog.github.authenticated ? "connected" : "attention"
          }`}
          role="status"
        >
          <GitFork size={17} aria-hidden="true" />
          <span>
            <strong>
              {catalog.github.authenticated
                ? "GitHub CLI connected"
                : "GitHub CLI needs attention"}
            </strong>
            {catalog.github.detail}
          </span>
          {!catalog.github.authenticated
            && catalog.station.id !== "dev_unavailable"
            && <code>gh auth login</code>}
        </div>
      )}

      <section className="toolbar" aria-label="Repository filters">
        {(catalog?.stations?.length ?? 0) > 1 && (
          <label className="select-control">
            <span className="sr-only">Developer station</span>
            <select
              aria-label="Developer station"
              value={stationId || catalog?.station.id}
              onChange={(event) => setStationId(event.target.value)}
            >
              {catalog?.stations?.map((station) => (
                <option key={station.id} value={station.id}>
                  {station.label}
                  {station.connected ? "" : " (offline)"}
                </option>
              ))}
            </select>
          </label>
        )}
        <label className="search-control">
          <Search size={16} aria-hidden="true" />
          <span className="sr-only">Search repositories</span>
          <input
            value={query}
            onChange={(event) => {
              setQuery(event.target.value);
              setPage(1);
            }}
            placeholder="Search repository or description…"
          />
          {query && (
            <button aria-label="Clear search" onClick={() => setQuery("")}>
              <X size={14} />
            </button>
          )}
        </label>
        <label className="select-control">
          <span className="sr-only">Filter by enrollment</span>
          <select
            value={enrollment}
            onChange={(event) => {
              setEnrollment(event.target.value);
              setPage(1);
            }}
          >
            <option value="">All repos</option>
            <option value="assigned">Assigned to station</option>
            <option value="available">Not assigned</option>
          </select>
        </label>
        <label className="select-control">
          <span className="sr-only">Filter by visibility</span>
          <select
            value={visibility}
            onChange={(event) => {
              setVisibility(event.target.value);
              setPage(1);
            }}
          >
            <option value="">Any visibility</option>
            <option value="private">Private</option>
            <option value="public">Public</option>
          </select>
        </label>
        <SortSelect label="Sort repositories" columns={repositoryColumns} value={encodeListSort(listSort)} onChange={setSort} />
      </section>

      <section className="list-panel">
        <SortableHeading
          className="list-heading repository-grid"
          columns={repositoryColumns}
          sort={listSort}
          onSort={(next) => { setSort(encodeListSort(next)); setPage(1); }}
        />
        {loading
          ? <ListSkeleton />
          : error
            ? (
              <EmptyState
                error
                title="Repository catalog unavailable"
                detail={error}
                onRetry={() => void load()}
              />
            )
            : items.length === 0
              ? (
                <EmptyState
                  title="No repositories match"
                  detail={
                    catalog?.github.authenticated
                      ? "Try another filter or refresh GitHub."
                      : catalog?.github.detail
                        ?? "Connect a developer station, then refresh."
                  }
                />
              )
              : (
                <div className="data-list">
                  {items.map((repository) => (
                    <RepositoryRow
                      key={repository.slug}
                      repository={repository}
                      policy={policyBySlug.get(repository.slug)}
                      assigned={isAssignedToStation(
                        policyBySlug.get(repository.slug),
                        selectedStationId,
                      )}
                      bindingCount={catalog
                        ? repositoryBindingCount(
                          catalog.configuration,
                          repository.slug,
                        )
                        : 0}
                      onSelect={() => navigate(`/repositories/${repository.slug}`)}
                    />
                  ))}
                </div>
              )}
        <Pagination
          page={page}
          pageSize={pageSize}
          total={filtered.length}
          onPage={setPage}
        />
      </section>

      {cloneTarget && catalog && (
        <CloneDestinationDialog
          repository={cloneTarget}
          stationId={catalog.station.id}
          sourceFolders={catalog.station.sourceFolders}
          expectedRevisionId={catalog.desiredState.revisionId}
          onClose={() => setCloneTarget(undefined)}
          onCloned={async (checkout) => {
            setCloneTarget(undefined);
            await load(true);
            flash(
              checkout.status === "cloning"
                ? `${checkout.repositorySlug} clone queued on the selected station.`
                : `${checkout.repositorySlug} is ready at ${checkout.path}.`,
            );
          }}
        />
      )}
      {notice && <Toast>{notice}</Toast>}
    </>
  );
}

function mergeRepositories(
  catalog: RepositoryCatalogResponse | undefined,
): GitHubRepositorySummary[] {
  if (!catalog) return [];
  const repositories = new Map(
    catalog.repositories.map((repository) => [repository.slug, repository]),
  );
  for (const policy of catalog.configuration.repositories) {
    if (repositories.has(policy.slug)) continue;
    repositories.set(policy.slug, {
      slug: policy.slug,
      description: "Configured centrally; not returned by GitHub discovery",
      isPrivate: true,
      url: `https://github.com/${policy.slug}`,
      defaultBranch: policy.defaultBranch,
      pushedAt: "1970-01-01T00:00:00.000Z",
      viewerPermission: "UNKNOWN",
    });
  }
  return [...repositories.values()];
}
