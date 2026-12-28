import type { AuditEvent, CommandAttempt, CommandRecord } from "@faultline/contracts";
import { Activity, RefreshCw, Search, X } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { fetchAudit, fetchCommandAttempts, fetchCommands, fetchMutationReceipts, releaseAmbiguousMutation, type MutationReceiptSummary } from "../api.js";
import { Drawer } from "../components/Drawer.js";
import { Tooltip } from "../components/overlays.js";
import { ScreenHeader } from "../components/Shell.js";
import { EmptyState, formatDate, Pagination, StateBadge } from "../components/ui.js";
import { RefreshGate, type RefreshIntent } from "../refresh-gate.js";
import { useRevisionRefresh } from "../revision-refresh.js";
import { useSystem } from "../system.js";
import { decodeListSort, encodeListSort, SortableHeading, SortSelect, sortRows, type SortColumn } from "../components/SortableHeading.js";

type ActivitySortKey = "activity" | "detail" | "state" | "time";
const activityColumns: SortColumn<ActivitySortKey>[] = [
  { label: "Activity", key: "activity" },
  { label: "Detail", key: "detail" },
  { label: "State", key: "state" },
  { label: "Time", key: "time", firstDirection: "desc" },
];
const activitySortKeys = activityColumns.flatMap((column) => column.key ? [column.key] : []);

type ActivityItem = { id: string; kind: "command" | "audit" | "mutation"; title: string; detail: string; state: string; at: string; command?: CommandRecord; audit?: AuditEvent; mutation?: MutationReceiptSummary };

export function ActivityScreen() {
  const { revisions } = useSystem();
  const [params, setParams] = useSearchParams();
  const [commands, setCommands] = useState<CommandRecord[]>([]);
  const [audits, setAudits] = useState<AuditEvent[]>([]);
  const [mutations, setMutations] = useState<MutationReceiptSummary[]>([]);
  const [query, setQuery] = useState(""); const [kind, setKind] = useState(""); const [sort, setSort] = useState(encodeListSort({ key: "time", direction: "desc" })); const [page, setPage] = useState(1); const [error, setError] = useState<string>();
  const refreshGate = useRef(new RefreshGate()).current;
  const pageSize = 12;
  const load = useCallback(async (intent: RefreshIntent = "manual") => {
    try {
      await refreshGate.run(intent, async (apiOptions) => {
        const [nextCommands, nextAudits, nextMutations] = await Promise.all([fetchCommands(apiOptions), fetchAudit(apiOptions), fetchMutationReceipts(apiOptions).catch(() => [])]);
        setCommands(nextCommands);
        setAudits(nextAudits);
        setMutations(nextMutations);
        setError(undefined);
      });
    }
    catch (caught) { setError(caught instanceof Error ? caught.message : "Activity is unavailable"); }
  }, [refreshGate]);
  useRevisionRefresh(revisions.activity, load);
  const listSort = decodeListSort(sort, activitySortKeys) ?? { key: "time" as const, direction: "desc" as const };
  const activity = useMemo(() => sortRows([
    ...commands.map((command): ActivityItem => ({ id: command.envelope.commandId, kind: "command", title: command.envelope.type.replace(/^monitor\./, "intake."), detail: command.message ?? targetLabel(command), state: command.state, at: command.updatedAt, command })),
    ...audits.map((audit): ActivityItem => ({ id: audit.id, kind: "audit", title: audit.action.replace(/^monitor-source/, "intake-source"), detail: `${audit.actor} · ${audit.targetType} ${audit.targetId}`, state: audit.outcome, at: audit.at, audit })),
    ...mutations.map((mutation): ActivityItem => ({ id: mutation.key, kind: "mutation", title: mutation.operation, detail: `${mutation.actor} · mutation receipt`, state: mutation.state, at: mutation.completedAt ?? mutation.createdAt, mutation })),
  ].filter((item) => !kind || item.kind === kind).filter((item) => !query || `${item.title} ${item.detail} ${item.id}`.toLowerCase().includes(query.toLowerCase())), listSort, {
    activity: (item) => item.title,
    detail: (item) => item.detail,
    state: (item) => item.state,
    time: (item) => item.at,
  }), [audits, commands, kind, mutations, query, listSort.key, listSort.direction]);
  const items = activity.slice((page - 1) * pageSize, page * pageSize);
  const selected = activity.find((item) => item.id === params.get("activity"));
  return <><ScreenHeader title="Activity" description={`${activity.length} durable command, audit, and mutation record${activity.length === 1 ? "" : "s"}`}><Tooltip content="Refresh" placement="bottom"><button className="icon-button" aria-label="Refresh activity" onClick={() => void load("manual")}><RefreshCw size={17} /></button></Tooltip></ScreenHeader><section className="toolbar" aria-label="Activity filters"><label className="search-control"><Search size={16} /><span className="sr-only">Search activity</span><input value={query} onChange={(event) => { setQuery(event.target.value); setPage(1); }} placeholder="Search action, command, actor, or ID…" />{query && <button aria-label="Clear search" onClick={() => setQuery("")}><X size={14} /></button>}</label><label className="select-control"><span className="sr-only">Filter activity type</span><select value={kind} onChange={(event) => { setKind(event.target.value); setPage(1); }}><option value="">All activity</option><option value="command">Commands</option><option value="audit">Audit records</option><option value="mutation">Mutation receipts</option></select></label><SortSelect label="Sort activity" columns={activityColumns} value={encodeListSort(listSort)} onChange={setSort} /></section><section className="list-panel"><SortableHeading className="list-heading activity-grid" columns={activityColumns} sort={listSort} onSort={(next) => { setSort(encodeListSort(next)); setPage(1); }} />{error ? <EmptyState error title="Activity unavailable" detail={error} onRetry={() => void load("manual")} /> : items.length === 0 ? <EmptyState title="No activity matches" detail="Commands and administrative actions will appear here." /> : <div className="data-list">{items.map((item) => <button className="data-row activity-grid" key={`${item.kind}-${item.id}`} onClick={() => setParams((current) => { const next = new URLSearchParams(current); next.set("activity", item.id); return next; })}><span className="signal-cell"><Activity size={16} /><span><strong>{item.title}</strong><small>{item.kind} · {item.id}</small></span></span><span className="detail-cell">{item.detail}</span><StateBadge state={item.state} /><time>{formatDate(item.at)}</time></button>)}</div>}<Pagination page={page} pageSize={pageSize} total={activity.length} onPage={setPage} /></section><ActivityDrawer value={selected} onClose={() => setParams((current) => { const next = new URLSearchParams(current); next.delete("activity"); return next; })} onReleased={() => void load("manual")} /></>;
}

function ActivityDrawer({ value, onClose, onReleased }: { value?: ActivityItem; onClose(): void; onReleased(): void }) {
  const [reason, setReason] = useState("Retrying after an ambiguous client response.");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [attempts, setAttempts] = useState<CommandAttempt[]>([]);
  useEffect(() => {
    const commandId = value?.command?.envelope.commandId;
    if (!commandId) { setAttempts([]); return; }
    let active = true;
    void fetchCommandAttempts(commandId).then((records) => { if (active) setAttempts(records); }).catch(() => { if (active) setAttempts([]); });
    return () => { active = false; };
  }, [value?.command?.envelope.commandId]);
  if (!value) return null;
  const command = value.command; const audit = value.audit; const mutation = value.mutation;
  const releasable = mutation?.state === "in-progress" && Date.now() - new Date(mutation.createdAt).getTime() >= 60_000;
  return <Drawer open title={value.title} subtitle={`${value.kind} · ${value.id}`} onClose={onClose}><div className="drawer-status"><StateBadge state={value.state} /><span>{value.detail}</span></div>{command && <><dl className="metadata"><div><dt>Requested by</dt><dd>{command.envelope.requestedBy}</dd></div><div><dt>Requested</dt><dd>{formatDate(command.envelope.requestedAt)}</dd></div><div><dt>Updated</dt><dd>{formatDate(command.updatedAt)}</dd></div><div><dt>Attempts</dt><dd>{command.attempts}</dd></div><div><dt>Agent</dt><dd>{command.leasedBy ?? targetLabel(command)}</dd></div><div><dt>Correlation</dt><dd>{command.envelope.correlationId}</dd></div></dl><section className="detail-section"><h3>Result</h3><div className="callout"><p>{command.message ?? "No agent result has been reported."}</p></div></section>{attempts.length > 0 && <section className="detail-section timeline"><h3>Attempt history</h3><ol>{attempts.map((attempt, index) => <li key={`${attempt.attempt}-${attempt.state}-${attempt.updatedAt}`}><span><Activity size={12} /></span><div><strong>Attempt {attempt.attempt} · {attempt.state}</strong><p>{attempt.message ?? attempt.agentId ?? "Broker lifecycle transition"}</p><time>{formatDate(attempt.updatedAt)}{index === attempts.length - 1 ? " · latest" : ""}</time></div></li>)}</ol></section>}</>}{audit && <dl className="metadata"><div><dt>Actor</dt><dd>{audit.actor}</dd></div><div><dt>Target</dt><dd>{audit.targetType} · {audit.targetId}</dd></div><div><dt>Reason</dt><dd>{audit.reason ?? "Not supplied"}</dd></div><div><dt>Recorded</dt><dd>{formatDate(audit.at)}</dd></div><div><dt>Before revision</dt><dd>{audit.beforeRevisionId ?? "—"}</dd></div><div><dt>After revision</dt><dd>{audit.afterRevisionId ?? "—"}</dd></div></dl>}{mutation && <><dl className="metadata"><div><dt>Operation</dt><dd>{mutation.operation}</dd></div><div><dt>Actor</dt><dd>{mutation.actor}</dd></div><div><dt>Started</dt><dd>{formatDate(mutation.createdAt)}</dd></div><div><dt>Completed</dt><dd>{mutation.completedAt ? formatDate(mutation.completedAt) : "Ambiguous"}</dd></div><div><dt>HTTP result</dt><dd>{mutation.statusCode ?? "—"}</dd></div></dl>{mutation.state === "in-progress" && <section className="detail-section"><h3>Ambiguous response recovery</h3><p className="prose">Release this receipt only after confirming the original request is no longer running. The same client operation can then be retried intentionally.</p><label className="dialog-field">Audit reason<textarea rows={3} value={reason} onChange={(event) => setReason(event.target.value)} /></label>{!releasable && <div className="callout"><p>The one-minute safety window has not elapsed yet.</p></div>}{error && <p className="form-error" role="alert">{error}</p>}<button className="button danger" disabled={!releasable || busy || !reason.trim()} onClick={() => { setBusy(true); setError(undefined); void releaseAmbiguousMutation(mutation.key, reason).then(() => { onReleased(); onClose(); }).catch((caught: Error) => setError(caught.message)).finally(() => setBusy(false)); }}>Release for retry</button></section>}</>}</Drawer>;
}

function targetLabel(command: CommandRecord): string {
  if (command.envelope.target.kind === "agent") return command.envelope.target.agentId;
  if (command.envelope.target.kind === "device") return command.envelope.target.endpointId ?? command.envelope.target.deviceId;
  return `${command.envelope.target.agentType ?? "any"} ${command.envelope.target.kind}`;
}
