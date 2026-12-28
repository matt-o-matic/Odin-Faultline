import type { AuditPage } from "@faultline/contracts";
import { RefreshCw } from "lucide-react";
import { useCallback, useRef, useState } from "react";
import { request } from "../../api.js";
import { Tooltip } from "../../components/overlays.js";
import { EmptyState, formatDate, Pagination, StateBadge } from "../../components/ui.js";
import { RefreshGate, type RefreshIntent } from "../../refresh-gate.js";
import { useRevisionRefresh } from "../../revision-refresh.js";
import { useSystem } from "../../system.js";

export function IncidentActivity({ incidentId }: { incidentId: string }) {
  const { revisions } = useSystem();
  const [page, setPage] = useState(1);
  const [data, setData] = useState<AuditPage>();
  const [error, setError] = useState<string>();
  const [loading, setLoading] = useState(true);
  const gate = useRef(new RefreshGate()).current;
  const load = useCallback(async (intent: RefreshIntent = "manual") => {
    if (intent === "manual") setLoading(true);
    try {
      await gate.run(intent, async (apiOptions) => {
        const next = await request<AuditPage>(
          `/api/incidents/${encodeURIComponent(incidentId)}/activity?page=${page}&pageSize=20`, apiOptions,
        );
        setData(next);
        setError(undefined);
      });
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Incident history is unavailable");
    } finally { if (!gate.running) setLoading(false); }
  }, [gate, incidentId, page]);
  useRevisionRefresh(revisions.activity, load);
  return <section className="detail-section" aria-label="Incident activity" aria-busy={loading}>
    <div className="section-heading"><h3>Incident history</h3>
      <Tooltip content="Refresh history"><button className="icon-button" aria-label="Refresh incident history" onClick={() => void load()}><RefreshCw size={16} /></button></Tooltip>
    </div>
    {error ? <EmptyState error title="History unavailable" detail={error} onRetry={() => void load()} />
      : loading && !data ? null
      : !data?.items.length ? <EmptyState title="No recorded history" detail="Audited actions for this incident and its runs will appear here." />
      : <ol className="incident-history-list">{data.items.map((audit) => <li key={audit.id}>
          <strong>{audit.action}</strong> <StateBadge state={audit.outcome} />
          <p>{audit.actor}{audit.reason ? ` · ${audit.reason}` : ""}</p>
          <small>{audit.targetType} · {audit.targetId} · {formatDate(audit.at)}</small>
        </li>)}</ol>}
    {data && <Pagination page={page} pageSize={20} total={data.total} onPage={setPage} />}
  </section>;
}
