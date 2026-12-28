import { incidentRepositorySlug, type Incident, type InvestigationJob, type WorktreeManifest } from "@faultline/contracts";

export const REPORT_INCIDENT_LIMIT = 2_000;
export const REPORT_RUN_LIMIT = 5_000;
export interface ReportsRequest { organizationId: string; from?: string; to?: string }
export interface ReportIncident {
  id: string; title: string; firstSeenAt: string; sourceId: string; sourceLabel: string; repository: string;
}
export type ReportJob = Pick<InvestigationJob, "id" | "incidentId" | "combinedIncidentIds" | "createdAt" | "repositorySlug" | "claimedBy" | "cost" | "followUps" | "manifest" | "providerReferences" | "patchDigest"> & {
  engineWorkspace?: Pick<NonNullable<InvestigationJob["engineWorkspace"]>, "stationId">;
  t3Sessions?: Array<Pick<NonNullable<InvestigationJob["t3Sessions"]>[number], "sessionId" | "modelId" | "reasoningEffort" | "routeSelectionId">>;
  engineRoutes?: Array<{ engineSessionId?: string; selection: Pick<NonNullable<InvestigationJob["engineRoutes"]>[number]["selection"], "modelId" | "reasoningEffort" | "selectionId"> }>;
  changeEvidence?: ChangeEvidence;
};
export interface ReportsDocument {
  incidents: ReportIncident[];
  jobs: ReportJob[];
  agents: Array<{ id: string; deviceId?: string; displayName: string }>;
  truncated: boolean;
  prOwners?: Array<{ key: string; count: number }>;
}

export interface ChangeEvidence {
  capturedAt: string; summary: string; files: number; uniqueFiles: number; untrackedFiles: number;
  preexistingFiles: number; binary: boolean; addedFiles: number; deletedFiles: number; modifiedFiles: number;
}

export function reportIncident(incident: Incident): ReportIncident {
  return { id: incident.id, title: incident.canonicalTitle ?? incident.title, firstSeenAt: incident.firstSeenAt,
    sourceId: typeof incident.error.attributes.sourceId === "string" ? incident.error.attributes.sourceId : incident.error.source,
    sourceLabel: incident.error.source, repository: incidentRepositorySlug(incident) ?? "unknown" };
}

/** git --stat already counts replacements as additions and removals. Missing totals are not zero. */
export function manifestComplexity(manifest: WorktreeManifest | undefined) {
  return evidenceComplexity(manifest ? summarizeManifest(manifest) : undefined);
}

export function summarizeManifest(manifest: WorktreeManifest): ChangeEvidence {
  return { capturedAt: manifest.capturedAt, summary: manifest.diffSummary.trim().split("\n").at(-1) ?? "",
    files: manifest.files.length, uniqueFiles: new Set(manifest.files.map((file) => file.path)).size,
    untrackedFiles: manifest.files.filter((file) => file.state === "untracked").length,
    preexistingFiles: manifest.preexistingFiles.length,
    binary: /\|\s+Bin\s+\d+\s+->/.test(manifest.diffSummary),
    addedFiles: manifest.files.filter((file) => file.state === "added").length,
    deletedFiles: manifest.files.filter((file) => file.state === "deleted").length,
    modifiedFiles: manifest.files.filter((file) => file.state === "modified" || file.state === "renamed").length };
}

function evidenceComplexity(evidence: ChangeEvidence | undefined) {
  // Follow-up manifests retain the preceding turn's files as preexistingFiles;
  // their diff still covers the same task baseline, including those earlier turns.
  if (!evidence || evidence.untrackedFiles || evidence.binary || evidence.files !== evidence.uniqueFiles) return null;
  const summary = evidence.summary.match(/^\s*(\d+) files? changed(?:, (\d+) insertions?\(\+\))?(?:, (\d+) deletions?\(-\))?\s*$/);
  if (!summary) return null;
  if (Number(summary[1]) !== evidence.files || evidence.files === 0) return null;
  const additions = Number(summary[2] ?? 0);
  const deletions = Number(summary[3] ?? 0);
  const score = additions + deletions + 25 * evidence.files;
  if (!Number.isSafeInteger(score)) return null;
  return { score, band: score < 150 ? "low" : score < 600 ? "medium" : score < 2_000 ? "high" : "xhigh",
    additions, deletions, files: evidence.files,
    addedFiles: evidence.addedFiles, deletedFiles: evidence.deletedFiles, modifiedFiles: evidence.modifiedFiles,
    capturedAt: evidence.capturedAt, basis: "retained-manifest" as const };
}

export function buildReports(document: ReportsDocument, generatedAt = new Date().toISOString()) {
  const incidentsById = new Map(document.incidents.map((incident) => [incident.id, incident]));
  const agentsById = new Map(document.agents.map((agent) => [agent.id, agent]));
  const runs = document.jobs.map((job) => {
    const incident = incidentsById.get(job.incidentId);
    const stationId = job.engineWorkspace?.stationId ?? job.claimedBy;
    const agent = stationId ? agentsById.get(stationId) : undefined;
    const actualSessions = new Map((job.t3Sessions ?? []).map((session) => [session.sessionId, session]));
    const costSessions = new Map((job.cost?.sessions ?? []).map((session) => [session.sessionId, session]));
    const sessions = [...new Set([...actualSessions.keys(), ...costSessions.keys()])].map((sessionId) => {
      const actual = actualSessions.get(sessionId);
      const cost = costSessions.get(sessionId);
      const changed = !!actual && (job.engineRoutes ?? []).some((route) => route.engineSessionId === sessionId
        && (route.selection.modelId !== actual.modelId || route.selection.reasoningEffort !== actual.reasoningEffort
          || route.selection.selectionId !== actual.routeSelectionId));
      return { sessionId, modelId: changed ? "Unknown (model changed within session)" : cost?.modelId ?? actual!.modelId,
        effort: !changed && actual && (!cost || cost.modelId === actual.modelId) ? actual.reasoningEffort ?? null : null,
        estimatedUsd: cost?.estimatedUsd ?? null };
    });
    const costComplete = sessions.length > 0 && sessions.length < 50 && sessions.every((session) => session.estimatedUsd !== null)
      && (job.engineRoutes ?? []).every((route) => !route.engineSessionId || costSessions.get(route.engineSessionId)?.estimatedUsd !== undefined)
      && !job.cost?.unpricedModels?.length;
    const costUsd = sessions.some((session) => session.estimatedUsd !== null)
      ? sessions.reduce((sum, session) => sum + (session.estimatedUsd ?? 0), 0) : null;
    const repository = job.repositorySlug ?? incident?.repository ?? "unknown";
    const pullRequests = [...new Map(job.providerReferences.filter((ref) => ref.kind === "pull-request" || ref.kind === "merge-request")
      .map((ref) => {
        // URL includes provider host and repository, unlike a bare PR number.
        const key = `${ref.adapterId}:${ref.url.replace(/[?#].*$/, "").replace(/\/$/, "")}`;
        return [key, { key, url: ref.url, status: ref.status, mergedAt: ref.mergedAt ?? null }];
      })).values()];
    const merged = pullRequests.length > 0 && pullRequests.every((ref) => ref.status.toUpperCase() === "MERGED");
    const mergedAt = merged && pullRequests.every((ref) => ref.mergedAt)
      ? pullRequests.map((ref) => ref.mergedAt!).sort((a, b) => Date.parse(a) - Date.parse(b)).at(-1) : undefined;
    const followUpsComplete = job.followUps?.status === "complete" && job.followUps.count !== undefined
      && (!merged || !!mergedAt && job.followUps.mergedAt === mergedAt);
    const complexity = job.changeEvidence ? evidenceComplexity(job.changeEvidence) : manifestComplexity(job.manifest);
    const actualRoutes = (job.engineRoutes ?? []).filter((route) => route.engineSessionId);
    const combinations = new Set([
      ...sessions.map((session) => `${session.modelId}:${session.effort}`),
      ...actualRoutes.map((route) => `${route.selection.modelId}:${route.selection.reasoningEffort ?? null}`),
    ]);
    const landscapeExclusion = !pullRequests.length ? "No linked PR"
      : !merged ? pullRequests.some((ref) => ref.status.toUpperCase() === "CLOSED") ? "PR closed without merge" : "PR not merged"
      : pullRequests.length !== 1 ? "Multiple PRs in one investigation"
      : !mergedAt ? "Merged; merge timestamp unavailable"
      : !sessions.length || sessions.some((session) => session.effort === null) ? "Actual model or effort unavailable"
      : combinations.size !== 1 ? "Mixed model or thinking effort"
      : !costComplete ? "Incomplete investigation cost"
      : !followUpsComplete ? "Incomplete follow-ups before merge"
      : !complexity ? "Incomplete change-size evidence" : null;
    return { id: job.id, incidentId: job.incidentId,
      incidentIds: [job.incidentId, ...(job.combinedIncidentIds ?? [])].filter((id) => incidentsById.has(id)),
      createdAt: job.createdAt, repository, deviceId: agent?.deviceId ?? stationId ?? "unknown",
      deviceLabel: agent?.displayName ?? stationId ?? "Unknown device", sessions, costUsd, costComplete,
      followUps: job.followUps?.count ?? null, followUpsComplete, pullRequests, complexity, landscapeExclusion };
  });
  const prRuns = new Map<string, number>(document.prOwners?.map((owner) => [owner.key, owner.count]));
  if (!document.prOwners) for (const run of runs) for (const pr of run.pullRequests) prRuns.set(pr.key, (prRuns.get(pr.key) ?? 0) + 1);
  for (const run of runs) if (!run.landscapeExclusion && run.pullRequests.some((pr) => prRuns.get(pr.key)! > 1)) {
    run.landscapeExclusion = "PR shared by multiple investigations";
  }
  return { generatedAt, dateBasis: "incident-first-seen" as const,
    coverage: { incidentLimit: REPORT_INCIDENT_LIMIT, runLimit: REPORT_RUN_LIMIT, truncated: document.truncated,
      notes: ["Incident-first-seen cohorts with lifetime investigation outcomes; this is not a daily spend ledger.",
        "Investigation spend is estimated API list-price cost from actual retained sessions; recommendation cost is excluded.",
        "Known within-session model changes have unknown model attribution; retained legacy usage cannot reliably split those tokens between models.",
        "Complexity uses the latest retained change evidence, not a verified final GitHub merge diff. All reported files are included; binary, untracked or incomplete manifests are unavailable.",
        "Model comparison requires one merged PR, one actual model/effort, priced usage, and complete follow-ups. Shared PR ownership is excluded.",
        "Duration is investigation creation to merge; PR creation timestamps are not retained."] },
    incidents: document.incidents, runs };
}
