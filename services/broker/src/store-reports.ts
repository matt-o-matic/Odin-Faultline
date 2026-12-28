import { buildReports, reportIncident, REPORT_INCIDENT_LIMIT, REPORT_RUN_LIMIT, type ReportsRequest } from "./reports.js";
import type { StoreContext } from "./store-context.js";

export class ReportsStore {
  constructor(private readonly context: StoreContext) {}

  async reports(input: ReportsRequest) {
    if (this.context.backend.readReports) return buildReports(await this.context.backend.readReports(input));
    // The file backend is a development fixture. Production uses the bounded SQL projection above.
    const data = await this.context.read({ organizationId: input.organizationId,
      collections: ["incidents", "jobs", "agents", "t3SessionRecords"] });
    const candidates = data.incidents.filter((incident) => incident.organizationId === input.organizationId
      && !incident.duplicateOfIncidentId && (!input.from || Date.parse(incident.firstSeenAt) >= Date.parse(input.from))
      && (!input.to || Date.parse(incident.firstSeenAt) <= Date.parse(input.to)))
      .sort((a, b) => Date.parse(b.firstSeenAt) - Date.parse(a.firstSeenAt) || a.id.localeCompare(b.id));
    const incidents = candidates.slice(0, REPORT_INCIDENT_LIMIT).map(reportIncident);
    const ids = new Set(incidents.map((incident) => incident.id));
    const jobs = data.jobs.filter((job) => job.organizationId === input.organizationId
      && [job.incidentId, ...(job.combinedIncidentIds ?? [])].some((id) => ids.has(id)))
      .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt) || a.id.localeCompare(b.id));
    const prOwners = new Map<string, number>();
    for (const job of data.jobs.filter((candidate) => candidate.organizationId === input.organizationId)) {
      for (const key of new Set(job.providerReferences.filter((ref) => ref.kind === "pull-request" || ref.kind === "merge-request")
        .map((ref) => `${ref.adapterId}:${ref.url.replace(/[?#].*$/, "").replace(/\/$/, "")}`))) {
        prOwners.set(key, (prOwners.get(key) ?? 0) + 1);
      }
    }
    return buildReports({ incidents,
      jobs: jobs.slice(0, REPORT_RUN_LIMIT).map((job) => ({ ...job, t3Sessions: [
        ...data.t3SessionRecords.filter((record) => record.organizationId === input.organizationId && record.jobId === job.id)
          .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)).slice(0, 51).map((record) => record.session),
        ...(job.t3Sessions ?? []),
      ] })),
      agents: data.agents.filter((agent) => agent.organizationId === input.organizationId),
      prOwners: [...prOwners].map(([key, count]) => ({ key, count })),
      truncated: candidates.length > REPORT_INCIDENT_LIMIT || jobs.length > REPORT_RUN_LIMIT });
  }
}
