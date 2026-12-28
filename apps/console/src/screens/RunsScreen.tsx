import {
  incidentRepositorySlug,
  RunModeSchema,
  type ApprovalRecord,
  type RunDetail,
} from "@faultline/contracts";
import type { RunListResponse, RunRecord } from "../api.js";
import {
  ArrowLeft,
  RefreshCw,
  Search,
  Trash2,
  X,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useEntityRevision } from "../entity-revision.js";
import { useNavigate, useParams, useSearchParams } from "react-router-dom";
import {
  cancelRun,
  cleanupRunWorkspace,
  cleanupQueuedRuns,
  fetchRun,
  fetchRuns,
  resolvePossibleDuplicate,
  runStates,
  setRunPriority,
} from "../api.js";
import { retryInvestigation } from "../investigation-launch-api.js";
import {
  acceptRunWork,
  followUpRun,
  pauseRunAfterTurn,
  resumeRunAutomation,
  revalidateRun,
  setRunPrBabysitting,
  steerRun,
  stopRunNow,
  submitRunCurrentWork,
} from "./run-conversation-api.js";
import { Dialog } from "../components/Dialog.js";
import { InvestigationLaunchDialog } from "../components/InvestigationLaunchDialog.js";
import { Toast, Tooltip } from "../components/overlays.js";
import { ScreenHeader } from "../components/Shell.js";
import { StateFilter } from "../components/StateFilter.js";
import { RefreshGate, type RefreshIntent } from "../refresh-gate.js";
import { useRevisionRefresh } from "../revision-refresh.js";
import { useSystem } from "../system.js";
import {
  readStoredListFilters,
  writeStoredListFilters,
} from "../list-filter-storage.js";
import { ApprovalDecisionDialog } from "./approvals/ApprovalDecisionDialog.js";
import {
  RunWorkspace,
  type RunWorkspaceTab,
} from "./runs/RunWorkspace.js";
import { RunArchiveDialog } from "./runs/RunArchiveDialog.js";
import { RunDeleteDialog } from "./runs/RunDeleteDialog.js";
import { RunListPanel } from "./runs/RunListPanel.js";

import type { WorkspaceCleanupResult } from "./runs/WorkspaceCleanupResults.js";
import { SortSelect } from "../components/SortableHeading.js";
import { isRunSort, runColumns, runSortPresets } from "./runs/run-sort.js";

const empty: RunListResponse = { items: [], page: 1, pageSize: 12, total: 0 };
const filterStorageKey = "faultline.runs.filters.v1";

export function RunsScreen({ embeddedRunId, incidentId, modelComparison }: { embeddedRunId?: string; incidentId?: string; modelComparison?: ReactNode } = {}) {
  const { runId } = useParams();
  const navigate = useNavigate();
  const { revisions } = useSystem();
  const [params, updateParams] = useSearchParams();
  const setParams = (value: Record<string, string>) => {
    if (runId && !incidentId) {
      const { run, ...query } = value;
      navigate(run ? `/runs/${encodeURIComponent(run)}?${new URLSearchParams(query)}` : "/runs");
    } else updateParams(value);
  };
  const initialFilters = useRef(readRunFilters()).current;
  const [data, setData] = useState(empty);
  const [query, setQuery] = useState(initialFilters.query);
  const [states, setStates] = useState(initialFilters.states);
  const [modes, setModes] = useState(initialFilters.modes);
  const [sort, setSort] = useState(initialFilters.sort);
  const [workspaceView, setWorkspaceView] = useState(initialFilters.workspace);
  const [cleanupResultsOpen, setCleanupResultsOpen] = useState(false);
  const [cleanupResults, setCleanupResults] = useState<WorkspaceCleanupResult[]>([]);
  const [archiveView, setArchiveView] = useState(initialFilters.archived);
  const [page, setPage] = useState(1);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string>();
  const [detail, setDetail] = useState<RunDetail>();
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState<string>();
  const [action, setAction] = useState<{
    run: RunRecord;
    type: "cancel" | "retry";
  }>();
  const [cleanup, setCleanup] = useState<RunRecord | "all">();
  const [workspaceCleanup, setWorkspaceCleanup] = useState<RunRecord>();
  const [archiveRun, setArchiveRun] = useState<RunRecord>();
  const [deleteRun, setDeleteRun] = useState<RunRecord>();
  const [notice, setNotice] = useState<string>();
  const [approvalDecision, setApprovalDecision] = useState<{
    approval: ApprovalRecord;
    decision: "approved" | "rejected";
  }>();
  const [duplicateDecision, setDuplicateDecision] = useState<{
    run: RunRecord;
    decision: "novel" | "duplicate" | "reopen" | "new-issue";
    reference?: RunRecord["duplicateCandidates"][number];
  }>();
  const refreshGate = useRef(new RefreshGate()).current;
  const selectedId = runId ?? params.get("run") ?? embeddedRunId;
  const detailRefreshGate = useMemo(() => new RefreshGate(), [selectedId, incidentId]);
  const activeDetailGate = useRef(detailRefreshGate);
  activeDetailGate.current = detailRefreshGate;
  const tabValue = params.get("tab");
  const activeTab: RunWorkspaceTab = (
    tabValue === "codex"
    || tabValue === "changes"
    || tabValue === "verification"
    || tabValue === "related"
  ) ? tabValue : "overview";
  const selected = detail ? runRecord(detail) : undefined;
  const detailRevision = useEntityRevision({ runId: selectedId, incidentId, agentId: detail?.job.claimedBy });
  useEffect(() => {
    writeStoredListFilters(filterStorageKey, {
      query,
      states,
      modes,
      sort,
      archived: archiveView,
      workspace: workspaceView,
    });
  }, [archiveView, query, sort, states, modes, workspaceView]);
  useEffect(() => {
    if (!notice) return;
    const timeout = window.setTimeout(() => setNotice(undefined), 5_000);
    return () => window.clearTimeout(timeout);
  }, [notice]);
  const refresh = useCallback(async (intent: RefreshIntent = "manual") => {
    if (incidentId) return;
    if (intent === "manual") setLoading(true);
    try {
      await refreshGate.run(intent, async (apiOptions) => {
        setData(await fetchRuns({
          query,
          states,
          modes,
          sort,
          page,
          archived: archiveView,
          workspace: workspaceView,
        }, apiOptions));
        setError(undefined);
      });
    } catch (caught) {
      setError(
        caught instanceof Error ? caught.message : "Unable to load runs",
      );
    } finally {
      if (!refreshGate.running) setLoading(false);
    }
  }, [archiveView, incidentId, page, query, refreshGate, sort, states, modes, workspaceView]);
  useRevisionRefresh(revisions.runs, refresh);
  const refreshDetail = useCallback(async (intent: RefreshIntent = "manual") => {
    if (!selectedId) {
      setDetail(undefined);
      setDetailError(undefined);
      return;
    }
    setDetail((current) =>
      current?.job.id === selectedId && (!incidentId || current.incident.id === incidentId
        || current.job.combinedIncidentIds?.includes(incidentId)) ? current : undefined);
    if (intent === "manual") setDetailLoading(true);
    try {
      await detailRefreshGate.run(intent, async (apiOptions) => {
        const next = await fetchRun(selectedId, apiOptions);
        if (activeDetailGate.current !== detailRefreshGate) return;
        if (incidentId && next.incident.id !== incidentId && !next.job.combinedIncidentIds?.includes(incidentId)) throw new Error("This run belongs to another incident.");
        setDetail(next);
        setDetailError(undefined);
      });
    } catch (caught) {
      if (activeDetailGate.current !== detailRefreshGate) return;
      setDetailError(
        caught instanceof Error ? caught.message : "Unable to load run",
      );
    } finally {
      if (activeDetailGate.current === detailRefreshGate && !detailRefreshGate.running) setDetailLoading(false);
    }
  }, [detailRefreshGate, incidentId, selectedId]);
  useRevisionRefresh(
    detailRevision,
    refreshDetail,
    { changeIntent: "manual", minimumIntervalMilliseconds: 2_000 },
  );
  if (selectedId) {
    return (
      <>
        {!incidentId && <ScreenHeader
          title={detail?.incident.title ?? "Investigation run"}
          description={detail
            ? `${detail.job.repositorySlug ?? incidentRepositorySlug(detail.incident) ?? "Unmapped repository"} · ${detail.job.id}`
            : selectedId}
        >
          <button
            className="button secondary compact-on-mobile"
            aria-label="All runs"
            onClick={() => navigate("/runs")}
          >
            <ArrowLeft size={16} aria-hidden="true" />
            <span>All runs</span>
          </button>
          <Tooltip content="Refresh" placement="bottom">
            <button
              className="icon-button"
              aria-label="Refresh run"
              onClick={() => void refreshDetail("manual")}
            >
              <RefreshCw size={17} />
            </button>
          </Tooltip>
        </ScreenHeader>}
        <RunWorkspace
          detail={detail}
          activityRevision={detailRevision}
          loading={detailLoading}
          error={detailError}
          activeTab={activeTab}
          modelComparison={modelComparison}
          onAction={(type) => {
            if (selected) setAction({ run: selected, type });
          }}
          onApprovalDecision={(decision) => {
            if (detail?.approval) {
              setApprovalDecision({
                approval: detail.approval,
                decision,
              });
            }
          }}
          onCleanup={() => {
            if (selected) setCleanup(selected);
          }}
          onDuplicateDecision={(decision, reference) => {
            if (selected) {
              setDuplicateDecision({ run: selected, decision, reference });
            }
          }}
          onPriority={async (priority) => {
            if (!selected) return;
            await setRunPriority(selected.id, priority);
            setNotice("Priority updated");
            await Promise.all([refresh(), refreshDetail()]);
          }}
          onSteer={async (message) => {
            if (!selected) return;
            await steerRun(selected.id, message);
            setNotice("Steering message queued");
          }}
          onFollowUp={async (message) => {
            if (!selected) return;
            await followUpRun(selected.id, message);
            setNotice("Engine follow-up queued");
            await refreshDetail();
          }}
          onPrBabysitting={async (enabled) => {
            if (!selected) return;
            const { job } = await setRunPrBabysitting(selected.id, enabled);
            setDetail((current) => current?.job.id === job.id ? { ...current, job } : current);
            await refreshDetail();
          }}
          onRevalidate={async () => {
            if (!selected) return;
            await revalidateRun(selected.id);
            setNotice("Workspace verification queued");
            await Promise.all([refresh(), refreshDetail()]);
          }}
          onAcceptVerification={async () => {
            if (!selected) return;
            await revalidateRun(selected.id, "accept");
            setNotice("Verification accepted; orchestration will continue");
            await Promise.all([refresh(), refreshDetail()]);
          }}
          onAcceptWork={async () => {
            if (!selected) return;
            await acceptRunWork(selected.id);
            setNotice("Work accepted; waiting for the pull request to merge");
            await Promise.all([refresh(), refreshDetail()]);
          }}
          onSubmitCurrentWork={async (idempotencyKey) => {
            if (!selected) return;
            await submitRunCurrentWork(selected.id, idempotencyKey);
            setNotice("Submission of the current work queued");
            await Promise.all([refresh(), refreshDetail()]);
          }}
          onPauseAfterTurn={async () => {
            if (!selected) return;
            await pauseRunAfterTurn(selected.id);
            setNotice("T3 automation will pause after the active turn");
            await refreshDetail();
          }}
          onStopNow={async () => {
            if (!selected) return;
            await stopRunNow(selected.id);
            setNotice("The active T3 turn is being interrupted");
            await Promise.all([refresh(), refreshDetail()]);
          }}
          onResumeAutomation={async () => {
            if (!selected) return;
            await resumeRunAutomation(selected.id);
            setNotice("T3 automation resume queued");
            await Promise.all([refresh(), refreshDetail()]);
          }}
          onRefreshDetail={async () => {
            await refreshDetail();
          }}
          onWorkspaceCleanup={() => {
            if (selected) setWorkspaceCleanup(selected);
          }}
          onArchive={() => {
            if (selected) setArchiveRun(selected);
          }}
          onDelete={() => {
            if (selected) setDeleteRun(selected);
          }}
          onTab={(tab) => setParams({
            ...(incidentId ? { section: "investigation" } : {}),
            run: selectedId,
            ...(tab === "overview" ? {} : { tab }),
          })}
          onRetryLoad={() => void refreshDetail("manual")}
        />
        <RunActionDialog
          value={action}
          onClose={() => setAction(undefined)}
          onComplete={async (message, nextRunId) => {
            setAction(undefined);
            setNotice(message);
            if (nextRunId && nextRunId !== selectedId) {
              setParams({
                ...(incidentId ? { section: "investigation" } : {}),
                run: nextRunId,
                ...(activeTab === "overview" ? {} : { tab: activeTab }),
              });
              await refresh();
              return;
            }
            await Promise.all([refresh(), refreshDetail()]);
          }}
        />
        <QueueCleanupDialog
          value={cleanup}
          onClose={() => setCleanup(undefined)}
          onComplete={async (removed) => {
            setCleanup(undefined);
            setParams({});
            setNotice(
              `${removed} queued investigation${removed === 1 ? "" : "s"} removed`,
            );
            await refresh();
          }}
        />
        <WorkspaceCleanupDialog
          value={workspaceCleanup}
          onClose={() => setWorkspaceCleanup(undefined)}
          onComplete={async () => {
            setWorkspaceCleanup(undefined);
            setNotice("Engine workspace cleanup queued");
            await Promise.all([refresh(), refreshDetail()]);
          }}
        />
        <RunArchiveDialog
          run={archiveRun}
          onClose={() => setArchiveRun(undefined)}
          onComplete={async (archived) => {
            setArchiveRun(undefined);
            setParams({});
            setNotice(archived ? "Run archived" : "Run restored");
            await refresh();
          }}
        />
        <RunDeleteDialog
          run={deleteRun}
          onClose={() => setDeleteRun(undefined)}
          onComplete={async (artifactsQueued) => {
            setDeleteRun(undefined);
            setParams({});
            setNotice(
              artifactsQueued
                ? `Run deleted; ${artifactsQueued} artifact deletion${artifactsQueued === 1 ? "" : "s"} queued`
                : "Run deleted",
            );
            await refresh();
          }}
        />
        <DuplicateDecisionDialog
          value={duplicateDecision}
          onClose={() => setDuplicateDecision(undefined)}
          onComplete={async (message) => {
            setDuplicateDecision(undefined);
            setNotice(message);
            await Promise.all([refresh(), refreshDetail()]);
          }}
        />
        <ApprovalDecisionDialog
          value={approvalDecision}
          onClose={() => setApprovalDecision(undefined)}
          onComplete={async () => {
            const decision = approvalDecision?.decision;
            setApprovalDecision(undefined);
            setNotice(
              decision === "approved"
                ? "Publication approved"
                : "Publication rejected",
            );
            await Promise.all([refresh(), refreshDetail("manual")]);
          }}
        />
        {notice && <Toast>{notice}</Toast>}
      </>
    );
  }
  return (
    <>
      <ScreenHeader
        title="Runs"
        description={`${data.total} developer investigation${data.total === 1 ? "" : "s"}`}
      >
        <button className="button secondary" onClick={() => setCleanup("all")}>
          <Trash2 size={15} />
          Clean queue
        </button>
        <Tooltip content="Refresh" placement="bottom"><button
          className="icon-button"
          aria-label="Refresh runs"
          onClick={() => void refresh("manual")}
        >
          <RefreshCw size={17} />
        </button></Tooltip>
      </ScreenHeader>
      <section className="toolbar" aria-label="Run filters">
        <label className="search-control">
          <Search size={16} />
          <span className="sr-only">Search runs</span>
          <input
            value={query}
            onChange={(event) => {
              setQuery(event.target.value);
              setPage(1);
            }}
            placeholder="Search incident, repository, run ID…"
          />
          {query && (
            <button aria-label="Clear search" onClick={() => setQuery("")}>
              <X size={14} />
            </button>
          )}
        </label>
        <StateFilter label="Filter run modes" values={RunModeSchema.options} selected={modes}
          defaultLabel="All modes" selectionNoun="modes"
          onChange={(values) => { setModes(values); setPage(1); }} />
        <StateFilter
          label="Filter run states"
          values={runStates}
          selected={states}
          onChange={(values) => {
            setStates(values);
            setPage(1);
          }}
        />
        <label className="select-control">
          <span className="sr-only">Filter by archive state</span>
          <select
            value={archiveView}
            onChange={(event) => {
              setArchiveView(event.target.value as typeof archiveView);
              setPage(1);
            }}
          >
            <option value="exclude">Unarchived runs</option>
            <option value="only">Archived runs</option>
            <option value="include">All runs</option>
          </select>
        </label>
        <label className="select-control">
          <span className="sr-only">Filter worktrees</span>
          <select value={workspaceView} onChange={(event) => { setWorkspaceView(event.target.value); setPage(1); }}>
            <option value="">All worktree states</option>
            <option value="retained">Retained worktrees</option>
            <option value="cleanup-pending">Deletion pending</option>
            <option value="removed">Deleted worktrees</option>
            <option value="missing">Missing worktrees</option>
            <option value="unknown">Worktree not reported</option>
          </select>
        </label>
        <SortSelect label="Sort runs" columns={runColumns} presets={runSortPresets} desktop value={sort} onChange={(value) => { setSort(value); setPage(1); }} />
      </section>
      <RunListPanel
        key={JSON.stringify([query, states, modes, sort, archiveView, workspaceView])}
        cleanupResults={cleanupResults} onCleanupResults={setCleanupResults}
        cleanupResultsOpen={cleanupResultsOpen} onCleanupResultsOpen={setCleanupResultsOpen}
        data={data} loading={loading} error={error} page={page}
        onPage={setPage} onOpen={(run) => setParams({ run: run.id })}
        sort={sort} onSort={(value) => { setSort(value); setPage(1); }}
        onRefresh={refresh} onNotice={setNotice}
      />
      <RunActionDialog
        value={action}
        onClose={() => setAction(undefined)}
        onComplete={async (message) => {
          setAction(undefined);
          setParams({});
          setNotice(message);
          await refresh();
        }}
      />
      <QueueCleanupDialog
        value={cleanup}
        onClose={() => setCleanup(undefined)}
        onComplete={async (removed) => {
          setCleanup(undefined);
          setParams({});
          setNotice(
            `${removed} queued investigation${removed === 1 ? "" : "s"} removed`,
          );
          await refresh();
        }}
      />
      <DuplicateDecisionDialog
        value={duplicateDecision}
        onClose={() => setDuplicateDecision(undefined)}
        onComplete={async (message) => {
          setDuplicateDecision(undefined);
          setParams({});
          setNotice(message);
          await refresh();
        }}
      />
      <RunArchiveDialog
        run={archiveRun}
        onClose={() => setArchiveRun(undefined)}
        onComplete={async (archived) => {
          setArchiveRun(undefined);
          setNotice(archived ? "Run archived" : "Run restored");
          await refresh();
        }}
      />
      <RunDeleteDialog
        run={deleteRun}
        onClose={() => setDeleteRun(undefined)}
        onComplete={async (artifactsQueued) => {
          setDeleteRun(undefined);
          setNotice(
            artifactsQueued
              ? `Run deleted; ${artifactsQueued} artifact deletion${artifactsQueued === 1 ? "" : "s"} queued`
              : "Run deleted",
          );
          await refresh();
        }}
      />
      {notice && <Toast>{notice}</Toast>}
    </>
  );
}

function runRecord(detail: RunDetail): RunRecord {
  return {
    ...detail.job,
    incident: {
      id: detail.incident.id,
      title: detail.incident.title,
      service: detail.incident.error.service,
      repository: detail.job.repositorySlug
        ?? incidentRepositorySlug(detail.incident),
      severity: detail.incident.severity,
    },
  };
}

function readRunFilters(): {
  modes: string[];
  query: string;
  states: string[];
  sort: string;
  workspace: string;
  archived: "exclude" | "only" | "include";
} {
  const stored = readStoredListFilters(filterStorageKey);
  const validStates = new Set<string>(runStates);
  const validSorts = new Set(["newest", "priority", "oldest"]);
  const archived = stored.archived === "only" || stored.archived === "include"
    ? stored.archived
    : "exclude";
  return {
    modes: Array.isArray(stored.modes) ? stored.modes.filter((value): value is string => typeof value === "string" && RunModeSchema.safeParse(value).success) : [],
    workspace: ["retained", "cleanup-pending", "removed", "missing", "unknown"].includes(String(stored.workspace)) ? String(stored.workspace) : "",
    query: typeof stored.query === "string" ? stored.query : "",
    states: Array.isArray(stored.states)
      ? stored.states.filter((value): value is string =>
          typeof value === "string" && validStates.has(value))
      : [],
    sort: typeof stored.sort === "string" && (validSorts.has(stored.sort) || isRunSort(stored.sort))
      ? stored.sort
      : "newest",
    archived,
  };
}

function DuplicateDecisionDialog({
  value,
  onClose,
  onComplete,
}: {
  value?: {
    run: RunRecord;
    decision: "novel" | "duplicate" | "reopen" | "new-issue";
    reference?: RunRecord["duplicateCandidates"][number];
  };
  onClose(): void;
  onComplete(message: string): Promise<void>;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  if (!value) return null;
  const novel = value.decision === "novel";
  const reopen = value.decision === "reopen";
  const newIssue = value.decision === "new-issue";
  const submit = async () => {
    setBusy(true);
    try {
      await resolvePossibleDuplicate(
        value.run.id,
        value.decision,
        value.reference,
      );
      await onComplete(
        novel
          ? "Incident returned to the investigation queue"
          : reopen
            ? "Resolved issue queued for reopening and fresh investigation"
            : newIssue
              ? "Fresh investigation queued with a new issue"
          : "Incident linked to the existing tracker item",
      );
    } catch (caught) {
      setError(
        caught instanceof Error ? caught.message : "Duplicate decision failed",
      );
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog
      open
      title={
        novel
          ? "Investigate as a novel error?"
          : reopen
            ? "Reopen this issue and investigate?"
            : newIssue
              ? "Investigate with a new issue?"
          : "Confirm existing tracker item?"
      }
      description={
        novel
          ? "The run returns to the tenant queue. It will repeat the tracker search at claim time, then may spend engine capacity."
          : reopen
            ? `Faultline will reopen ${value.reference?.title ?? value.reference?.url ?? "the resolved issue"}, record the recurrence, and start a fresh investigation.`
            : newIssue
              ? `Faultline will leave ${value.reference?.title ?? value.reference?.url ?? "the resolved issue"} closed, create a new issue through the existing publication flow, and investigate from scratch.`
          : `Faultline will stop this run as a duplicate of ${value.reference?.title ?? value.reference?.url ?? "the selected item"}.`
      }
      onClose={onClose}
    >
      {error && (
        <div className="callout warning">
          <p>{error}</p>
        </div>
      )}
      <div className="dialog-actions">
        <button className="button secondary" onClick={onClose}>
          Keep on hold
        </button>
        <button
          className="button primary"
          disabled={busy}
          onClick={() => void submit()}
        >
          Confirm decision
        </button>
      </div>
    </Dialog>
  );
}

function RunActionDialog({
  value,
  onClose,
  onComplete,
}: {
  value?: { run: RunRecord; type: "cancel" | "retry" };
  onClose(): void;
  onComplete(message: string, nextRunId?: string): Promise<void>;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  if (!value) return null;
  const cancel = value.type === "cancel";
  if (!cancel) {
    return (
      <InvestigationLaunchDialog
        open
        incidentId={value.run.incident.id}
        jobId={value.run.id}
        mode="restart"
        onClose={onClose}
        onSubmit={async (input) => {
          const retried = await retryInvestigation(value.run.id, input);
          await onComplete("Investigation requeued", retried.id);
        }}
      />
    );
  }
  const submit = async () => {
    setBusy(true);
    try {
      await cancelRun(value.run.id);
      await onComplete("Cancellation requested");
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Run action failed");
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog
      open
      title="Cancel investigation?"
      description="Faultline will stop the active engine turn when the assigned station receives the command."
      onClose={onClose}
    >
      {error && (
        <div className="callout warning">
          <p>{error}</p>
        </div>
      )}
      <div className="dialog-actions">
        <button className="button secondary" onClick={onClose}>
          Keep current state
        </button>
        <button
          className="button danger"
          disabled={busy}
          onClick={() => void submit()}
        >
          Cancel run
        </button>
      </div>
    </Dialog>
  );
}

function QueueCleanupDialog({
  value,
  onClose,
  onComplete,
}: {
  value?: RunRecord | "all";
  onClose(): void;
  onComplete(removed: number): Promise<void>;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  if (!value) return null;
  const all = value === "all";
  const submit = async () => {
    setBusy(true);
    try {
      const result = await cleanupQueuedRuns(
        all
          ? { scope: "all" }
          : { scope: "selected", jobIds: [value.id] },
      );
      await onComplete(result.removed);
    } catch (caught) {
      setError(
        caught instanceof Error ? caught.message : "Queue cleanup failed",
      );
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog
      open
      title={
        all
          ? "Clean the investigation queue?"
          : "Remove this queued investigation?"
      }
      description={
        all
          ? "This removes every currently unclaimed investigation for your tenant. Active work is not affected."
          : "The incident remains available for review, but this unclaimed work item will no longer be assigned."
      }
      onClose={onClose}
    >
      {error && (
        <div className="callout warning">
          <p>{error}</p>
        </div>
      )}
      <div className="dialog-actions">
        <button className="button secondary" onClick={onClose}>
          Keep queued work
        </button>
        <button
          className="button danger"
          disabled={busy}
          onClick={() => void submit()}
        >
          {all
              ? "Remove unclaimed work"
              : "Remove from queue"}
        </button>
      </div>
    </Dialog>
  );
}

function WorkspaceCleanupDialog({
  value,
  onClose,
  onComplete,
}: {
  value?: RunRecord;
  onClose(): void;
  onComplete(): Promise<void>;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  if (!value) return null;
  const submit = async () => {
    setBusy(true);
    setError(undefined);
    try {
      await cleanupRunWorkspace(value.id);
      await onComplete();
    } catch (caught) {
      setError(
        caught instanceof Error
          ? caught.message
          : "Workspace cleanup failed",
      );
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog
      open
      title="Delete retained engine workspace?"
      description="This removes the isolated worktree from the owning developer station. The engine transcript and retained artifacts remain available, but this task can no longer be resumed from the Hub."
      onClose={onClose}
    >
      {error && (
        <div className="callout warning">
          <p>{error}</p>
        </div>
      )}
      <div className="dialog-actions">
        <button className="button secondary" onClick={onClose}>
          Keep workspace
        </button>
        <button
          className="button danger"
          disabled={busy}
          onClick={() => void submit()}
        >
          Delete workspace
        </button>
      </div>
    </Dialog>
  );
}
