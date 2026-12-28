import type { ApprovalDetail, ApprovalRecord } from "@faultline/contracts";
import { RefreshCw, Search, ShieldCheck, X } from "lucide-react";
import { useCallback, useMemo, useRef, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { fetchApproval, fetchApprovals } from "../api.js";
import { Toast, Tooltip } from "../components/overlays.js";
import { ScreenHeader } from "../components/Shell.js";
import { EmptyState, formatDate, ListSkeleton, Pagination, StateBadge } from "../components/ui.js";
import { RefreshGate, type RefreshIntent } from "../refresh-gate.js";
import { useRevisionRefresh } from "../revision-refresh.js";
import { useSystem } from "../system.js";
import { ApprovalDecisionDialog } from "./approvals/ApprovalDecisionDialog.js";
import { ApprovalDrawer } from "./approvals/ApprovalDrawer.js";
import { decodeListSort, encodeListSort, SortableHeading, SortSelect, sortRows, type SortColumn } from "../components/SortableHeading.js";

type ApprovalSortKey = "request" | "repository" | "state" | "requested";
const approvalColumns: SortColumn<ApprovalSortKey>[] = [
  { label: "Request", key: "request" },
  { label: "Repository", key: "repository" },
  { label: "State", key: "state" },
  { label: "Requested", key: "requested", firstDirection: "desc" },
];
const approvalSortKeys = approvalColumns.flatMap((column) => column.key ? [column.key] : []);
const approvalTitle = (record: ApprovalRecord) =>
  record.type === "issue-publication" ? "Create tracker item" : "Publish change request";

export function ApprovalsScreen({ history = false }: { history?: boolean } = {}) {
  const { revisions } = useSystem();
  const [params, setParams] = useSearchParams();
  const linkedRunId = params.get("run") ?? "";
  const [records, setRecords] = useState<ApprovalRecord[]>([]);
  const [query, setQuery] = useState(linkedRunId);
  const [status, setStatus] = useState(linkedRunId || history ? "" : "pending");
  const [sort, setSort] = useState(encodeListSort({ key: "requested", direction: "desc" }));
  const [page, setPage] = useState(1);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string>();
  const [detail, setDetail] = useState<ApprovalDetail>();
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState<string>();
  const [decision, setDecision] = useState<{ approval: ApprovalRecord; decision: "approved" | "rejected" }>();
  const [notice, setNotice] = useState<string>();
  const refreshGate = useRef(new RefreshGate()).current;
  const detailRefreshGate = useRef(new RefreshGate()).current;
  const pageSize = 12;
  const refresh = useCallback(async (intent: RefreshIntent = "manual") => {
    if (intent === "manual") setLoading(true);
    try {
      await refreshGate.run(intent, async (apiOptions) => {
        setRecords(await fetchApprovals(status, apiOptions));
        setError(undefined);
      });
    }
    catch (caught) { setError(caught instanceof Error ? caught.message : "Unable to load approvals"); }
    finally { if (!refreshGate.running) setLoading(false); }
  }, [refreshGate, status]);
  useRevisionRefresh(revisions.approvals, refresh);
  const listSort = decodeListSort(sort, approvalSortKeys) ?? { key: "requested" as const, direction: "desc" as const };
  const filtered = useMemo(() => sortRows(records
    .filter((record) => !query || `${record.repositorySlug} ${record.summary} ${record.jobId}`.toLowerCase().includes(query.toLowerCase())), listSort, {
    request: approvalTitle,
    repository: (record) => record.repositorySlug,
    state: (record) => record.status,
    requested: (record) => record.requestedAt,
  }), [query, records, listSort.key, listSort.direction]);
  const items = filtered.slice((page - 1) * pageSize, page * pageSize);
  const selectedId = params.get("approval");
  const selected = detail?.approval;
  const refreshDetail = useCallback(async (intent: RefreshIntent = "manual") => {
    if (!selectedId) {
      setDetail(undefined);
      setDetailError(undefined);
      return;
    }
    setDetail((current) =>
      current?.approval.id === selectedId ? current : undefined);
    if (intent === "manual") setDetailLoading(true);
    try {
      await detailRefreshGate.run(intent, async (apiOptions) => {
        setDetail(await fetchApproval(selectedId, apiOptions));
        setDetailError(undefined);
      });
    } catch (caught) {
      setDetailError(
        caught instanceof Error ? caught.message : "Unable to load approval",
      );
    } finally {
      if (!detailRefreshGate.running) setDetailLoading(false);
    }
  }, [detailRefreshGate, selectedId]);
  useRevisionRefresh(
    revisions.approvals,
    refreshDetail,
    { changeIntent: "manual" },
  );

  return <>
    <ScreenHeader title="Approvals" description={`${records.length} ${status || "recorded"} publication approval${records.length === 1 ? "" : "s"}`}><Tooltip content="Refresh" placement="bottom"><button className="icon-button" aria-label="Refresh approvals" onClick={() => void refresh("manual")}><RefreshCw size={17} /></button></Tooltip></ScreenHeader>
    <section className="toolbar" aria-label="Approval filters"><label className="search-control"><Search size={16} /><span className="sr-only">Search approvals</span><input value={query} onChange={(event) => { setQuery(event.target.value); setPage(1); }} placeholder="Search repository, job, or summary…" />{query && <button aria-label="Clear search" onClick={() => setQuery("")}><X size={14} /></button>}</label><label className="select-control"><span className="sr-only">Filter by approval status</span><select value={status} onChange={(event) => { setStatus(event.target.value); setPage(1); }}><option value="pending">Pending</option><option value="approved">Approved</option><option value="rejected">Rejected</option><option value="cancelled">Cancelled</option><option value="consumed">Consumed</option><option value="">All states</option></select></label><SortSelect label="Sort approvals" columns={approvalColumns} value={encodeListSort(listSort)} onChange={setSort} /></section>
    <section className="list-panel"><SortableHeading className="list-heading approval-grid" columns={approvalColumns} sort={listSort} onSort={(next) => { setSort(encodeListSort(next)); setPage(1); }} />{loading ? <ListSkeleton /> : error ? <EmptyState error title="Approvals unavailable" detail={error} onRetry={() => void refresh("manual")} /> : items.length === 0 ? <EmptyState title="No approvals match" detail={status === "pending" ? "Provider writes that require review will appear here." : "Try another state or search."} /> : <div className="data-list">{items.map((record) => <button className="data-row approval-grid" key={record.id} onClick={() => setParams((current) => { const next = new URLSearchParams(current); next.set("approval", record.id); return next; })}><span className="signal-cell"><ShieldCheck size={17} /><span><strong>{approvalTitle(record)}</strong><small>{record.jobId}</small></span></span><span className="service-cell"><strong>{record.repositorySlug}</strong><small>{record.requestedBy}</small></span><StateBadge state={record.status} /><time>{formatDate(record.requestedAt)}</time></button>)}</div>}<Pagination page={page} pageSize={pageSize} total={filtered.length} onPage={setPage} /></section>
    <ApprovalDrawer detail={detail} loading={detailLoading} error={detailError} open={Boolean(selectedId)} onClose={() => setParams((current) => { const next = new URLSearchParams(current); next.delete("approval"); return next; })} onDecision={(value) => setDecision({ approval: selected!, decision: value })} onRetryLoad={() => void refreshDetail("manual")} />
    <ApprovalDecisionDialog value={decision} onClose={() => setDecision(undefined)} onComplete={async () => { const completed = decision?.decision; setDecision(undefined); setNotice(completed === "approved" ? "Publication approved" : "Publication rejected"); await Promise.all([refresh("manual"), refreshDetail("manual")]); }} />
    {notice && <Toast>{notice}</Toast>}
  </>;
}
