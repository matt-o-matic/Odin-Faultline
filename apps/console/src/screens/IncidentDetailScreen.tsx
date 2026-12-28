import type { Incident, IncidentDetail } from "@faultline/contracts";
import { ArrowLeft, RefreshCw } from "lucide-react";
import { useCallback, useMemo, useRef, useState } from "react";
import { Link, useNavigate, useParams } from "react-router-dom";
import { fetchIncident } from "../api.js";
import { ScreenHeader } from "../components/Shell.js";
import { Toast, Tooltip } from "../components/overlays.js";
import { EmptyState, ListSkeleton } from "../components/ui.js";
import { RefreshGate, type RefreshIntent } from "../refresh-gate.js";
import { useRevisionRefresh } from "../revision-refresh.js";
import { useEntityRevision } from "../entity-revision.js";
import { IncidentDetailView } from "./incidents/IncidentDrawer.js";

export function IncidentDetailScreen() {
  const { incidentId = "" } = useParams();
  const navigate = useNavigate();
  const [detail, setDetail] = useState<IncidentDetail>();
  const currentDetail = detail?.incident.id === incidentId ? detail : undefined;
  const revision = useEntityRevision({ incidentId, runId: currentDetail?.investigation?.id });
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string>();
  const [notice, setNotice] = useState<string>();
  const refreshGate = useMemo(() => new RefreshGate(), [incidentId]);
  const activeGate = useRef(refreshGate);
  activeGate.current = refreshGate;

  const refresh = useCallback(async (intent: RefreshIntent = "manual") => {
    if (!incidentId) return;
    if (intent === "manual") { setLoading(true); setError(undefined); }
    try {
      await refreshGate.run(intent, async (apiOptions) => {
        const next = await fetchIncident(incidentId, apiOptions);
        if (activeGate.current !== refreshGate) return;
        setDetail(next);
        setError(undefined);
      });
    } catch (caught) {
      if (activeGate.current === refreshGate) setError(caught instanceof Error ? caught.message : "Unable to load incident");
    } finally {
      if (activeGate.current === refreshGate && !refreshGate.running) setLoading(false);
    }
  }, [incidentId, refreshGate]);

  useRevisionRefresh(revision, refresh, { minimumIntervalMilliseconds: 2_000 });

  const flash = (message: string) => {
    setNotice(message);
    window.setTimeout(() => setNotice(undefined), 3_000);
  };
  const changed = async (message: string) => {
    flash(message);
    await refresh("manual");
  };
  const acknowledged = (incident: Incident) => {
    setDetail((current) => current ? { ...current, incident } : current);
    flash("Incident acknowledged");
    void refresh("automatic");
  };

  const incident = currentDetail?.incident;
  return (
    <>
      <ScreenHeader
        title={incident?.canonicalTitle ?? incident?.title ?? "Incident"}
        description={incident
          ? `${incident.error.service} · ${incident.error.environment}`
          : "Incident details"}
      >
        <Link className="button secondary" to="/incidents">
          <ArrowLeft size={16} aria-hidden="true" />
          Back to incidents
        </Link>
        <Tooltip content="Refresh" placement="bottom">
          <button
            className="icon-button"
            aria-label="Refresh incident"
            disabled={loading}
            onClick={() => void refresh("manual")}
          >
            <RefreshCw size={17} aria-hidden="true" />
          </button>
        </Tooltip>
      </ScreenHeader>

      {loading && !currentDetail ? (
        <ListSkeleton />
      ) : error && !currentDetail ? (
        <EmptyState
          error
          title="Incident unavailable"
          detail={error}
          onRetry={() => void refresh("manual")}
        />
      ) : currentDetail ? (
        <IncidentDetailView
          detail={currentDetail}
          onChanged={changed}
          onAcknowledged={acknowledged}
          onOpenIncident={(id) => navigate(`/incidents/${encodeURIComponent(id)}`)}
        />
      ) : null}
      {notice && <Toast>{notice}</Toast>}
    </>
  );
}
