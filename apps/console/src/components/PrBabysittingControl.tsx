import type { PrBabysittingSummary } from "@faultline/contracts";
import { CheckSquare, CircleSlash2, Repeat2, CircleAlert } from "lucide-react";
import { useState } from "react";
import { Tooltip } from "./overlays.js";

export function PrBabysittingControl({ summary, onChange, compact = false, disabled = false, canEnable = true }: {
  summary: PrBabysittingSummary | undefined;
  onChange?(enabled: boolean): Promise<void>;
  compact?: boolean;
  disabled?: boolean;
  canEnable?: boolean;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  if (!summary) return null;
  const { enabled, pending, clean } = summary;
  const available = canEnable && summary.canEnable;
  const explanation = pending ? "Babysitting will start when PR publication finishes. Switch off to cancel it."
    : enabled ? "Switch off PR babysitting. An active repair will finish, then the loop stops."
      : available ? "Address review findings and request another review until the PR is clear."
        : canEnable ? summary.blockReason ?? "Babysitting cannot start on this run right now."
          : "Babysitting needs an open PR and a completed run with its retained thread and workspace.";
  const toggle = async () => {
    if (busy || !onChange) return;
    setBusy(true);
    setError(undefined);
    try { await onChange(!enabled); }
    catch (caught) { setError(caught instanceof Error ? caught.message : "Unable to change PR babysitting."); }
    finally { setBusy(false); }
  };
  return <span className="pr-babysitting-controls">
    <Tooltip content={explanation} placement="bottom">
      <span className="pr-babysitting-control" tabIndex={0}>
        {compact ? <button className="button secondary icon-only"
          aria-label={`PR babysitting: ${enabled ? "on" : "off"}`} aria-pressed={enabled}
          disabled={!onChange || busy || disabled || (!enabled && !available)} onClick={() => void toggle()}>
          {enabled ? <Repeat2 size={16} aria-hidden="true" /> : <CircleSlash2 size={16} aria-hidden="true" />}
        </button> : <label className="pr-babysitting-checkbox">
          <input type="checkbox" checked={enabled} disabled={!onChange || busy || disabled || (!enabled && !available)}
            onChange={() => void toggle()} />Babysit PR
        </label>}
      </span>
    </Tooltip>
    {clean && <Tooltip content={`Reviews clear at ${new Date(clean.updatedAt).toLocaleString()}${clean.headSha ? ` for ${clean.headSha.slice(0, 7)}` : ""}. ${clean.message} Merge checks still apply.`} placement="bottom">
      <span className="pr-reviews-clear" tabIndex={0} role="checkbox" aria-checked="true" aria-readonly="true" aria-label="Reviews clear">
        <CheckSquare size={16} aria-hidden="true" />{!compact && "Reviews clear"}
      </span>
    </Tooltip>}
    {error && (compact ? <Tooltip content={error} placement="bottom">
      <span className="pr-reviews-clear form-error" tabIndex={0} role="alert" aria-label={error}><CircleAlert size={16} aria-hidden="true" /></span>
    </Tooltip> : <span className="form-error" role="alert">{error}</span>)}
  </span>;
}
