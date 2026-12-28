import type { ApprovalDetail } from "@faultline/contracts";
import { Check, ExternalLink, XCircle } from "lucide-react";
import { Link } from "react-router-dom";
import { Drawer } from "../../components/Drawer.js";
import {
  EmptyState,
  formatDate,
  ListSkeleton,
  StateBadge,
} from "../../components/ui.js";

interface ApprovalDrawerProps {
  detail?: ApprovalDetail;
  error?: string;
  loading: boolean;
  open: boolean;
  onClose(): void;
  onDecision(value: "approved" | "rejected"): void;
  onRetryLoad(): void;
}

export function ApprovalDrawer({
  detail,
  error,
  loading,
  open,
  onClose,
  onDecision,
  onRetryLoad,
}: ApprovalDrawerProps) {
  const approval = detail?.approval;
  const changeRequest = approval?.type === "change-request-publication";
  return (
    <Drawer
      open={open}
      title={approval
        ? changeRequest
          ? "Approve change-request publication"
          : "Approve tracker publication"
        : "Publication approval"}
      subtitle={approval?.id}
      onClose={onClose}
    >
      {loading && !detail ? (
        <ListSkeleton />
      ) : error && !detail ? (
        <EmptyState
          error
          title="Approval unavailable"
          detail={error}
          onRetry={onRetryLoad}
        />
      ) : detail && approval ? (
        <>
          <div className="drawer-status">
            <StateBadge state={approval.status} />
            <span>
              {changeRequest
                ? "Approval opens a pull or merge request. Faultline never merges."
                : "Approval creates the provider issue or work item."}
            </span>
          </div>
          {(detail.actions.approve.allowed || detail.actions.reject.allowed) && (
            <div className="drawer-actions">
              <button
                className="button primary"
                onClick={() => onDecision("approved")}
              >
                <Check size={16} />
                {changeRequest ? "Approve opening request" : "Approve creating item"}
              </button>
              <button
                className="button danger"
                onClick={() => onDecision("rejected")}
              >
                <XCircle size={16} />
                Reject
              </button>
            </div>
          )}
          {!detail.actions.approve.allowed && approval.status === "pending" && (
            <div className="callout warning">
              <p>{detail.actions.approve.reason}</p>
            </div>
          )}
          <dl className="metadata">
            <div><dt>Repository</dt><dd>{approval.repositorySlug}</dd></div>
            <div><dt>Run state</dt><dd><StateBadge state={detail.job.state} /></dd></div>
            <div><dt>Requested by</dt><dd>{approval.requestedBy}</dd></div>
            <div><dt>Requested</dt><dd>{formatDate(approval.requestedAt)}</dd></div>
            <div><dt>Decided by</dt><dd>{approval.decidedBy ?? "Pending"}</dd></div>
            <div><dt>Decision time</dt><dd>{formatDate(approval.decidedAt)}</dd></div>
            <div><dt>Consumed</dt><dd>{approval.consumedAt ? formatDate(approval.consumedAt) : "Not consumed"}</dd></div>
            <div><dt>Publication boundary</dt><dd>{changeRequest ? "Open request only" : "Create item only"}</dd></div>
          </dl>
          <section className="detail-section">
            <h3>Investigation context</h3>
            <div className="approval-context-links">
              <Link to={`/incidents/${encodeURIComponent(detail.incident.id)}`}>
                {detail.incident.title}
              </Link>
              <Link to={`/runs?run=${encodeURIComponent(detail.job.id)}`}>
                Run {detail.job.id}
              </Link>
            </div>
            {detail.job.message && (
              <p className="prose">{detail.job.message}</p>
            )}
          </section>
          <section className="detail-section">
            <h3>Publication summary</h3>
            <div className="callout"><p>{approval.summary}</p></div>
          </section>
          {approval.decisionReason && (
            <section className="detail-section">
              <h3>
                {approval.status === "cancelled"
                  ? "Cancellation reason"
                  : "Decision reason"}
              </h3>
              <p className="prose">{approval.decisionReason}</p>
            </section>
          )}
          <PublishedObjects detail={detail} />
          <section className="detail-section">
            <h3>What this approval does</h3>
            <div className="callout">
              <p>
                {changeRequest
                  ? "Faultline may push its prepared branch and open the pull or merge request. Review and merge remain entirely in the provider under the repository's existing process."
                  : "Faultline may create the requested issue or work item. This decision does not authorize a code publication or merge."}
              </p>
            </div>
          </section>
        </>
      ) : null}
    </Drawer>
  );
}

function PublishedObjects({ detail }: { detail: ApprovalDetail }) {
  if (detail.providerReferences.length === 0) {
    if (detail.approval.status !== "consumed") return null;
    return (
      <section className="detail-section">
        <h3>Provider result</h3>
        <p className="section-copy">
          The approval was consumed, but the run has not reported the resulting
          provider object yet.
        </p>
      </section>
    );
  }
  return (
    <section className="detail-section">
      <h3>Provider result</h3>
      <div className="provider-list">
        {detail.providerReferences.map((reference) => (
          <div
            className="provider-row"
            key={`${reference.adapterId}:${reference.kind}:${reference.externalId}`}
          >
            <span>
              <strong>{reference.title ?? reference.externalId}</strong>
              <small>
                {reference.adapterId} · {reference.kind} · {reference.status}
              </small>
            </span>
            <a
              className="icon-button"
              href={reference.url}
              target="_blank"
              rel="noreferrer"
              aria-label={`Open ${reference.kind}`}
            >
              <ExternalLink size={15} />
            </a>
          </div>
        ))}
      </div>
    </section>
  );
}
