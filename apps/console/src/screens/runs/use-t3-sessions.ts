import type { InvestigationJob, T3SessionReference } from "@faultline/contracts";
import { useEffect, useState } from "react";
import { fetchT3Sessions, isT3Run } from "../../api.js";

export function useT3Sessions(run?: InvestigationJob, enabled = true) {
  const [page, setPage] = useState<{
    runId: string;
    items: T3SessionReference[];
    nextCursor?: string;
  }>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  useEffect(() => {
    if (!enabled || !run || !isT3Run(run) || !run.t3ThreadId) return;
    let current = true;
    setBusy(true);
    setError(undefined);
    void fetchT3Sessions(run.id).then((result) => {
      if (current) setPage({ runId: run.id, ...result });
    }).catch((caught) => {
      if (current) setError(caught instanceof Error ? caught.message : "T3 sessions could not be loaded.");
    }).finally(() => {
      if (current) setBusy(false);
    });
    return () => { current = false; };
  }, [enabled, run?.id, run?.t3ThreadId]);
  const currentPage = page?.runId === run?.id ? page : undefined;
  const sessions = [...new Map([
    ...(currentPage?.items ?? []),
    ...(run?.t3Sessions ?? []),
  ].map((session) => [session.sessionId, session])).values()]
    .sort((left, right) => right.startedAt.localeCompare(left.startedAt));
  const onLoadMore = async () => {
    if (!run || !currentPage?.nextCursor || busy) return;
    setBusy(true);
    setError(undefined);
    try {
      const result = await fetchT3Sessions(run.id, currentPage.nextCursor);
      setPage((current) => current?.runId === run.id
        ? { runId: run.id, items: [...current.items, ...result.items], nextCursor: result.nextCursor }
        : current);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "T3 sessions could not be loaded.");
    } finally {
      setBusy(false);
    }
  };
  return { sessions, nextCursor: currentPage?.nextCursor, busy, error, onLoadMore };
}
