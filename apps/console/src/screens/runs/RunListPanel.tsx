import { portalRolesAllow } from "@faultline/contracts";
import { TerminalSquare, Trash2 } from "lucide-react";
import { useEffect, useRef, useState, type Dispatch, type SetStateAction } from "react";
import { cleanupRunWorkspace, type RunListResponse, type RunRecord } from "../../api.js";
import { useAuth } from "../../auth.js";
import { withApiActivity } from "../../api-activity.js";
import { Dialog } from "../../components/Dialog.js";
import { EmptyState, ListSkeleton, Pagination, relativeTime, StateBadge } from "../../components/ui.js";
import { CostCell } from "../../components/CostEstimate.js";

import { WorkspaceCleanupResults, worktreeLabels, type WorkspaceCleanupResult } from "./WorkspaceCleanupResults.js";
import { encodeListSort, SortableHeading } from "../../components/SortableHeading.js";
import { runColumns, runHeadingSort } from "./run-sort.js";

function canDeleteWorkspace(run: RunRecord): boolean {
  return ["duplicate", "possible-duplicate", "blocked", "cancelled", "failed", "complete"].includes(run.state)
    && run.engineWorkspace?.status === "retained"
    && !run.pendingEngineFollowUp && !run.pendingVerificationResume && !run.pendingOperatorSubmission;
}

export function RunListPanel({
  data, loading, error, page, onPage, onOpen, onRefresh, onNotice, cleanupResults, onCleanupResults, cleanupResultsOpen, onCleanupResultsOpen, sort, onSort,
}: {
  /** The list's sort: a preset or an encoded column sort. */
  sort: string;
  onSort(sort: string): void;
  data: RunListResponse;
  cleanupResults: WorkspaceCleanupResult[];
  cleanupResultsOpen: boolean;
  onCleanupResultsOpen(open: boolean): void;
  onCleanupResults: Dispatch<SetStateAction<WorkspaceCleanupResult[]>>;
  loading: boolean;
  error?: string;
  page: number;
  onPage(page: number): void;
  onOpen(run: RunRecord): void;
  onRefresh(): Promise<void>;
  onNotice(message: string): void;
}) {
  const { auth } = useAuth();
  const selectable = auth.state === "authenticated" && portalRolesAllow(
    auth.user.roles ?? (auth.method === "local" ? ["tenant-admin"] : []), ["investigations:manage"],
  );
  const [selected, setSelected] = useState<Map<string, RunRecord>>(new Map());
  const [confirm, setConfirm] = useState<RunRecord[]>();
  const [busy, setBusy] = useState(false);
  const selectAll = useRef<HTMLInputElement>(null);
  const eligible = data.items.filter(canDeleteWorkspace);
  const selectedOnPage = eligible.filter((run) => selected.has(run.id)).length;
  useEffect(() => {
    if (selectAll.current) selectAll.current.indeterminate = selectedOnPage > 0 && selectedOnPage < eligible.length;
  }, [eligible.length, selectedOnPage]);
  useEffect(() => {
    setSelected((current) => {
      const next = new Map(current);
      for (const run of data.items) {
        if (!canDeleteWorkspace(run)) next.delete(run.id);
        else if (next.has(run.id)) next.set(run.id, run);
      }
      return next;
    });
  }, [data.items]);
  const submit = async () => {
    if (!confirm || busy) return;
    setBusy(true);
    setConfirm(undefined);
    onCleanupResultsOpen(true);
    onCleanupResults((current) => [
      ...current.filter((item) => !confirm.some((run) => run.id === item.run.id)),
      ...confirm.map((run) => ({ run, status: "requesting" as const })),
    ]);
    const queued: string[] = [];
    try {
      await withApiActivity(async (signal) => {
        for (const run of confirm) {
          signal.throwIfAborted();
          try {
            await cleanupRunWorkspace(run.id, { signal });
            queued.push(run.id);
            onCleanupResults((current) => current.map((item) => item.run.id === run.id ? { run, status: "waiting" } : item));
          } catch (caught) {
            signal.throwIfAborted();
            const message = caught instanceof Error ? caught.message : "Cleanup could not be queued.";
            onCleanupResults((current) => current.map((item) => item.run.id === run.id ? { run, status: "failed", message } : item));
          }
        }
      });
    } catch (caught) {
      const message = caught instanceof Error ? caught.message : "Cleanup could not be queued.";
      onCleanupResults((current) => current.map((item) => item.status === "requesting" ? { ...item, status: "failed", message } : item));
    } finally {
      setBusy(false);
    }
    setSelected((current) => {
      const next = new Map(current);
      for (const id of queued) next.delete(id);
      return next;
    });
    await onRefresh();
  };
  const batchPending = cleanupResults.some((item) => item.status === "waiting" || item.status === "requesting");
  return <>
    <WorkspaceCleanupResults results={cleanupResults} onResults={onCleanupResults} busy={busy}
      open={cleanupResultsOpen} onClose={() => onCleanupResultsOpen(false)} onNotice={onNotice}
      onRetry={(runs) => { onCleanupResultsOpen(false); setConfirm(runs); }} />
    {cleanupResults.length > 0 && !cleanupResultsOpen && <button className="button secondary cleanup-results-trigger"
      onClick={() => onCleanupResultsOpen(true)}>Worktree deletion results</button>}
    {selectable && selected.size > 0 && <section className="bulk-action-bar" aria-label="Bulk run actions">
      <strong>{selected.size} selected{selected.size === 100 ? " · Batch limit reached" : ""}</strong>
      <span className="bulk-action-spacer" />
      <button className="button danger" disabled={busy || batchPending} onClick={() => { onCleanupResults([]); setConfirm([...selected.values()]); }}>
        <Trash2 size={15} aria-hidden="true" /> Delete worktrees
      </button>
      <button className="button secondary" onClick={() => setSelected(new Map())}>Clear selection</button>
    </section>}
    <section className="list-panel">
      <div className={selectable ? "run-selection-heading" : undefined}>
        {selectable && <label className="row-selection heading-selection">
          <input ref={selectAll} type="checkbox" aria-label="Select all eligible runs on this page"
            checked={eligible.length > 0 && selectedOnPage === eligible.length} disabled={busy || loading || Boolean(error) || !eligible.length || (selected.size >= 100 && selectedOnPage === 0)}
            onChange={(event) => {
              const checked = event.target.checked;
              setSelected((current) => {
                const next = new Map(current);
                for (const run of eligible) { if (checked && next.size < 100) next.set(run.id, run); else if (!checked) next.delete(run.id); }
                return next;
              });
            }} />
        </label>}
        <SortableHeading className="list-heading run-grid" columns={runColumns} sort={runHeadingSort(sort)} onSort={(next) => onSort(encodeListSort(next))} />
        {selectable && <span className="mobile-selection-label">Select worktrees on this page</span>}
      </div>
      {loading ? <ListSkeleton /> : error ? <EmptyState error title="Runs unavailable" detail={error} onRetry={() => void onRefresh()} />
        : !data.items.length ? <EmptyState title="No investigation runs" detail="Queue an eligible incident to start the developer agent." />
        : <div className="data-list">{data.items.map((run) => <div className={`${selectable ? "run-selection-row" : ""}${selected.has(run.id) ? " is-selected" : ""}`} key={run.id}>
          {selectable && <label className="row-selection">
            <input type="checkbox" aria-label={`Select worktree for ${run.id}`} checked={selected.has(run.id)} disabled={!canDeleteWorkspace(run) || busy || (selected.size >= 100 && !selected.has(run.id))}
              onChange={(event) => {
                const checked = event.target.checked;
                setSelected((current) => { const next = new Map(current); if (checked) next.set(run.id, run); else next.delete(run.id); return next; });
              }} />
          </label>}
          <button className="data-row run-grid" onClick={() => onOpen(run)}>
            <span className="signal-cell"><TerminalSquare size={16} aria-hidden="true" /><span><strong>{run.incident.title}</strong><small>{run.id}</small></span></span>
            <span className="service-cell"><strong>{run.incident.repository ?? "Unmapped"}</strong><small>{run.incident.service}</small></span>
            <span className="run-status-cell"><StateBadge state={run.archivedAt ? "archived" : run.mode ?? run.state} />
              <small>{run.attention?.find((item) => item.reason === "operator-hold")?.label ?? (run.control === "operator" ? "Operator control" : "Automatic control")}</small>
            </span>
            <span className="run-worktree-cell"><strong>{run.engineWorkspace ? worktreeLabels[run.engineWorkspace.status] : "Not reported"}</strong>
              <small>{run.workspaceOwner?.machine ?? run.workspaceOwner?.label ?? run.engineWorkspace?.stationId ?? run.claimedBy ?? "Unassigned"}</small>
              {run.workspaceOwner?.machine && <small>{run.workspaceOwner.label}</small>}
            </span>
            <CostCell usd={run.cost?.estimatedUsd} className="run-cost-cell" />
            <span className="run-activity-cell"><time dateTime={run.lastActivityAt ?? run.updatedAt}>{relativeTime(run.lastActivityAt ?? run.updatedAt)}</time>
              <small>{run.lastActivityLabel ?? "Run activity"}</small></span>
          </button>
        </div>)}</div>}
      <Pagination page={page} pageSize={data.pageSize} total={data.total} onPage={onPage} />
    </section>
    {confirm && <Dialog open title={`Delete ${confirm.length} worktree${confirm.length === 1 ? "" : "s"}?`}
      description="This deletes the selected worktrees, including uncommitted changes, from their developer stations. Transcripts and artifacts remain, but these runs can no longer resume from the Hub."
      onClose={() => { if (!busy) setConfirm(undefined); }}>
      <div className="dialog-actions">
        <button className="button secondary" disabled={busy} onClick={() => setConfirm(undefined)}>Keep worktrees</button>
        <button className="button danger" disabled={busy} onClick={() => void submit()}>{busy ? `Sending requests… ${cleanupResults.filter((item) => item.status !== "requesting").length} of ${cleanupResults.length}` : "Delete worktrees"}</button>
      </div>
    </Dialog>}
  </>;
}
