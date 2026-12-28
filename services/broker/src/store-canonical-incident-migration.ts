import {
  fingerprintError,
  type Incident,
  type InvestigationJob,
  type ObservedError,
} from "@faultline/contracts";
import { computePriority, strongerSeverity } from "./store-data.js";
import { hasOdinReportIdentity } from "./odin-report-identity.js";

export function convergeCanonicalIncidentClusters(
  incidents: Incident[],
  jobs: InvestigationJob[],
): void {
  const groups = new Map<string, Incident[]>();
  for (const incident of incidents) {
    if (hasOdinReportIdentity(incident)) continue;
    if (incident.corrections?.[0]?.kind === "separate") continue;
    const fingerprint = fingerprintError({
      ...incident.error,
      organizationId: incident.organizationId,
    });
    const key = `${incident.organizationId}\u0000${fingerprint}`;
    const group = groups.get(key) ?? [];
    group.push(incident);
    groups.set(key, group);
  }

  const incidentById = new Map(incidents.map((incident) =>
    [incident.id, incident] as const));
  const rootByIncident = new Map<string, Incident>();
  for (const incident of incidents) {
    const root = resolveIncidentRoot(incidentById, incident);
    if (root) rootByIncident.set(incident.id, root);
  }

  for (const group of groups.values()) {
    const roots = [...new Map(
      group.flatMap((incident) => {
        const root = rootByIncident.get(incident.id);
        return root ? [[root.id, root] as const] : [];
      }),
    ).values()];
    if (roots.length < 2 || roots.some(hasOdinReportIdentity)) continue;

    const canonicalFingerprint = fingerprintError({
      ...group[0]!.error,
      organizationId: group[0]!.organizationId,
    });
    const exactIncidentIds = new Set(group.map((incident) => incident.id));
    const rootIds = new Set(roots.map((root) => root.id));
    const members = incidents.filter((incident) => {
      const root = rootByIncident.get(incident.id);
      return root ? rootIds.has(root.id) : false;
    });
    const membersByRoot = new Map<string, Incident[]>();
    for (const member of members) {
      const rootId = rootByIncident.get(member.id)?.id;
      if (!rootId) continue;
      const rootMembers = membersByRoot.get(rootId) ?? [];
      rootMembers.push(member);
      membersByRoot.set(rootId, rootMembers);
    }
    const target = [...roots].sort((left, right) => {
      const leftMembers = membersByRoot.get(left.id) ?? [];
      const rightMembers = membersByRoot.get(right.id) ?? [];
      const leftIds = new Set(leftMembers.map((member) => member.id));
      const rightIds = new Set(rightMembers.map((member) => member.id));
      const leftHasSession = jobs.some((job) =>
        leftIds.has(job.incidentId) && hasPersistedEngineSession(job));
      const rightHasSession = jobs.some((job) =>
        rightIds.has(job.incidentId) && hasPersistedEngineSession(job));
      return Number(rightHasSession) - Number(leftHasSession)
        || rightMembers.length - leftMembers.length
        || sumOccurrences(rightMembers) - sumOccurrences(leftMembers)
        || left.firstSeenAt.localeCompare(right.firstSeenAt)
        || left.id.localeCompare(right.id);
    })[0]!;
    const memberIds = new Set(members.map((member) => member.id));
    const migrationAt = [
      ...members.flatMap((incident) => [
        incident.lastSeenAt,
        ...(incident.clusterAssessment?.classifiedAt
          ? [incident.clusterAssessment.classifiedAt]
          : []),
      ]),
      ...jobs.flatMap((job) =>
        memberIds.has(job.incidentId) ? [job.updatedAt] : []),
    ].reduce((latest, candidate) =>
      candidate > latest ? candidate : latest, target.lastSeenAt);
    const aliases = new Set(target.fingerprintAliases ?? []);
    const variants = [...(target.variants ?? [])];
    for (const root of roots) {
      for (const alias of root.fingerprintAliases ?? []) aliases.add(alias);
      for (const variant of root.variants ?? []) {
        addCanonicalVariant(
          variants,
          variant.fingerprint,
          variant.occurrences,
          variant.firstSeenAt,
          variant.lastSeenAt,
          variant.error,
        );
      }
    }

    for (const incident of members) {
      if (incident.id === target.id) continue;
      aliases.add(incident.fingerprint);
      addCanonicalVariant(
        variants,
        incident.fingerprint,
        incident.occurrences,
        incident.firstSeenAt,
        incident.lastSeenAt,
        incident.error,
      );
      incident.duplicateOfIncidentId = target.id;
      incident.duplicateSuggestion = undefined;
      if (exactIncidentIds.has(incident.id)) {
        incident.clusterAssessment = {
          verdict: "likely-duplicate",
          candidateIncidentId: target.id,
          causalEvidence:
            "Repository, service, environment, message, exception chain, and stack frames have the same canonical fingerprint after removing telemetry correlation metadata.",
          rationale:
            "Exact deterministic fingerprint match; this is another occurrence of the same failure.",
          failOpen: false,
          classifiedAt: migrationAt,
        };
      }
      for (const job of jobs.filter((candidate) =>
        candidate.incidentId === incident.id
        && !hasPersistedEngineSession(candidate))) {
        job.state = "duplicate";
        job.updatedAt = migrationAt;
        job.message = `Exact duplicate of incident ${target.id}; no developer session was started.`;
        job.claimedBy = undefined;
        job.leasedAt = undefined;
        job.leaseExpiresAt = undefined;
      }
    }

    target.fingerprint = canonicalFingerprint;
    aliases.delete(canonicalFingerprint);
    target.fingerprintAliases = [...aliases].slice(0, 200);
    target.variants = variants.slice(-50);
    target.firstSeenAt = members.reduce(
      (earliest, incident) => incident.firstSeenAt < earliest
        ? incident.firstSeenAt
        : earliest,
      target.firstSeenAt,
    );
    target.lastSeenAt = migrationAt;
    target.severity = members.reduce(
      (severity, incident) => strongerSeverity(severity, incident.severity),
      target.severity,
    );
    target.recurrence = mergeClusterRecurrence(members, target.recurrence);
    target.priority = computePriority(target);
    if (exactIncidentIds.has(target.id)) {
      target.clusterAssessment = {
        verdict: "unique",
        rationale:
          "Grouped by an exact deterministic fingerprint match after removing only telemetry correlation and embedded severity metadata.",
        failOpen: false,
        classifiedAt: migrationAt,
      };
    }
    for (const member of members) rootByIncident.set(member.id, target);
  }
}

function resolveIncidentRoot(
  incidents: Map<string, Incident>,
  start: Incident,
): Incident | undefined {
  const seen = new Set<string>();
  let current = start;
  for (let hop = 0; hop < 16; hop += 1) {
    if (seen.has(current.id)) return undefined;
    seen.add(current.id);
    if (!current.duplicateOfIncidentId) return current;
    const next = incidents.get(current.duplicateOfIncidentId);
    if (!next || next.organizationId !== start.organizationId) return undefined;
    current = next;
  }
  return undefined;
}

function sumOccurrences(incidents: Incident[]): number {
  return incidents.reduce((sum, incident) => sum + incident.occurrences, 0);
}

function addCanonicalVariant(
  variants: NonNullable<Incident["variants"]>,
  fingerprint: string,
  occurrences: number,
  firstSeenAt: string,
  lastSeenAt: string,
  error?: ObservedError,
): void {
  const existing = variants.find((variant) =>
    variant.fingerprint === fingerprint);
  if (existing) {
    existing.occurrences = Math.max(existing.occurrences, occurrences);
    if (firstSeenAt < existing.firstSeenAt) existing.firstSeenAt = firstSeenAt;
    if (lastSeenAt > existing.lastSeenAt) existing.lastSeenAt = lastSeenAt;
    return;
  }
  variants.push({
    fingerprint,
    occurrences,
    firstSeenAt,
    lastSeenAt,
    ...(error ? { error } : {}),
  });
}

function hasPersistedEngineSession(job: InvestigationJob): boolean {
  return Boolean(
    job.engineSessionId
    || job.codexThreadId
    || job.t3ThreadId
    || job.t3Sessions?.length,
  );
}

function mergeClusterRecurrence(
  incidents: Incident[],
  fallback: Incident["recurrence"],
): Incident["recurrence"] {
  const durationMinutes = fallback?.durationMinutes
    ?? incidents.find((incident) => incident.recurrence)?.recurrence?.durationMinutes
    ?? 24 * 60;
  const occurrences = [...new Set(incidents.flatMap((incident) =>
    incident.recurrence?.recentOccurrences?.length
      ? incident.recurrence.recentOccurrences
      : incident.occurrences > 1
        ? [incident.firstSeenAt, incident.lastSeenAt]
        : [incident.lastSeenAt]))]
    .map((value) => ({ value, time: Date.parse(value) }))
    .filter((value) => Number.isFinite(value.time))
    .sort((left, right) => left.time - right.time);
  if (!occurrences.length) return fallback;
  const anchor = occurrences.at(-1)!.time;
  const cutoff = anchor - durationMinutes * 60_000;
  const recent = occurrences
    .filter((occurrence) => occurrence.time >= cutoff)
    .slice(-32)
    .map((occurrence) => occurrence.value);
  return {
    durationMinutes,
    startedAt: recent[0]!,
    lastOccurrenceAt: recent.at(-1)!,
    occurrences: recent.length,
    qualifiedAt: fallback?.qualifiedAt
      ?? (recent.length >= 2 ? recent[1] : undefined),
    recentOccurrences: recent,
  };
}
