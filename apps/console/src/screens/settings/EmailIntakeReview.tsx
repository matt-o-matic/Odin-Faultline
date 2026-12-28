import {
  ChevronDown,
  ChevronUp,
  Download,
  Eye,
  FileText,
  Inbox,
  Info,
  LoaderCircle,
  Plus,
  RefreshCw,
  RotateCw,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import type {
  EmailAccountConfig,
  EmailAttachmentRecord,
  EmailIntakeReviewItem,
  EmailReprocessJob,
} from "@faultline/contracts";
import {
  fetchEmailIntakeDetail,
  type EmailIngestionResponse,
  type EmailIntakeDetailResponse,
} from "../../api.js";
import {
  createEmailIntakeIncidents,
  fetchEmailIntakeReview,
  reclassifyEmailIntake,
  rerunEmailIntakeFilters,
  setEmailAttachmentRelevance,
  startEmailReprocess,
  watchEmailReclassification,
  watchEmailReprocessJob,
} from "../../api-email-intake-review.js";
import { Dialog } from "../../components/Dialog.js";
import { Tooltip } from "../../components/overlays.js";
import { StateBadge } from "../../components/ui.js";

interface Props {
  accounts: EmailAccountConfig[];
  repositories: EmailIngestionResponse["repositories"];
  intakes: EmailIntakeReviewItem[];
  onIntakesChanged(intakes: EmailIntakeReviewItem[]): void;
  /** An intake to expand as soon as it appears in the list, from an incident's Evidence tab. */
  initialIntakeId?: string;
}

type RowAction = "detail" | "filters" | "classify" | "incidents" | "attachment";

export function EmailIntakeReview({ accounts, repositories, intakes, onIntakesChanged, initialIntakeId }: Props) {
  const [search, setSearch] = useState("");
  const [expandedId, setExpandedId] = useState<string>();
  const [detail, setDetail] = useState<EmailIntakeDetailResponse>();
  const [action, setAction] = useState<RowAction>();
  const [actionIntakeId, setActionIntakeId] = useState<string>();
  const [rowMessage, setRowMessage] = useState<string>();
  const [rowError, setRowError] = useState<string>();
  const [incidentOpen, setIncidentOpen] = useState(false);
  const [reprocessOpen, setReprocessOpen] = useState(false);
  const detailButton = useRef<HTMLButtonElement>(null);
  const stopWatchingReclassification = useRef<(() => void) | undefined>(undefined);
  useEffect(() => () => stopWatchingReclassification.current?.(), []);
  useEffect(() => {
    if (expandedId) detailButton.current?.focus();
  }, [expandedId]);
  const openedInitial = useRef(false);
  useEffect(() => {
    if (openedInitial.current || !initialIntakeId) return;
    if (!intakes.some((intake) => intake.id === initialIntakeId)) return;
    openedInitial.current = true;
    void loadDetail(initialIntakeId);
  }, [initialIntakeId, intakes]);
  const filtered = useMemo(() => {
    const query = search.trim().toLowerCase();
    return query
      ? intakes.filter((intake) => `${intake.subject}\n${intake.sender}\n${intake.targets.map((target) => target.label).join(" ")}`.toLowerCase().includes(query))
      : intakes;
  }, [intakes, search]);

  const refreshList = async () => onIntakesChanged(await fetchEmailIntakeReview());

  const loadDetail = async (intakeId: string, pending: RowAction = "detail") => {
    setAction(pending);
    setActionIntakeId(intakeId);
    setRowError(undefined);
    try {
      const next = await fetchEmailIntakeDetail(intakeId);
      setDetail(next);
      setExpandedId(intakeId);
      return next;
    } catch (error) {
      setRowError(messageFor(error));
    } finally {
      setAction(undefined);
      setActionIntakeId(undefined);
    }
  };

  const toggleDetail = async (intakeId: string) => {
    if (expandedId === intakeId) {
      setExpandedId(undefined);
      setDetail(undefined);
      setRowMessage(undefined);
      setRowError(undefined);
      return;
    }
    setRowMessage(undefined);
    await loadDetail(intakeId);
  };

  const rerunFilters = async () => {
    if (!detail) return;
    setAction("filters");
    setActionIntakeId(detail.intake.id);
    setRowError(undefined);
    setRowMessage(undefined);
    try {
      const result = await rerunEmailIntakeFilters(detail.intake.id);
      setDetail({ ...detail, intake: result.intake });
      const count = result.assessment.matches.length;
      setRowMessage(count ? `${count} current routing filter${count === 1 ? "" : "s"} matched.` : "No current routing filters match. This email has been removed from the review queue.");
      if (count) await refreshList();
      else window.setTimeout(() => void refreshList(), 1_500);
    } catch (error) {
      setRowError(messageFor(error));
    } finally {
      setAction(undefined);
      setActionIntakeId(undefined);
    }
  };

  const reclassify = async (intakeId: string) => {
    stopWatchingReclassification.current?.();
    setAction("classify");
    setActionIntakeId(intakeId);
    setRowError(undefined);
    setRowMessage("Queueing reclassification…");
    try {
      const queued = await reclassifyEmailIntake(intakeId);
      setDetail((current) => current?.intake.id === intakeId ? { ...current, intake: queued } : current);
      setExpandedId(intakeId);
      setRowMessage(queued.reclassification?.status === "running" ? "Reclassifying…" : "Reclassification queued…");
      stopWatchingReclassification.current = watchEmailReclassification(intakeId, (next) => {
        setDetail(next);
        setExpandedId(intakeId);
        const state = next.intake.reclassification?.status;
        if (state === "queued" || state === "running") {
          setRowMessage(state === "queued" ? "Reclassification queued…" : "Reclassifying…");
          return;
        }
        setAction(undefined);
        setActionIntakeId(undefined);
        if (state === "failed") {
          setRowMessage(undefined);
          setRowError(next.intake.reclassification?.error ?? next.intake.failureReason ?? "Email classification failed.");
        } else {
          setRowError(undefined);
          setRowMessage(`Reclassified as ${labelFor(next.intake.disposition)} with ${next.intake.issues.length} proposed issue${next.intake.issues.length === 1 ? "" : "s"}.`);
          void refreshList();
        }
      }, (error) => setRowError(messageFor(error)));
    } catch (error) {
      setRowMessage(undefined);
      setRowError(messageFor(error));
      setAction(undefined);
      setActionIntakeId(undefined);
    }
  };

  const updateRelevance = async (attachment: EmailAttachmentRecord, relevance: "incident-evidence" | "signature-or-boilerplate") => {
    if (!detail) return;
    setAction("attachment");
    setActionIntakeId(detail.intake.id);
    setRowError(undefined);
    try {
      const updated = await setEmailAttachmentRelevance(detail.intake.id, attachment.id, relevance);
      setDetail({ ...detail, attachments: detail.attachments.map((candidate) => candidate.id === updated.id ? updated : candidate) });
      setRowMessage(`${attachment.filename} is now ${relevance === "incident-evidence" ? "relevant evidence" : "not relevant"}.`);
    } catch (error) {
      setRowError(messageFor(error));
    } finally {
      setAction(undefined);
      setActionIntakeId(undefined);
    }
  };

  return (
    <div className="email-review">
      <div className="email-review-toolbar">
        <div>
          <h3>Intake review</h3>
          <p>{intakes.length} matched message{intakes.length === 1 ? "" : "s"}</p>
        </div>
        <div className="email-review-toolbar-actions">
          <label className="email-review-search">
            <span className="sr-only">Search intake review</span>
            <input value={search} onChange={(event) => setSearch(event.target.value)} placeholder="Search matched email" />
          </label>
          <button type="button" className="button secondary" onClick={() => setReprocessOpen(true)}>
            <RotateCw size={15} /> Reprocess email
          </button>
        </div>
      </div>

      <div className="email-inbox" role="list" aria-label="Matched email intake">
        {filtered.length === 0 ? (
          <div className="email-review-empty"><Inbox size={24} /><strong>No matched email to review</strong></div>
        ) : filtered.map((intake) => {
          const expanded = expandedId === intake.id;
          const busy = Boolean(action && expanded && actionIntakeId === intake.id);
          return (
            <div className={`email-inbox-item${expanded ? " is-expanded" : ""}`} role="listitem" key={intake.id}>
              <div className="email-inbox-row">
                <span className="email-inbox-icon" aria-hidden="true"><Inbox size={17} /></span>
                <div className="email-inbox-copy">
                  <strong>{intake.subject || "(no subject)"}</strong>
                  <span>{intake.sender}</span>
                  <small>
                    {labelFor(intake.disposition)} · {intake.targets.map((target) => target.label).join(", ") || "Target unresolved"}
                    {intake.attachmentCount ? ` · ${intake.attachmentCount} attachment${intake.attachmentCount === 1 ? "" : "s"}` : ""}
                  </small>
                </div>
                <div className="email-inbox-dates">
                  <span><small>Received</small>{intake.receivedAt ? <time dateTime={intake.receivedAt}>{formatDate(intake.receivedAt)}</time> : <em>Unknown</em>}</span>
                  <span><small>First seen</small><time dateTime={intake.firstSeenAt}>{formatDate(intake.firstSeenAt)}</time></span>
                </div>
                <div className="email-inbox-actions">
                  <Tooltip content={expanded ? "Collapse email" : "View email detail"} placement="top">
                    <button ref={expanded ? detailButton : undefined} type="button" className="icon-button compact" aria-label={expanded ? "Collapse email" : "View email detail"} disabled={action === "detail" && actionIntakeId === intake.id} onClick={() => void toggleDetail(intake.id)}>
                      {expanded ? <ChevronUp size={16} /> : <ChevronDown size={16} />}
                    </button>
                  </Tooltip>
                  <Tooltip content="Reclassify email" placement="top">
                    <button type="button" className="icon-button compact" aria-label="Reclassify email" disabled={action === "classify" && actionIntakeId === intake.id} onClick={() => void reclassify(intake.id)}>
                      <RefreshCw size={16} />
                    </button>
                  </Tooltip>
                </div>
              </div>
              {expanded && detail?.intake.id === intake.id && (
                <EmailDetail
                  detail={detail}
                  repositories={repositories}
                  busy={busy}
                  message={rowMessage}
                  error={rowError}
                  onRerunFilters={() => void rerunFilters()}
                  onReclassify={() => void reclassify(intake.id)}
                  onCreate={() => setIncidentOpen(true)}
                  onRelevance={updateRelevance}
                />
              )}
            </div>
          );
        })}
      </div>

      <IncidentCreationDialog
        open={incidentOpen}
        detail={detail}
        repositories={repositories}
        onClose={() => { setIncidentOpen(false); detailButton.current?.focus(); }}
        onCreated={async (message) => {
          setIncidentOpen(false);
          setRowMessage(message);
          if (detail) await loadDetail(detail.intake.id, "incidents");
          await refreshList();
        }}
      />
      {reprocessOpen && <ReprocessDialog
        open={reprocessOpen}
        accounts={accounts.filter((account) => account.enabled)}
        onClose={() => setReprocessOpen(false)}
        onComplete={async () => refreshList()}
      />}
    </div>
  );
}

function EmailDetail({ detail, repositories, busy, message, error, onRerunFilters, onReclassify, onCreate, onRelevance }: {
  detail: EmailIntakeDetailResponse;
  repositories: EmailIngestionResponse["repositories"];
  busy: boolean;
  message?: string;
  error?: string;
  onRerunFilters(): void;
  onReclassify(): void;
  onCreate(): void;
  onRelevance(attachment: EmailAttachmentRecord, relevance: "incident-evidence" | "signature-or-boilerplate"): void;
}) {
  const { intake, attachments, conversation } = detail;
  const actionable = intake.issues.filter((issue) => issue.category !== "spam");
  const remaining = actionable.filter((issue) => !(intake.issueIncidentIds?.[issue.id]?.length));
  return (
    <div className="email-detail" role="region" aria-label={`Email detail for ${intake.subject || "no subject"}`}>
      <div className="email-detail-meta">
        <span><strong>From</strong>{intake.sender}</span>
        <span><strong>Recipients</strong>{intake.recipients.join(", ") || "Unknown"}</span>
        <span><strong>Received</strong>{intake.receivedAt ? formatDate(intake.receivedAt) : "Unknown"}</span>
        <span><strong>First seen</strong>{formatDate(intake.createdAt)}</span>
        <span><strong>Delivery</strong>{labelFor(intake.recipientRole)}</span>
        <span><strong>Conversation</strong>{conversation ? `${conversation.activityCount} messages` : "Unlinked"}</span>
      </div>
      <section className="email-detail-section">
        <div className="email-detail-heading"><h4>Message</h4><StateBadge state={intake.status} /></div>
        <pre className="email-body">{intake.normalizedBody || "No text body was decoded."}</pre>
        {intake.authoredContribution && intake.authoredContribution !== intake.normalizedBody && (
          <details><summary>Newly authored contribution</summary><pre className="email-body compact">{intake.authoredContribution}</pre></details>
        )}
      </section>
      <section className="email-detail-section">
        <div className="email-detail-heading"><h4>Routing and classification</h4><StateBadge state={intake.disposition} /></div>
        <div className="email-route-chips">
          {(intake.filterAssessment?.matches ?? []).map((match) => <span key={`${match.filterId}:${match.targetId}`}>{match.label} → {match.repositorySlug}</span>)}
          {!intake.filterAssessment?.matches.length && <span>No saved current filter match</span>}
        </div>
        <p>{intake.classificationRationale || intake.failureReason || "Classification has not completed."}</p>
        <small>Model: {intake.classificationModel || "Not recorded"} · attempt {intake.processingAttempts}</small>
        <div className="email-issue-list">
          {intake.issues.map((issue) => (
            <article className="email-issue-card" key={issue.id}>
              <div><StateBadge state={issue.category} /><strong>{issue.title}</strong><span>{Math.round(issue.confidence * 100)}%</span></div>
              <p>{issue.summary}</p>
              <small>{issue.rationale} · {issue.targetId}</small>
              {intake.issueIncidentIds?.[issue.id]?.map((incidentId) => <a key={incidentId} href={`/incidents/${encodeURIComponent(incidentId)}`}>View incident</a>)}
            </article>
          ))}
          {!intake.issues.length && <p className="empty-state compact">No actionable issues were proposed.</p>}
        </div>
      </section>
      <section className="email-detail-section">
        <div className="email-detail-heading"><h4>Attachments</h4><span>{attachments.length}</span></div>
        <div className="email-attachment-list">
          {attachments.map((attachment) => {
            const available = attachment.scanState === "clean" && Boolean(attachment.artifactId);
            const effective = attachment.operatorRelevance ?? attachment.relevance ?? (available ? "incident-evidence" : undefined);
            const url = `/api/v1/email-ingestion/attachments/${encodeURIComponent(attachment.id)}`;
            return (
              <div className="email-attachment-row" key={attachment.id}>
                <FileText size={18} aria-hidden="true" />
                <div><strong>{attachment.filename}</strong><small>{attachment.detectedMime ?? attachment.declaredMime ?? "Unknown type"} · {formatBytes(attachment.sizeBytes)}</small></div>
                <div className="email-attachment-decisions">
                  <small>
                    Model: {attachment.relevance ? relevanceLabel(attachment.relevance) : "No decision"}
                    {(attachment.decodeState === "failed" || attachment.decodeState === "unsupported") && (
                      <Tooltip content={attachmentDecodeDetail(attachment)} placement="top">
                        <span className="email-attachment-info" aria-label={attachmentDecodeDetail(attachment)}><Info size={13} /></span>
                      </Tooltip>
                    )}
                  </small>
                  <label><span className="sr-only">Effective relevance for {attachment.filename}</span><select disabled={busy} value={effective ?? "signature-or-boilerplate"} onChange={(event) => onRelevance(attachment, event.target.value as "incident-evidence" | "signature-or-boilerplate")}><option value="incident-evidence">Relevant evidence</option><option value="signature-or-boilerplate">Not relevant</option></select></label>
                </div>
                <StateBadge state={attachment.scanState} />
                <div className="email-attachment-actions">
                  <Tooltip content={available ? "Preview attachment" : "Preview unavailable"} placement="top"><a className={`icon-button compact${available ? "" : " is-disabled"}`} aria-label={`Preview ${attachment.filename}`} href={available ? `${url}?preview=1` : undefined} target="_blank" rel="noreferrer"><Eye size={15} /></a></Tooltip>
                  <Tooltip content={available ? "Download attachment" : "Download unavailable"} placement="top"><a className={`icon-button compact${available ? "" : " is-disabled"}`} aria-label={`Download ${attachment.filename}`} href={available ? url : undefined} download><Download size={15} /></a></Tooltip>
                </div>
              </div>
            );
          })}
          {!attachments.length && <p className="empty-state compact">No attachments.</p>}
        </div>
      </section>
      {(message || error) && <div className={`email-action-result${error ? " is-error" : ""}`} role={error ? "alert" : "status"}>{error ?? message}</div>}
      <div className="email-detail-actions">
        <button type="button" className="button secondary" disabled={busy} onClick={onRerunFilters}><RotateCw size={15} /> Rerun filters</button>
        <button type="button" className="button secondary" disabled={busy || !intake.filterAssessment?.matches.length} onClick={onReclassify}><RefreshCw size={15} /> Reclassify</button>
        <button type="button" className="button primary" disabled={busy || remaining.length === 0 || repositories.length === 0} onClick={onCreate}><Plus size={15} /> {remaining.length ? `Create ${remaining.length} incident${remaining.length === 1 ? "" : "s"}` : "Incidents created"}</button>
      </div>
    </div>
  );
}

function IncidentCreationDialog({ open, detail, repositories, onClose, onCreated }: {
  open: boolean;
  detail?: EmailIntakeDetailResponse;
  repositories: EmailIngestionResponse["repositories"];
  onClose(): void;
  onCreated(message: string): Promise<void>;
}) {
  const issues = detail?.intake.issues.filter((issue) => issue.category !== "spam") ?? [];
  const remaining = issues.filter((issue) => !(detail?.intake.issueIncidentIds?.[issue.id]?.length));
  const [targets, setTargets] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const targetFor = (issueId: string, fallback: string) => targets[issueId] ?? fallback;
  const submit = async () => {
    if (!detail) return;
    setBusy(true); setError(undefined);
    try {
      const overrides = Object.fromEntries(issues.map((issue) => [issue.id, targetFor(issue.id, issue.targetId)]));
      const result = await createEmailIntakeIncidents(detail.intake.id, overrides);
      await onCreated(`${result.mappings.length} classifier-proposed issue${result.mappings.length === 1 ? "" : "s"} mapped to incidents.`);
      setTargets({});
    } catch (caught) {
      setError(messageFor(caught));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog open={open} title={`Create ${remaining.length} incident${remaining.length === 1 ? "" : "s"}`} onClose={busy ? () => undefined : onClose}>
      <div className="email-incident-dialog-list">
        {issues.map((issue) => {
          const existing = detail?.intake.issueIncidentIds?.[issue.id] ?? [];
          return <article className="email-issue-card" key={issue.id}><div><StateBadge state={issue.category} /><strong>{issue.title}</strong><span>{Math.round(issue.confidence * 100)}%</span></div><p>{issue.summary}</p>{existing.length ? existing.map((id) => <a key={id} href={`/incidents/${encodeURIComponent(id)}`}>View existing incident</a>) : <label>Repository<select value={targetFor(issue.id, issue.targetId)} onChange={(event) => setTargets((current) => ({ ...current, [issue.id]: event.target.value }))}>{repositories.map((repository) => <option key={repository.slug} value={repository.slug}>{repository.slug}</option>)}</select></label>}</article>;
        })}
      </div>
      {error && <div className="email-action-result is-error" role="alert">{error}</div>}
      <div className="dialog-actions"><button type="button" className="button secondary" disabled={busy} onClick={onClose}>Cancel</button><button type="button" className="button primary" disabled={busy || remaining.length === 0 || remaining.some((issue) => !repositories.some((repository) => repository.slug === targetFor(issue.id, issue.targetId)))} onClick={() => void submit()}><Plus size={15} /> Create {remaining.length} incident{remaining.length === 1 ? "" : "s"}</button></div>
    </Dialog>
  );
}

function ReprocessDialog({ open, accounts, onClose, onComplete }: { open: boolean; accounts: EmailAccountConfig[]; onClose(): void; onComplete(): Promise<void> }) {
  const [mode, setMode] = useState<"new" | "lookback">("new");
  const [selected, setSelected] = useState<string[]>(() => accounts.map((account) => account.id));
  const [startAt, setStartAt] = useState(() => localDateTime(Date.now() - 24 * 60 * 60 * 1_000));
  const [endAt, setEndAt] = useState(() => localDateTime(Date.now()));
  const [maxMessages, setMaxMessages] = useState(50);
  const [job, setJob] = useState<EmailReprocessJob>();
  const [error, setError] = useState<string>();
  const [starting, setStarting] = useState(false);
  const stopWatching = useRef<(() => void) | undefined>(undefined);
  useEffect(() => () => stopWatching.current?.(), []);
  const active = starting || job?.status === "queued" || job?.status === "running";
  const run = async () => {
    setError(undefined); setJob(undefined); setStarting(true);
    try {
      const next = await startEmailReprocess({ mode, accountIds: selected, maxMessages, ...(mode === "lookback" ? { startAt: new Date(startAt).toISOString(), endAt: new Date(endAt).toISOString() } : {}) });
      setJob(next);
      setStarting(false);
      stopWatching.current?.();
      if (next.status === "queued" || next.status === "running") {
        stopWatching.current = watchEmailReprocessJob(next.id, (updated) => {
          setJob(updated);
          if (updated.status === "succeeded") void onComplete();
        }, (caught) => setError(messageFor(caught)));
      } else if (next.status === "succeeded") {
        await onComplete();
      }
    } catch (caught) {
      setError(messageFor(caught));
    } finally {
      setStarting(false);
    }
  };
  return (
    <Dialog open={open} title="Reprocess email" onClose={active ? () => undefined : onClose}>
      <div className="email-reprocess-form">
        <fieldset><legend>Mode</legend><label><input type="radio" checked={mode === "new"} onChange={() => setMode("new")} /> New messages only</label><label><input type="radio" checked={mode === "lookback"} onChange={() => setMode("lookback")} /> Look back</label></fieldset>
        <fieldset><legend>Mailboxes</legend>{accounts.length ? accounts.map((account) => <label key={account.id}><input type="checkbox" checked={selected.includes(account.id)} onChange={(event) => setSelected((current) => event.target.checked ? [...new Set([...current, account.id])] : current.filter((id) => id !== account.id))} /> {account.label}</label>) : <small>No enabled mailboxes.</small>}</fieldset>
        {mode === "lookback" && <div className="field-grid"><label>Start<input type="datetime-local" value={startAt} max={endAt} onChange={(event) => setStartAt(event.target.value)} /></label><label>End<input type="datetime-local" value={endAt} min={startAt} max={localDateTime(Date.now())} onChange={(event) => setEndAt(event.target.value)} /></label></div>}
        <div className="email-reprocess-limit"><span className="email-field-label"><label htmlFor="email-reprocess-maximum">Maximum messages</label><Tooltip content="Starts at 50. Increase it when a larger reprocessing run is needed. Unmatched mail stays hidden."><button type="button" className="field-help" aria-label="About reprocessing count"><Info size={14} aria-hidden="true" /></button></Tooltip></span><input id="email-reprocess-maximum" type="number" min={1} step={1} value={maxMessages} onChange={(event) => setMaxMessages(Math.max(1, Math.trunc(Number(event.target.value) || 1)))} /></div>
        {job && <ReprocessProgress job={job} accounts={accounts} />}
        {error && <div className="email-action-result is-error" role="alert">{error}</div>}
      </div>
      <div className="dialog-actions"><button type="button" className="button secondary" disabled={active} onClick={onClose}>{job && !active ? "Done" : "Cancel"}</button><button type="button" className="button primary" disabled={active || selected.length === 0 || accounts.length === 0} onClick={() => void run()}><RotateCw size={15} /> Start reprocessing</button></div>
    </Dialog>
  );
}

function ReprocessProgress({ job, accounts }: { job: EmailReprocessJob; accounts: EmailAccountConfig[] }) {
  const entries: Array<[string, number]> = [["Examined", job.counters.examined], ["Duplicates", job.counters.duplicates], ["Matched", job.counters.matched], ["Classified", job.counters.classified], ["Incidents", job.counters.incidents], ["Hidden unmatched", job.counters.hiddenUnmatched], ["Failed", job.counters.failed]];
  const active = job.status === "queued" || job.status === "running";
  const label = job.status === "succeeded" && job.counters.failed > 0
    ? "Completed with errors"
    : labelFor(job.status);
  const accountLabel = (accountId: string) => accounts.find((account) => account.id === accountId)?.label ?? "Mailbox";
  return <div className="email-reprocess-progress" role={active ? "status" : job.counters.failed > 0 ? "alert" : "status"}>
    <div><strong>{label}</strong>{active && <LoaderCircle className="spin" size={15} />}</div>
    <dl>{entries.map(([entryLabel, value]) => <div key={entryLabel}><dt>{entryLabel}</dt><dd>{value}</dd></div>)}</dl>
    {job.failures.length > 0 && <div className="email-reprocess-failures">
      {job.failures.map((failure, index) => <p key={`${failure.accountId}-${failure.stage}-${index}`}><strong>{accountLabel(failure.accountId)}</strong><span>{failure.reason}</span></p>)}
    </div>}
    {job.error && <p className="email-reprocess-error">{job.error}</p>}
  </div>;
}

function relevanceLabel(value: "incident-evidence" | "signature-or-boilerplate") { return value === "incident-evidence" ? "Relevant evidence" : "Not relevant"; }
function attachmentDecodeDetail(attachment: EmailAttachmentRecord) {
  const reason = attachment.reason ? labelFor(attachment.reason) : "Unknown reason";
  return attachment.decodeState === "unsupported" ? `Text extraction unsupported: ${reason}` : `Text extraction failed: ${reason}`;
}
function labelFor(value: string) { return value.replaceAll("-", " ").replace(/\b\w/gu, (letter) => letter.toUpperCase()); }
function formatDate(value: string) { const parsed = new Date(value); return Number.isNaN(parsed.valueOf()) ? value : parsed.toLocaleString([], { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }); }
function formatBytes(value: number) { if (value < 1_024) return `${value} B`; if (value < 1_048_576) return `${(value / 1_024).toFixed(1)} KB`; return `${(value / 1_048_576).toFixed(1)} MB`; }
function localDateTime(value: number) { const date = new Date(value - new Date(value).getTimezoneOffset() * 60_000); return date.toISOString().slice(0, 16); }
function messageFor(error: unknown) { return error instanceof Error ? error.message : "The email operation failed."; }
