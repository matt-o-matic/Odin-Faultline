import type { RepositoryDesiredState } from "@faultline/contracts";
import { History, RotateCcw } from "lucide-react";
import { useState } from "react";
import { Dialog } from "../../components/Dialog.js";

type ConfigurationHistoryProps = {
  busy: boolean;
  currentRevisionId?: string;
  revisions: RepositoryDesiredState[];
  onRestore(revision: RepositoryDesiredState): Promise<void>;
};

export function ConfigurationHistory({
  busy,
  currentRevisionId,
  revisions,
  onRestore,
}: ConfigurationHistoryProps) {
  const [rollbackTarget, setRollbackTarget] =
    useState<RepositoryDesiredState>();
  const restore = async () => {
    if (!rollbackTarget) return;
    try {
      await onRestore(rollbackTarget);
      setRollbackTarget(undefined);
    } catch {
      // The parent keeps the dialog open and renders the actionable API error.
    }
  };

  return (
    <>
      <section className="settings-section">
        <div className="settings-copy">
          <span className="settings-icon">
            <History size={18} aria-hidden="true" />
          </span>
          <div>
            <h2>Configuration history</h2>
            <p>
              Every tenant revision is immutable. Restoring one publishes a
              new audited revision without deleting later history.
            </p>
          </div>
        </div>
        <div className="revision-list" role="list">
          {revisions.map((revision) => {
            const current = revision.revisionId === currentRevisionId;
            return (
              <article
                className="revision-row"
                role="listitem"
                key={revision.revisionId}
              >
                <div>
                  <strong>
                    {current
                      ? "Current revision"
                      : new Date(revision.authoredAt).toLocaleString()}
                  </strong>
                  <small>
                    {new Date(revision.authoredAt).toLocaleString()} ·{" "}
                    {revision.authoredBy}
                  </small>
                  <p className="revision-reason">{revision.auditReason}</p>
                  <div
                    className="revision-summary"
                    aria-label="Configuration contents"
                  >
                    <span>
                      {revision.configuration.repositories.length} repos
                    </span>
                    <span>
                      {revision.configuration.monitorSources.length} sources
                    </span>
                    <span>
                      {revision.configuration.stations.length} agents
                    </span>
                    <span>
                      {revision.configuration.providerRegistrations.length}{" "}
                      providers
                    </span>
                  </div>
                  <code>{revision.revisionId}</code>
                </div>
                {!current && (
                  <button
                    className="button secondary"
                    disabled={busy || !currentRevisionId}
                    aria-label={`Restore ${revision.revisionId}`}
                    onClick={() => setRollbackTarget(revision)}
                  >
                    <RotateCcw size={15} aria-hidden="true" />
                    Restore
                  </button>
                )}
              </article>
            );
          })}
          {revisions.length === 0 && (
            <p className="prose">No retained configuration revisions.</p>
          )}
        </div>
      </section>
      <Dialog
        open={Boolean(rollbackTarget)}
        title="Restore configuration revision?"
        description="Faultline will publish a new revision containing this historical configuration. The historical record remains unchanged."
        onClose={() => setRollbackTarget(undefined)}
      >
        <div className="dialog-body">
          <p className="dialog-callout">
            This replaces the tenant&apos;s current repositories, sources,
            station policies, providers, triage, retention, and rollout policy.
          </p>
          {rollbackTarget && (
            <dl className="metadata">
              <div>
                <dt>Revision</dt>
                <dd><code>{rollbackTarget.revisionId}</code></dd>
              </div>
              <div>
                <dt>Originally published</dt>
                <dd>
                  {new Date(rollbackTarget.authoredAt).toLocaleString()}
                </dd>
              </div>
              <div>
                <dt>Author</dt>
                <dd>{rollbackTarget.authoredBy}</dd>
              </div>
              <div>
                <dt>Reason</dt>
                <dd>{rollbackTarget.auditReason}</dd>
              </div>
              <div>
                <dt>Current revision</dt>
                <dd><code>{currentRevisionId ?? "Unavailable"}</code></dd>
              </div>
            </dl>
          )}
          <div className="dialog-actions">
            <button
              className="button secondary"
              onClick={() => setRollbackTarget(undefined)}
            >
              Cancel
            </button>
            <button
              className="button primary danger"
              disabled={busy || !currentRevisionId}
              onClick={() => void restore()}
            >
              Restore as new revision
            </button>
          </div>
        </div>
      </Dialog>
    </>
  );
}
