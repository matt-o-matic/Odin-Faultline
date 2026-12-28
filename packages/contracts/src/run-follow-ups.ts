import { z } from "zod";
import type { InvestigationJob } from "./runtime.js";

export const SessionPromptCountSchema = z.object({
  count: z.number().int().nonnegative().optional(),
  status: z.enum(["complete", "partial", "unavailable"]),
  observedAt: z.string().datetime({ offset: true }),
  mergedAt: z.string().datetime({ offset: true }).optional(),
  historyIncomplete: z.boolean().optional(),
}).strict();
export type SessionPromptCount = z.infer<typeof SessionPromptCountSchema>;

export const RunFollowUpSessionSchema = SessionPromptCountSchema.extend({
  sessionId: z.string().trim().min(1).max(240),
  adapterId: z.string().trim().min(1).max(120),
});
export type RunFollowUpSession = z.infer<typeof RunFollowUpSessionSchema>;

export const RunFollowUpsSchema = SessionPromptCountSchema.extend({
  sessions: z.array(RunFollowUpSessionSchema).max(100),
  historyTruncated: z.boolean().optional(),
});
export type RunFollowUps = z.infer<typeof RunFollowUpsSchema>;

/** The last linked PR merge completes the run; unknown merge time cannot be approximated. */
export function followUpMergeCutoff(references: InvestigationJob["providerReferences"]): string | undefined {
  const prs = references.filter((ref) => ref.kind === "pull-request" || ref.kind === "merge-request");
  return prs.length && prs.every((ref) => ref.status.toUpperCase() === "MERGED" && ref.mergedAt)
    ? prs.map((ref) => ref.mergedAt!).sort((a, b) => Date.parse(a) - Date.parse(b)).at(-1)
    : undefined;
}

/** Retain one summary per session, never one counter increment per report or replay. */
export function mergeRunFollowUps(
  job: Pick<InvestigationJob, "followUps" | "providerReferences" | "engineRoutes" | "engineSessionId" | "codexThreadId" | "engineId" | "t3Sessions">,
  updates: RunFollowUpSession[] = [],
  observedAt = new Date().toISOString(),
): RunFollowUps {
  const mergedAt = followUpMergeCutoff(job.providerReferences);
  const mergedWithoutTime = job.providerReferences.some((ref) =>
    (ref.kind === "pull-request" || ref.kind === "merge-request") && ref.status.toUpperCase() === "MERGED" && !ref.mergedAt);
  if (mergedAt && !mergedWithoutTime && job.followUps?.mergedAt === mergedAt && job.followUps.status === "complete") {
    return job.followUps;
  }
  const sessions = new Map((job.followUps?.sessions ?? []).map((session) => [session.sessionId, session]));
  const remember = (sessionId: string | undefined, adapterId: string | undefined) => {
    if (sessionId && !sessions.has(sessionId)) sessions.set(sessionId, {
      sessionId, adapterId: adapterId ?? "unknown", status: "unavailable", observedAt,
    });
  };
  for (const route of job.engineRoutes ?? []) remember(route.engineSessionId, route.selection.adapterId);
  remember(job.engineSessionId ?? job.codexThreadId, job.engineId);
  remember(job.codexThreadId, "codex");
  for (const session of job.t3Sessions ?? []) remember(session.sessionId, session.adapterId);
  for (const update of updates) {
    const previous = sessions.get(update.sessionId);
    // Uncut live reports must never replace the finalized before-merge count.
    if (mergedAt && update.mergedAt !== mergedAt) continue;
    if (mergedAt && previous?.mergedAt === mergedAt && previous.status === "complete" && update.status === "unavailable") continue;
    // A broker-created unavailable placeholder is not a newer Device observation.
    if (previous?.count !== undefined && previous.mergedAt === update.mergedAt && previous.observedAt > update.observedAt) continue;
    // A rewind, omitted history or failed read cannot erase already observed effort.
    const historyIncomplete = previous?.historyIncomplete || (previous?.count !== undefined && update.count !== undefined
      && update.status !== "unavailable" && previous.mergedAt === update.mergedAt && update.count < previous.count);
    const next = previous?.count !== undefined && previous.mergedAt === update.mergedAt
      && (update.status === "unavailable" || update.count === undefined || update.count < previous.count)
      ? { ...update, count: previous.count, status: "partial" as const } : update;
    sessions.set(update.sessionId, historyIncomplete
      ? { ...next, historyIncomplete: true, status: next.count === undefined ? "unavailable" : "partial" } : next);
  }
  const values = [...sessions.values()];
  const usable = mergedWithoutTime ? [] : values.filter((session) =>
    session.status !== "unavailable" && session.count !== undefined && session.mergedAt === mergedAt);
  const historyTruncated = job.followUps?.historyTruncated || values.length > 100;
  const complete = !historyTruncated && values.length > 0 && usable.length === values.length
    && usable.every((session) => session.status === "complete");
  return {
    ...(usable.length ? { count: Math.max(0, usable.reduce((sum, session) => sum + session.count!, 0) - 1) } : {}),
    status: complete ? "complete" : usable.length ? "partial" : "unavailable",
    observedAt,
    ...(mergedAt ? { mergedAt } : {}),
    sessions: values.slice(-100),
    ...(historyTruncated ? { historyTruncated: true } : {}),
  };
}
