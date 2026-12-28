import {
  activeEventSignatureSuppression,
  incidentRepositorySlug,
  portalRolesAllow,
  type Incident,
  type IncidentDetail,
} from "@faultline/contracts";
import {
  Activity,
  BellOff,
  Bot,
  Check,
  CircleX,
  Cpu,
  Download,
  Eye,
  ExternalLink,
  FileText,
  GitBranch,
  Pencil,
  PlayCircle,
  RotateCcw,
  ShieldCheck,
} from "lucide-react";
import { useEffect, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import {
  acknowledgeIncident,
  reopenIncident,
} from "../../api.js";
import { queueInvestigation } from "../../investigation-launch-api.js";
import {
  fetchIncidentEmailAttachments,
  incidentEmailAttachmentUrl,
  type IncidentEmailAttachment,
} from "../../email-evidence-api.js";
import { InvestigationLaunchDialog } from "../../components/InvestigationLaunchDialog.js";
import { EmailPromotionDialog } from "../../components/EmailPromotionDialog.js";
import { Tooltip } from "../../components/overlays.js";
import { formatDate, humanize, StateBadge } from "../../components/ui.js";
import { formatUsd } from "../../components/CostEstimate.js";
import { useAuth } from "../../auth.js";
import { RunsScreen } from "../RunsScreen.js";
import { T3SessionLineage } from "../runs/RunWorkspace.js";
import { useT3Sessions } from "../runs/use-t3-sessions.js";
import { IncidentActivity } from "./IncidentActivity.js";
import { IncidentRunHistory } from "./IncidentRunHistory.js";
import { IncidentGroupingSection } from "./IncidentGroupingSection.js";
import {
  IncidentEmailSiblings,
  type CombinedSibling,
} from "./IncidentEmailSiblings.js";
import { IncidentOdinSource } from "./IncidentOdinSource.js";
import { IncidentEmailSource } from "./IncidentEmailSource.js";
import { IncidentSuppressionDialog } from "./IncidentSuppressionDialog.js";
import { IncidentCloseDialog } from "./IncidentCloseDialog.js";
import { IncidentRepositoryDialog } from "./IncidentRepositoryDialog.js";
import { IncidentPullRequestRefresh } from "./IncidentPullRequestRefresh.js";
import { JevRecommendation } from "./JevRecommendation.js";

type IncidentDetailViewProps = {
  detail: IncidentDetail;
  onChanged(message: string): Promise<void>;
  onAcknowledged(incident: Incident): void;
  onOpenIncident(incidentId: string): void;
};

export function canOpenEmailPromotion(
  detail: Pick<
    IncidentDetail,
    "incident" | "manualStart" | "availableRepositories"
  >,
  canManageInvestigations: boolean,
): boolean {
  return canManageInvestigations
    && detail.incident.state !== "closed"
    && detail.incident.origin === "email"
    && Boolean(detail.incident.email)
    && (
      detail.manualStart.allowed
      || detail.manualStart.code === "linked-duplicate"
      || (detail.manualStart.code === "repository-unmapped"
        && detail.availableRepositories.length > 0)
    );
}

export function IncidentDetailView({
  detail,
  onChanged,
  onAcknowledged,
  onOpenIncident,
}: IncidentDetailViewProps) {
  const { auth } = useAuth();
  const [params, setParams] = useSearchParams();
  const incident = detail?.incident;
  const investigation = detail?.investigation;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [launchDialogOpen, setLaunchDialogOpen] = useState(false);
  const [emailPromotionOpen, setEmailPromotionOpen] = useState(false);
  const [combinedSelection, setCombinedSelection] = useState<CombinedSibling[]>([]);
  const [suppressionDialogOpen, setSuppressionDialogOpen] = useState(false);
  const [closeDialogOpen, setCloseDialogOpen] = useState(false);
  const [repositoryDialogOpen, setRepositoryDialogOpen] = useState(false);
  const section = params.get("section");
  const activeTab = section === "overview" || section === "evidence" || section === "investigation" || section === "related" || section === "activity"
    ? section : params.has("run") ? "investigation" : "overview";
  const t3Sessions = useT3Sessions(investigation, activeTab === "related");
  const setActiveTab = (tab: string) => {
    const next = new URLSearchParams(params);
    next.set("section", tab);
    setParams(next);
  };

  useEffect(() => {
    setError(undefined);
    setLaunchDialogOpen(false);
    setEmailPromotionOpen(false);
    setCombinedSelection([]);
    setSuppressionDialogOpen(false);
    setCloseDialogOpen(false);
    setRepositoryDialogOpen(false);
  }, [incident?.id, investigation?.id, investigation?.priority?.manual]);

  const perform = async (
    action: () => Promise<unknown>,
    successMessage: string,
  ) => {
    setBusy(true);
    setError(undefined);
    try {
      await action();
      await onChanged(successMessage);
    } catch (caught) {
      setError(
        caught instanceof Error ? caught.message : "The action could not be completed.",
      );
    } finally {
      setBusy(false);
    }
  };
  const acknowledge = async () => {
    setBusy(true);
    setError(undefined);
    try {
      onAcknowledged(await acknowledgeIncident(incident.id));
    } catch (caught) {
      setError(
        caught instanceof Error ? caught.message : "The incident could not be acknowledged.",
      );
    } finally {
      setBusy(false);
    }
  };

  const nano = incident.triage?.nano;
  const mini = incident.triage?.mini;
  const activeSuppression = activeEventSignatureSuppression(incident);
  const defaultOwner = auth.state === "authenticated"
    ? auth.user.displayName
    : "";
  const canSuppress = auth.state === "authenticated"
    && incident.state !== "closed"
    && portalRolesAllow(
      auth.user.roles ?? (auth.method === "local" ? ["tenant-admin"] : []),
      ["incidents:suppress"],
    );
  const canClose = auth.state === "authenticated"
    && incident.state !== "closed"
    && portalRolesAllow(
      auth.user.roles ?? (auth.method === "local" ? ["tenant-admin"] : []),
      ["incidents:acknowledge"],
    );
  const canReopen = auth.state === "authenticated"
    && incident.state === "closed"
    && portalRolesAllow(
      auth.user.roles ?? (auth.method === "local" ? ["tenant-admin"] : []),
      ["incidents:acknowledge"],
    );
  const canPromoteEmail = auth.state === "authenticated"
    && portalRolesAllow(auth.user.roles ?? (auth.method === "local" ? ["tenant-admin"] : []), ["investigations:manage"]);
  const canChangeRepository = canPromoteEmail;
  const repositorySlug = incidentRepositorySlug(incident);
  const emailPromotionEligible = canOpenEmailPromotion(detail, canPromoteEmail);
  const launchSelectable = detail.manualStart.allowed
    || (detail.manualStart.code === "repository-unmapped"
      && detail.availableRepositories.length > 0);
  const restartableInvestigation = investigation
    && ["blocked", "cancelled", "duplicate", "failed"].includes(
      investigation.state,
    );
  const startLabel = emailPromotionEligible
    ? "Promote issue"
    : launchSelectable
    ? investigation
      ? "Start another"
      : "Start investigation"
    : investigation
      ? "In progress"
      : "Unavailable";

  return (
    <>
      <article className="incident-detail-page">
      <section className="incident-summary-panel">
        <div className="drawer-status">
          <StateBadge state={incident.state} />
          <StateBadge state={incident.status} />
          <span className="severity-copy">{incident.severity} severity</span>
        </div>

        {canPromoteEmail && <IncidentPullRequestRefresh key={incident.id} detail={detail} onChanged={onChanged} />}
        <div className="drawer-actions incident-drawer-actions">
        {incident.state !== "closed" && <button
          className="button primary incident-primary-action"
          disabled={(incident.email ? !emailPromotionEligible : !launchSelectable) || busy}
          onClick={() => {
            if (incident.email && emailPromotionEligible) {
              setCombinedSelection([]);
              setEmailPromotionOpen(true);
            } else {
              setLaunchDialogOpen(true);
            }
          }}
        >
          <Bot size={16} aria-hidden="true" />
          {startLabel}
        </button>}
        {canSuppress && (
          <Tooltip
            content={activeSuppression ? "Review signature suppression" : "Suppress this signature"}
            placement="bottom"
          ><button
            className="icon-button suppression-action"
            aria-label={activeSuppression ? "Review signature suppression" : "Suppress this signature"}
            aria-pressed={Boolean(activeSuppression)}
            disabled={busy}
            onClick={() => setSuppressionDialogOpen(true)}
          >
            <BellOff size={16} aria-hidden="true" />
          </button></Tooltip>
        )}
        {!incident.acknowledgedAt && incident.state !== "closed" && (
          <Tooltip content="Acknowledge" placement="bottom"><button
            className="icon-button"
            aria-label="Acknowledge incident"
            disabled={busy}
            onClick={() => void acknowledge()}
          >
            <Check size={17} aria-hidden="true" />
          </button></Tooltip>
        )}
        {canClose && (
          <Tooltip content="Close incident" placement="bottom"><button
            className="icon-button danger"
            aria-label="Close incident"
            disabled={busy}
            onClick={() => setCloseDialogOpen(true)}
          >
            <CircleX size={16} aria-hidden="true" />
          </button></Tooltip>
        )}
        {canReopen && (
          <Tooltip content="Reopen incident" placement="bottom"><button
            className="icon-button"
            aria-label="Reopen incident"
            disabled={busy}
            onClick={() => void perform(
              () => reopenIncident(incident.id),
              "Incident reopened",
            )}
          >
            <RotateCcw size={16} aria-hidden="true" />
          </button></Tooltip>
        )}
        {repositorySlug && (
          <Tooltip content="Repository" placement="bottom"><Link
            className="icon-button"
            aria-label="Open repository"
            to={`/repositories?repository=${encodeURIComponent(repositorySlug)}`}
          >
            <GitBranch size={17} aria-hidden="true" />
          </Link></Tooltip>
        )}
        </div>
      </section>

      {error && (
        <div className="callout warning" role="alert">
          <p>{error}</p>
        </div>
      )}
      {activeSuppression && (
        <div className="callout success suppression-note">
          <BellOff size={17} aria-hidden="true" />
          <div>
            <p>
              <strong>Signature suppression active.</strong>{" "}
              {activeSuppression.reason}
            </p>
            <small>
              Owner: {activeSuppression.owner} · Applied{" "}
              {formatDate(activeSuppression.createdAt)}
              {activeSuppression.expiresAt
                ? ` · Expires ${formatDate(activeSuppression.expiresAt)}`
                : " · No expiration"}
              {` · ${activeSuppression.matchingOccurrences} future match${
                activeSuppression.matchingOccurrences === 1 ? "" : "es"
              } counted`}
            </small>
          </div>
        </div>
      )}
      {incident.combinedInvestigation && incident.state !== "closed" && (
        <div className="callout" role="status">
          <Bot size={17} aria-hidden="true" />
          <div>
            <p>
              <strong>Investigated together with a sibling incident.</strong>{" "}
              Run {incident.combinedInvestigation.jobId} on incident{" "}
              {incident.combinedInvestigation.primaryIncidentId} covers this
              incident; its state follows that run.
            </p>
            <div className="callout-actions">
              <button
                className="button secondary"
                onClick={() => onOpenIncident(incident.combinedInvestigation!.primaryIncidentId)}
              >
                Open primary incident
              </button>
              <Link
                className="button secondary"
                to={`/runs?run=${encodeURIComponent(incident.combinedInvestigation.jobId)}`}
              >
                Open run
              </Link>
            </div>
          </div>
        </div>
      )}
      {!detail.manualStart.allowed && !investigation && !emailPromotionEligible && (
        <div className="callout warning">
          <Bot size={17} aria-hidden="true" />
          <div>
            <p>{detail.manualStart.reason}</p>
            {detail.manualStart.code === "repository-unmapped" && (
              canChangeRepository && detail.availableRepositories.length
                ? <button
                    className="button secondary callout-action"
                    onClick={() => setRepositoryDialogOpen(true)}
                  >
                    Assign repository
                  </button>
                : <Link className="button secondary callout-action" to="/repositories">
                    Configure repositories
                  </Link>
            )}
          </div>
        </div>
      )}

      <nav className="run-tabs incident-tabs" aria-label="Incident sections" role="tablist">
        {([
          ["overview", "Overview"],
          ["evidence", incident.email?.attachmentIds.length
            ? `Evidence (${incident.email.attachmentIds.length})`
            : "Evidence"],
          ["investigation", "Investigation"],
          ["related", "Related"],
          ["activity", "Activity"],
        ] as const).map(([tab, label]) => (
          <button
            key={tab}
            className={activeTab === tab ? "active" : ""}
            aria-selected={activeTab === tab}
            role="tab"
            onClick={() => setActiveTab(tab)}
          >
            {label}
          </button>
        ))}
      </nav>
      <section className="run-tab-panel incident-tab-panel" role="tabpanel" aria-live="polite">

      {activeTab === "overview" && <div className="incident-overview-layout">

      <dl className="metadata">
        {incident.canonicalTitle && incident.canonicalTitle !== incident.title && (
          <div>
            <dt>Raw error title</dt>
            <dd>{incident.title}</dd>
          </div>
        )}
        <div>
          <dt>Repository</dt>
          <dd className="incident-repository-value">
            <span>
              <strong>{repositorySlug ?? "Unmapped"}</strong>
              {incident.repositoryOverride && (
                <small>
                  Override · detected {incident.error.repository?.slug ?? "unmapped"}
                </small>
              )}
            </span>
            {canChangeRepository && detail.availableRepositories.length > 0 && (
              <button
                className="button secondary compact"
                type="button"
                onClick={() => setRepositoryDialogOpen(true)}
              >
                <Pencil size={14} aria-hidden="true" />
                {repositorySlug ? "Change" : "Assign"}
              </button>
            )}
          </dd>
        </div>
        <div>
          <dt>Environment</dt>
          <dd>{incident.error.environment}</dd>
        </div>
        <div>
          <dt>Fingerprint</dt>
          <dd><code>{incident.fingerprint}</code></dd>
        </div>
        <div>
          <dt>First seen</dt>
          <dd>{formatDate(incident.firstSeenAt)}</dd>
        </div>
        <div>
          <dt>Last seen</dt>
          <dd>{formatDate(incident.lastSeenAt)}</dd>
        </div>
        <div>
          <dt>Total occurrences</dt>
          <dd>
            {detail.aggregateOccurrences !== undefined
              ? `${detail.aggregateOccurrences} across ${(detail.linkedDuplicateCount ?? 0) + 1} incidents (${incident.occurrences} on this one)`
              : incident.occurrences}
          </dd>
        </div>
        <div>
          <dt>Estimated API cost</dt>
          <dd>{detail.estimatedCostUsd === undefined ? "No model usage recorded" : `${formatUsd(detail.estimatedCostUsd)} across this incident's runs`}</dd>
        </div>
        <div>
          <dt>Recurrence window</dt>
          <dd>
            {incident.recurrence
              ? `${incident.recurrence.occurrences} in ${Math.round(incident.recurrence.durationMinutes / 60)}h`
              : "Awaiting telemetry"}
          </dd>
        </div>
        {incident.email && <>
          <div><dt>Email sender</dt><dd>{incident.email.sender}</dd></div>
          <div><dt>Email subject</dt><dd>{incident.email.subject || "(no subject)"}</dd></div>
          <div><dt>Email category</dt><dd>{incident.email.category} · issue {incident.email.issueId}</dd></div>
          <div><dt>Conversation</dt><dd>{incident.email.conversationId ?? "Unlinked"}</dd></div>
          <div><dt>Email summary</dt><dd>{incident.email.summary}</dd></div>
          <div><dt>Classifier rationale</dt><dd>{incident.email.rationale}</dd></div>
        </>}
        <div>
          <dt>Promotion</dt>
          <dd>{incident.promotionReason ?? "Not promoted"}</dd>
        </div>
        <div>
          <dt>Acknowledged</dt>
          <dd>
            {incident.acknowledgedAt
              ? `${formatDate(incident.acknowledgedAt)} · ${incident.acknowledgedBy}`
              : "No"}
          </dd>
        </div>
        {incident.closure && <>
          <div><dt>Closing code</dt><dd>{humanize(incident.closure.code)}</dd></div>
          <div><dt>Closed</dt><dd>{formatDate(incident.closure.closedAt)} · {incident.closure.closedBy}</dd></div>
          {incident.closure.note && <div><dt>Closing note</dt><dd>{incident.closure.note}</dd></div>}
        </>}
      </dl>

      <section className="detail-section">
        <h3>Lightweight triage</h3>
        {activeSuppression ? (
          <div className="callout success">
            <BellOff size={17} aria-hidden="true" />
            <p>
              Lightweight triage is paused for future matches while this
              signature suppression remains active.
            </p>
          </div>
        ) : incident.triage?.state === "pending" ? (
          <div className="callout">
            <Bot size={17} aria-hidden="true" />
            <p>
              Waiting for low-cost classification. Full investigation has not
              started.
            </p>
          </div>
        ) : incident.triage?.state === "failed" ? (
          <div className="callout warning">
            <Bot size={17} aria-hidden="true" />
            <p>
              {incident.triage.failureReason
                ?? "Classification failed and requires attention."}
            </p>
          </div>
        ) : incident.triage ? (
          <div className="triage-summary">
            <article>
              <span>Nano class</span>
              <strong>
                {nano
                  ? `${nano.classification} · ${Math.round(nano.confidence * 100)}%`
                  : "Not reported"}
              </strong>
              <small>{nano?.resolvedModel ?? "—"}</small>
            </article>
            <article>
              <span>Mini triage</span>
              <strong>
                {mini
                  ? `${mini.severity} · ${mini.userImpact} impact`
                  : "Not reported"}
              </strong>
              <small>
                {mini ? `${mini.recovery} · ${mini.resolvedModel}` : "—"}
              </small>
            </article>
            {(mini?.rationale || nano?.rationale) && (
              <p>{mini?.rationale ?? nano?.rationale}</p>
            )}
            <p>
              Recovery labels are inferred from telemetry. Operator event
              signature suppressions are shown separately above.
            </p>
          </div>
        ) : (
          <p className="prose">
            This environment is outside the production/staging triage policy.
          </p>
        )}
      </section>
      </div>}

      {activeTab === "investigation" && <IncidentRunHistory key={incident.id} incidentId={incident.id} selectedId={params.get("run") ?? investigation?.id} />}
      {activeTab === "investigation" && (params.get("run") || investigation ? (
        <RunsScreen embeddedRunId={params.get("run") ?? investigation?.id} incidentId={incident.id}
          modelComparison={<JevRecommendation incident={incident} investigation={investigation} canManage={canPromoteEmail} onChanged={onChanged} />}
        />
      ) : <>
        <section className="detail-section incident-empty-panel"><Bot size={22} aria-hidden="true" /><h3>No investigation started</h3><p>{detail.manualStart.reason}</p></section>
        <JevRecommendation incident={incident} canManage={canPromoteEmail} onChanged={onChanged} />
      </>)}

      {activeTab === "evidence" && <div className="incident-evidence-layout">
        {incident.email && <IncidentEmailSource incidentId={incident.id} />}
        {incident.error.attributes.ingestion === "odin" && <IncidentOdinSource incidentId={incident.id} reportUrl={incident.error.attributes.reportUrl} reopenings={incident.odinReopenings} />}
        {incident.email && <IncidentEmailEvidence incidentId={incident.id} />}
        <section className="detail-section incident-panel">
          <h3>Captured evidence</h3>
          <pre>
            {incident.error.stack
              ? `${incident.error.message}\n${incident.error.stack}`
              : incident.error.message}
          </pre>
        </section>
      </div>}

      {activeTab === "related" && <>
        <RelatedRecords detail={detail} />
        <IncidentEmailSiblings
          detail={detail}
          canCombine={emailPromotionEligible}
          onInvestigateTogether={(selection) => {
            setCombinedSelection(selection);
            setEmailPromotionOpen(true);
          }}
          onOpenIncident={onOpenIncident}
        />
        <T3SessionLineage {...t3Sessions} endpoint={investigation?.t3Environment?.endpoint} />
        <IncidentGroupingSection
          detail={detail}
          busy={busy}
          perform={perform}
          onOpenIncident={onOpenIncident}
        />
      </>}

      {activeTab === "activity" && <><IncidentActivity key={incident.id} incidentId={incident.id} /><section className="detail-section timeline incident-panel">
        <h3>Resolution history</h3>
        <ol>
          {incident.timeline.slice().reverse().slice(0, 12).map((event) => (
            <li key={event.id}>
              <span><Activity size={13} aria-hidden="true" /></span>
              <div>
                <strong>{event.label}</strong>
                {event.detail && <p>{event.detail}</p>}
                <time>{formatDate(event.at)}</time>
              </div>
            </li>
          ))}
        </ol>
      </section></>}
      </section>
      </article>
      <InvestigationLaunchDialog
        open={launchDialogOpen}
        incidentId={incident.id}
        jobId={restartableInvestigation ? detail.investigation?.id : undefined}
        mode={restartableInvestigation ? "restart" : "start"}
        onClose={() => setLaunchDialogOpen(false)}
        onSubmit={async (input) => {
          await queueInvestigation(incident.id, input);
          await onChanged("Investigation prioritized for immediate work");
          setLaunchDialogOpen(false);
        }}
      />
      {incident.email && <EmailPromotionDialog
        open={emailPromotionOpen}
        incidentId={incident.id}
        metadata={incident.email}
        combined={combinedSelection}
        onClose={() => {
          setEmailPromotionOpen(false);
          setCombinedSelection([]);
        }}
        onComplete={onChanged}
      />}
      <IncidentSuppressionDialog
        incident={incident}
        activeSuppression={activeSuppression}
        defaultOwner={defaultOwner}
        open={suppressionDialogOpen}
        onClose={() => setSuppressionDialogOpen(false)}
        onComplete={onChanged}
      />
      <IncidentCloseDialog
        incident={incident}
        open={closeDialogOpen}
        onClose={() => setCloseDialogOpen(false)}
        onComplete={onChanged}
      />
      <IncidentRepositoryDialog
        incident={incident}
        repositories={detail.availableRepositories}
        open={repositoryDialogOpen}
        onClose={() => setRepositoryDialogOpen(false)}
        onComplete={onChanged}
      />
    </>
  );
}

function IncidentEmailEvidence({ incidentId }: { incidentId: string }) {
  const { auth } = useAuth();
  const [attachments, setAttachments] = useState<IncidentEmailAttachment[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string>();
  const canDownload = auth.state === "authenticated"
    && portalRolesAllow(
      auth.user.roles ?? (auth.method === "local" ? ["tenant-admin"] : []),
      ["artifacts:download"],
    );

  const load = async () => {
    setLoading(true);
    setError(undefined);
    try {
      setAttachments((await fetchIncidentEmailAttachments(incidentId)).attachments);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Unable to load email attachments");
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void load();
  }, [incidentId]);

  return (
    <section className="detail-section incident-panel incident-attachments" aria-labelledby="incident-attachments-title">
      <div className="section-heading">
        <div>
          <h3 id="incident-attachments-title">Email attachments</h3>
        </div>
      </div>
      {loading ? (
        null
      ) : error ? (
        <div className="callout warning" role="alert">
          <p>{error}</p>
          <button className="button secondary" onClick={() => void load()}>Retry</button>
        </div>
      ) : attachments.length === 0 ? (
        <p className="prose">No email attachments are associated with this incident.</p>
      ) : (
        <ul className="incident-attachment-list">
          {attachments.map((attachment) => {
            const mime = attachment.detectedMime ?? attachment.declaredMime ?? "Unknown type";
            return (
              <li key={attachment.id}>
                <span className="incident-attachment-icon"><FileText size={18} aria-hidden="true" /></span>
                <span className="incident-attachment-copy">
                  <strong>{attachment.filename}</strong>
                  <small>{mime} · {formatBytes(attachment.sizeBytes)}</small>
                </span>
                <span className="incident-attachment-state">
                  <StateBadge state={attachment.relevance === "signature-or-boilerplate" ? "not relevant" : "relevant evidence"} />
                  <small>{humanize(attachment.scanState)} · {humanize(attachment.decodeState)}</small>
                </span>
                <span className="incident-attachment-actions">
                  {canDownload && attachment.previewAvailable && <Tooltip content="Preview" placement="bottom"><a
                    className="icon-button"
                    aria-label={`Preview ${attachment.filename}`}
                    href={incidentEmailAttachmentUrl(incidentId, attachment.id, true)}
                    target="_blank"
                    rel="noreferrer"
                  ><Eye size={16} aria-hidden="true" /></a></Tooltip>}
                  {canDownload && attachment.downloadAvailable && <Tooltip content="Download" placement="bottom"><a
                    className="icon-button"
                    aria-label={`Download ${attachment.filename}`}
                    href={incidentEmailAttachmentUrl(incidentId, attachment.id)}
                  ><Download size={16} aria-hidden="true" /></a></Tooltip>}
                </span>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}

function RelatedRecords({ detail }: { detail: IncidentDetail }) {
  const { incident, investigation } = detail;
  const issueUrl = incident.githubIssueUrl ?? investigation?.providerReferences.find((reference) =>
    reference.adapterId === "github" && reference.kind === "issue")?.url;
  const pullRequestUrl = incident.pullRequestUrl ?? investigation?.providerReferences.find((reference) =>
    reference.kind === "pull-request" || reference.kind === "merge-request")?.url;
  const repositorySlug = incidentRepositorySlug(incident);
  const records: Array<{
    key: string;
    icon: typeof GitBranch;
    label: string;
    detail: string;
    to?: string;
    href?: string;
  }> = [];
  if (repositorySlug) records.push({
    key: "repository",
    icon: GitBranch,
    label: "Repository",
    detail: repositorySlug,
    to: `/repositories?repository=${encodeURIComponent(repositorySlug)}`,
  });
  if (investigation) {
    records.push({
      key: "run",
      icon: PlayCircle,
      label: "Run",
      detail: investigation.id,
      to: `/runs?run=${encodeURIComponent(investigation.id)}`,
    });
    records.push({
      key: "approvals",
      icon: ShieldCheck,
      label: "Approvals",
      detail: "Publication decisions for this run",
      to: `/approvals?run=${encodeURIComponent(investigation.id)}`,
    });
    if (investigation.claimedBy) records.push({
      key: "station",
      icon: Cpu,
      label: "Developer agent",
      detail: investigation.claimedBy,
      to: `/devices?endpoint=${encodeURIComponent(investigation.claimedBy)}`,
    });
  }
  if (issueUrl) records.push({
    key: "issue",
    icon: ExternalLink,
    label: "Provider issue",
    detail: issueUrl,
    href: issueUrl,
  });
  if (pullRequestUrl) records.push({
    key: "pull-request",
    icon: ExternalLink,
    label: "Pull request",
    detail: pullRequestUrl,
    href: pullRequestUrl,
  });

  return (
    <section className="detail-section incident-panel">
      <h3>Faultline records</h3>
      {records.length ? <ul className="incident-related-list">
        {records.map((record) => {
          const Icon = record.icon;
          const content = <>
            <span className="incident-related-icon"><Icon size={17} aria-hidden="true" /></span>
            <span><strong>{record.label}</strong><small>{record.detail}</small></span>
            <ExternalLink size={14} aria-hidden="true" />
          </>;
          return <li key={record.key}>{record.to
            ? <Link to={record.to}>{content}</Link>
            : <a href={record.href} target="_blank" rel="noreferrer">{content}</a>}
          </li>;
        })}
      </ul> : <p className="prose">No repository, run, approval, station, or provider record is linked yet.</p>}
    </section>
  );
}

function formatBytes(bytes: number): string {
  if (bytes < 1_024) return `${bytes} B`;
  if (bytes < 1_048_576) return `${(bytes / 1_024).toFixed(1)} KB`;
  return `${(bytes / 1_048_576).toFixed(1)} MB`;
}
