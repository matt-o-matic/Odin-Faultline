import type { ApprovalRecord } from "@faultline/contracts";
import { useEffect, useState } from "react";
import { decideApproval } from "../../api.js";
import { Dialog } from "../../components/Dialog.js";

export interface ApprovalDecision {
  approval: ApprovalRecord;
  decision: "approved" | "rejected";
}

export function ApprovalDecisionDialog({
  value,
  onClose,
  onComplete,
}: {
  value?: ApprovalDecision;
  onClose(): void;
  onComplete(): Promise<void>;
}) {
  const [reason, setReason] = useState("");
  const [workspaceCleanup, setWorkspaceCleanup] = useState<"created" | "merged">("merged");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  useEffect(() => {
    setReason("");
    setWorkspaceCleanup("merged");
    setError(undefined);
  }, [value?.approval.id, value?.decision]);
  if (!value) return null;
  const approved = value.decision === "approved";
  const creatingPr = approved && value.approval.type === "change-request-publication";
  const submit = async () => {
    setBusy(true);
    try {
      await decideApproval(
        value.approval.id,
        value.decision,
        reason || undefined,
        creatingPr ? workspaceCleanup === "created" : undefined,
      );
      setReason("");
      setError(undefined);
      await onComplete();
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Decision failed");
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog
      open
      title={approved ? "Approve publication?" : "Reject publication?"}
      description={approved
        ? "This authorizes Faultline to create the provider object. It does not authorize a merge."
        : "The station will stop this publication attempt."}
      onClose={onClose}
    >
      <div className="field-grid single">
        <label>
          Reason (optional)
          <input
            value={reason}
            maxLength={2_000}
            onChange={(event) => setReason(event.target.value)}
          />
        </label>
      </div>
      {creatingPr && (
        <fieldset className="workspace-cleanup-choices" disabled={busy}>
          <legend>Delete workspace</legend>
          <label className="workspace-cleanup-option">
            <input type="radio" name="workspace-cleanup" value="created"
              checked={workspaceCleanup === "created"} onChange={() => setWorkspaceCleanup("created")} />
            <span>After the PR is created</span>
          </label>
          <label className="workspace-cleanup-option">
            <input type="radio" name="workspace-cleanup" value="merged"
              checked={workspaceCleanup === "merged"} onChange={() => setWorkspaceCleanup("merged")} />
            <span>After the PR is merged</span>
          </label>
        </fieldset>
      )}
      {error && <div className="callout warning"><p>{error}</p></div>}
      <div className="dialog-actions">
        <button className="button secondary" onClick={onClose}>Cancel</button>
        <button
          className={`button ${approved ? "primary" : "danger"}`}
          disabled={busy}
          onClick={() => void submit()}
        >
          {approved ? "Approve" : "Reject"}
        </button>
      </div>
    </Dialog>
  );
}
