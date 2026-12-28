import { useCallback, useEffect, useRef, useState, type Dispatch, type SetStateAction } from "react";
import { CheckCircle2, Loader2, XCircle } from "lucide-react";
import { fetchRuns, type RunRecord } from "../../api.js";
import { useRevisionRefresh } from "../../revision-refresh.js";
import { useSystem } from "../../system.js";
import { Dialog } from "../../components/Dialog.js";
import { Tooltip } from "../../components/overlays.js";

export interface WorkspaceCleanupResult {
  run: RunRecord;
  status: "requesting" | "waiting" | "deleted" | "missing" | "failed";
  message?: string;
}

export const worktreeLabels = {
  retained: "Retained",
  "cleanup-pending": "Deletion pending",
  removed: "Deleted",
  missing: "Missing",
};

export function WorkspaceCleanupResults({ results, onResults, onRetry, busy, open, onClose, onNotice }: {
  results: WorkspaceCleanupResult[];
  onResults: Dispatch<SetStateAction<WorkspaceCleanupResult[]>>;
  onRetry(runs: RunRecord[]): void;
  busy: boolean;
  open: boolean;
  onClose(): void;
  onNotice(message: string): void;
}) {
  const { revisions } = useSystem();
  const [error, setError] = useState<string>();
  const pendingIds = results.filter((item) => item.status === "waiting").map((item) => item.run.id).join(",");
  const refresh = useCallback(async () => {
    if (!pendingIds) return;
    try {
      const current = await fetchRuns({ ids: pendingIds.split(","), query: "", states: [], sort: "newest", page: 1, pageSize: 100, archived: "include" }, { workingMode: "passive" });
      onResults((items) => items.map((item) => {
        if (item.status !== "waiting") return item;
        const run = current.items.find((value) => value.id === item.run.id);
        if (!run) return item;
        const workspace = run.engineWorkspace;
        const status = workspace?.status === "removed" ? "deleted"
          : workspace?.status === "missing" ? "missing"
          : workspace?.status === "retained" && workspace.detail ? "failed" : "waiting";
        return { run, status, message: status === "failed" ? workspace?.detail : undefined };
      }));
      setError(undefined);
    } catch {
      setError("Cleanup status could not be refreshed. Deletion has not been confirmed.");
    }
  }, [onResults, pendingIds]);
  useRevisionRefresh(revisions.runs, refresh);
  const failed = results.filter((item) => item.status === "failed");
  const completed = results.filter((item) => item.status === "deleted" || item.status === "missing").length;
  const requesting = results.filter((item) => item.status === "requesting").length;
  const waiting = results.filter((item) => item.status === "waiting").length;
  const summary = `${completed} removed · ${waiting} awaiting confirmation · ${failed.length} failed${requesting ? ` · ${requesting} requests remaining` : ""}`;
  const previousSummary = useRef(summary);
  useEffect(() => {
    if (previousSummary.current !== summary && !open && !busy && results.length) onNotice(`Worktree deletion: ${summary}`);
    previousSummary.current = summary;
  }, [busy, onNotice, open, results.length, summary]);
  if (!results.length) return null;
  return <Dialog open={open} title={busy ? "Deleting worktrees" : "Worktree deletion results"}
    onClose={() => { if (!busy) onClose(); }}>
    <section className="workspace-cleanup-results" aria-label="Worktree deletion results">
      <div className="workspace-cleanup-summary">
        <p role="status" aria-live="polite"><span>{summary}</span></p>
        <div className="workspace-cleanup-actions">
          {failed.length > 0 && <button className="button secondary" disabled={busy} onClick={() => onRetry(failed.map((item) => item.run))}>Retry failed</button>}
          {waiting > 0 && <button className="button secondary" disabled={busy} onClick={() => void refresh()}>Refresh results</button>}
        </div>
      </div>
      {error && <p role="alert">{error}</p>}
      <ul>{results.map(({ run, status, message }) => {
        const label = status === "requesting" ? "Sending request" : status === "waiting" ? "Waiting for station confirmation"
          : status === "deleted" ? "Deleted" : status === "missing" ? "Already missing" : "Failed";
        return <li key={run.id}>
        <strong>{run.incident.title}</strong>
        <Tooltip content={label}><span className={`workspace-cleanup-status is-${status}`} role="img" tabIndex={0} aria-label={label}>
          {status === "failed" ? <XCircle size={20} aria-hidden="true" />
            : status === "deleted" || status === "missing" ? <CheckCircle2 size={20} aria-hidden="true" />
              : <Loader2 size={20} className="spin" aria-hidden="true" />}
        </span></Tooltip>
        {status === "failed" && message && <small className="workspace-cleanup-error">{message}</small>}
      </li>;
      })}</ul>
    </section>
    <div className="dialog-actions"><button className="button secondary" disabled={busy} onClick={onClose}>{waiting ? "Close and notify me" : "Close"}</button></div>
  </Dialog>;
}
