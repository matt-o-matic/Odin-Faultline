import { summarizePrBabysitting } from "@faultline/contracts";
import type { CommandState, IncidentDetail } from "@faultline/contracts";
import { ExternalLink, RefreshCw } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { request } from "../../api.js";
import { PrBabysittingControl } from "../../components/PrBabysittingControl.js";
import { setRunPrBabysitting } from "../run-conversation-api.js";
import { Tooltip } from "../../components/overlays.js";
import { withApiActivity, waitForApiPoll } from "../../api-activity.js";

export function IncidentPullRequestRefresh({ detail, onChanged }: {
  detail: IncidentDetail;
  onChanged(message: string): Promise<void>;
}) {
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string>();
  const [error, setError] = useState<string>();
  const active = useRef<AbortController | undefined>(undefined);
  useEffect(() => () => active.current?.abort(), []);
  const references = detail.investigation?.providerReferences.filter((reference) => reference.kind === "pull-request") ?? [];
  const reference = detail.incident.pullRequestUrl
    ? references.find((candidate) => candidate.url === detail.incident.pullRequestUrl)
    : references.length === 1 ? references[0] : undefined;
  if (!reference || !detail.investigation || detail.investigation.archivedAt) return null;

  const refresh = async () => {
    if (active.current) return;
    const controller = new AbortController();
    active.current = controller;
    setBusy(true);
    setError(undefined);
    setMessage(undefined);
    const path = `/api/incidents/${encodeURIComponent(detail.incident.id)}/pull-request/refresh`;
    try {
      await withApiActivity(async (signal) => {
        const { commandId } = await request<{ commandId: string }>(path, {
          method: "POST", signal,
        });
        const deadline = Date.now() + 60_000;
        while (Date.now() < deadline) {
          const result = await request<{ state: CommandState; message?: string }>(
            `${path}/${encodeURIComponent(commandId)}`, { signal },
          );
          if (result.state === "succeeded") {
            const resultMessage = result.message ?? "PR status refreshed.";
            setMessage(resultMessage);
            await onChanged(resultMessage);
            return;
          }
          if (["failed", "rejected", "cancelled", "expired", "dead-letter"].includes(result.state)) {
            throw new Error(result.message ?? "The PR check could not complete. Try again.");
          }
          await waitForApiPoll(signal);
        }
        throw new Error("The PR check is still pending. The Developer may be offline or busy. Try again shortly.");
      }, { signal: controller.signal });
    } catch (caught) {
      if (!controller.signal.aborted) setError(caught instanceof Error ? caught.message : "The PR check failed.");
    } finally {
      if (!controller.signal.aborted) setBusy(false);
      active.current = undefined;
    }
  };

  return <div className="incident-pr-refresh">
    <a className="button secondary" href={reference.url} target="_blank" rel="noreferrer">
      <ExternalLink size={16} aria-hidden="true" />Open PR #{reference.externalId}
    </a>
    <PrBabysittingControl summary={summarizePrBabysitting(detail.investigation)} compact onChange={async enabled => {
      await setRunPrBabysitting(detail.investigation!.id, enabled);
      await onChanged(`PR babysitting ${enabled ? "enabled" : "disabled"}.`);
    }} />
    <Tooltip content={`Check only PR #${reference.externalId} for a merge`} placement="bottom">
      <button className="button secondary" disabled={busy} onClick={() => void refresh()}>
        <RefreshCw size={16} aria-hidden="true" />Check PR merge
      </button>
    </Tooltip>
    {message && <span role="status">{message}</span>}
    {error && <span className="form-error" role="alert">{error}</span>}
  </div>;
}
