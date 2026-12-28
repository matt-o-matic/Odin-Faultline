import type { InvestigationJob, RunCost } from "@faultline/contracts";
import { Info } from "lucide-react";
import { Tooltip } from "./overlays.js";

const COST_BASIS = "Estimated at public API list prices from the tokens each model turn or request used.";

const tokens = new Intl.NumberFormat("en-US", { notation: "compact", maximumFractionDigits: 1 });

/** A dollar amount: cents under $1,000, whole dollars above. */
export function formatUsd(usd: number): string {
  if (usd > 0 && usd < 0.01) return "<$0.01";
  return usd.toLocaleString("en-US", {
    style: "currency",
    currency: "USD",
    maximumFractionDigits: usd >= 1000 ? 0 : 2,
    minimumFractionDigits: usd >= 1000 ? 0 : 2,
  });
}

/** Model turns (T3 protocol 2) and requests (protocol 1) a session counted. */
function usageCount(usage: { requests: number; turns?: number }): string {
  const parts = [
    ...(usage.turns ? [`${usage.turns.toLocaleString("en-US")} turn${usage.turns === 1 ? "" : "s"}`] : []),
    ...(usage.requests || !usage.turns
      ? [`${usage.requests.toLocaleString("en-US")} request${usage.requests === 1 ? "" : "s"}`]
      : []),
  ];
  return parts.join(" + ");
}

/** A list cell with an estimated cost, or a dash when none was recorded. */
export function CostCell({ usd, className = "" }: { usd?: number; className?: string }) {
  return usd === undefined
    ? <span className={`cost-cell empty ${className}`.trim()} title="No model usage recorded">—</span>
    : <span className={`cost-cell ${className}`.trim()} title={COST_BASIS}>{formatUsd(usd)}</span>;
}

/** A run's estimated cost with the token usage behind each session. */
export function RunCostDetails({ cost, followUps }: {
  cost?: RunCost;
  followUps?: InvestigationJob["followUps"];
}) {
  const estimated = cost?.sessions.some((session) => session.usage.cacheEstimated);
  const count = followUps?.status !== "unavailable" ? followUps?.count : undefined;
  return <div className="run-cost-details">
    <dl className="metadata">
      <div><dt>Estimated API cost</dt><dd>{cost ? <strong>{formatUsd(cost.estimatedUsd)}</strong> : "No model usage recorded"}
        {cost?.unpricedModels?.length ? <small>Excludes {cost.unpricedModels.join(", ")}, which {cost.unpricedModels.length === 1 ? "has" : "have"} no list price.</small> : null}
      </dd></div>
      <div>
        <dt className="follow-ups-heading">Follow-ups before merge
          <Tooltip content={<>
            Additional prompts after the initial investigation prompt, including your instructions and automated fixes.
            Review rounds contribute to this total, as do clarification and other rework.
            Tool calls and polling are excluded. The count stops at merge.
            {followUps && <p>Last observed: {new Date(followUps.observedAt).toLocaleString()}.</p>}
          </>}>
            <button type="button" className="icon-button" aria-label="About follow-ups before merge"><Info size={15} aria-hidden="true" /></button>
          </Tooltip>
        </dt>
        <dd>{count === undefined ? "Unavailable" : <>
          <strong>{followUps?.status === "partial" ? "At least " : ""}{count.toLocaleString("en-US")}</strong>
          {!followUps?.mergedAt ? " so far" : null}
        </>}
          {count === undefined || followUps?.status === "partial" ? <small>Complete prompt history is unavailable.</small> : null}
        </dd>
      </div>
      {cost?.sessions.map((session) => {
        const usage = session.usage;
        return <div key={session.sessionId}>
          <dt>{session.modelId}{session.fastMode ? " · fast" : ""}</dt>
          <dd>
            {session.estimatedUsd === undefined ? "No list price" : formatUsd(session.estimatedUsd)}
            <small>{usageCount(usage)}
              {" · "}{tokens.format(usage.inputTokens)} input ({tokens.format(usage.cachedInputTokens)} cached
              {usage.cacheWriteTokens ? `, ${tokens.format(usage.cacheWriteTokens)} written to cache` : ""})
              {" · "}{tokens.format(usage.outputTokens)} output</small>
          </dd>
        </div>;
      })}
    </dl>
    {cost && <p className="run-cost-note">{COST_BASIS}{estimated ? " Claude does not report cache use per request, so its cache reads and writes are inferred from prompt sizes." : ""}</p>}
  </div>;
}
