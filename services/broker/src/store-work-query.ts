import { attentionInvestigation, incidentAttention } from "./incident-attention.js";
import { investigationAgentSummary } from "./incident-investigation-agent.js";
import { compareColumn, defaultColumnDirection } from "./list-sort.js";
import { runMode, runControl } from "./store-run-projection.js";
import {
  incidentRepositorySlug,
  summarizePrBabysitting,
  totalRunCostUsd,
  type Incident,
  type IncidentEmailSiblingListResponse,
  type IncidentLinkedDuplicateListResponse,
  type IncidentListResponse,
  type InvestigationJob,
} from "@faultline/contracts";
import type { IncidentListOptions, JobListOptions } from "./store-list-options.js";
import {
  compareIncidentPriority,
  compareJobs,
  normalizeData,
} from "./store-data.js";
import { StoreContext } from "./store-context.js";
import { hasEngineSession, manualStartFor } from "./store-work-helpers.js";
import {
  combinedEligibility,
  investigationsForIncident,
} from "./store-combined-incidents.js";

export class WorkQueryStore {
  constructor(private readonly context: StoreContext) {}

  async listIncidents(
    options: IncidentListOptions,
  ): Promise<IncidentListResponse> {
    if (options.organizationId
      && this.context.backend.listIncidentDocumentPage) {
      const page = await this.context.backend.listIncidentDocumentPage({
        ...options,
        organizationId: options.organizationId,
      });
      const incidents = normalizeData({ incidents: page.items },
        options.organizationId, false).incidents;
      const { agents } = await this.context.read({
        organizationId: options.organizationId,
        collections: ["agents"],
      });
      const attentionJobs = normalizeData({ jobs: page.attentionJobs ?? [] }, options.organizationId, false).jobs;
      const byId = new Map(incidents.map((incident) => [incident.id, incident]));
      const summaries = new Map(page.linkedDuplicateSummaries.map((summary) =>
        [summary.incidentId, summary]));
      const combinedCounts = new Map((page.combinedIncidentSummaries ?? []).map((summary) =>
        [summary.incidentId, summary.count]));
      const costs = new Map((page.incidentCostSummaries ?? []).map((summary) =>
        [summary.incidentId, summary.estimatedUsd]));
      return {
        items: page.items.flatMap((document) => {
          const incident = byId.get(String(document.id));
          if (!incident) return [];
          const { jevAssessments: _jevAssessments, ...summaryIncident } = incident;
          const summary = summaries.get(incident.id);
          const job = attentionJobs.find((job) => job.incidentId === incident.id);
          const prBabysitting = summarizePrBabysitting(job);
          const investigationAgent = investigationAgentSummary(job, agents);
          return [{
            ...summaryIncident,
            ...(combinedCounts.has(incident.id) ? { combinedIncidentCount: combinedCounts.get(incident.id) } : {}),
            attention: incidentAttention(incident, job),
            manualStart: manualStartFor(incident, job),
            ...(prBabysitting?.referenceUrl === incident.pullRequestUrl ? { prBabysitting } : {}),
            ...(investigationAgent ? { investigationAgent } : {}),
            ...(costs.has(incident.id) ? { estimatedCostUsd: costs.get(incident.id) } : {}),
            ...(summary?.count
              ? {
                  linkedDuplicateCount: summary.count,
                  aggregateOccurrences: incident.occurrences + summary.occurrences,
                }
              : {}),
          }];
        }),
        page: options.page,
        pageSize: options.pageSize,
        total: page.total,
      };
    }
    const data = await this.context.read({
      organizationId: options.organizationId,
      collections: ["incidents", "jobs", "agents"],
    });
    const jobsByIncident = new Map<string, InvestigationJob[]>();
    for (const job of data.jobs) {
      const key = `${job.organizationId}:${job.incidentId}`;
      const jobs = jobsByIncident.get(key) ?? [];
      jobs.push(job);
      jobsByIncident.set(key, jobs);
    }
    const attentionById = new Map(data.incidents.map((incident) => [incident.id,
      incidentAttention(incident, attentionInvestigation(jobsByIncident.get(`${incident.organizationId}:${incident.id}`) ?? []))]));
    const query = options.query?.trim().toLowerCase();
    const states = options.states?.length
      ? new Set(options.states)
      : undefined;
    const statuses = options.statuses?.length
      ? new Set(options.statuses)
      : undefined;
    // Linked duplicates never appear as their own rows; a primary whose
    // collapsed duplicate matches the query still surfaces so the
    // operator can find the failure they searched for.
    const duplicatesByPrimary = new Map<string, Incident[]>();
    const combinedByPrimary = new Map<string, Incident[]>();
    for (const incident of data.incidents) {
      if (options.organizationId && incident.organizationId !== options.organizationId) continue;
      if (!incident.duplicateOfIncidentId && incident.combinedInvestigation) {
        const id = incident.combinedInvestigation.primaryIncidentId;
        const members = combinedByPrimary.get(id) ?? [];
        members.push(incident);
        combinedByPrimary.set(id, members);
      }
      if (!incident.duplicateOfIncidentId) continue;
      const members = duplicatesByPrimary.get(incident.duplicateOfIncidentId) ?? [];
      members.push(incident);
      duplicatesByPrimary.set(incident.duplicateOfIncidentId, members);
    }
    const matchesText = (incident: Incident) =>
      !query
      || incident.title.toLowerCase().includes(query)
      || incident.canonicalTitle?.toLowerCase().includes(query)
      || incident.error.service.toLowerCase().includes(query)
      || incidentRepositorySlug(incident)?.toLowerCase().includes(query)
      || incident.email?.sender.toLowerCase().includes(query)
      || incident.email?.subject.toLowerCase().includes(query)
      || incident.email?.category.toLowerCase().includes(query)
      || incident.email?.targetId.toLowerCase().includes(query)
      || incident.fingerprint.includes(query);
    const matchesFilters = (incident: Incident) => {
      const attention = attentionById.get(incident.id) ?? [];
      if (options.attention && !attention.length) return false;
      if (options.attentionReason && !attention.some((item) => item.reason === options.attentionReason)) return false;
      if (options.operatorHoldOnly && !attention.some((item) => item.reason === "operator-hold")) return false;
      if (options.sourceId && incident.error.attributes.sourceId !== options.sourceId) return false;
      if (options.repositoryId && incidentRepositorySlug(incident) !== options.repositoryId) return false;
      const matchesState = states
        ? states.has(incident.state)
        : incident.state !== "closed";
      const matchesStatus = !statuses || statuses.has(incident.status);
      const matchesDate = (!options.from || incident.lastSeenAt >= options.from) && (!options.to || incident.lastSeenAt <= options.to);
      const matchesQuery = matchesText(incident)
        || (duplicatesByPrimary.get(incident.id) ?? []).some(matchesText);
      return matchesState && matchesStatus && matchesDate && Boolean(matchesQuery);
    };
    const filtered = data.incidents.filter((incident) => {
      if (options.organizationId && incident.organizationId !== options.organizationId) return false;
      if (incident.duplicateOfIncidentId || incident.combinedInvestigation) return false;
      return matchesFilters(incident) || (combinedByPrimary.get(incident.id) ?? []).some(matchesFilters);
    });

    // Cluster summaries are computed before sorting so a primary ranks
    // by everything it represents, not just its own row.
    const aggregateFor = (incident: Incident) =>
      incident.occurrences
      + (duplicatesByPrimary.get(incident.id) ?? [])
        .reduce((sum, member) => sum + member.occurrences, 0);
    const agentLabel = (incident: Incident) => investigationAgentSummary(attentionInvestigation(
      jobsByIncident.get(`${incident.organizationId}:${incident.id}`) ?? []), data.agents)?.label;
    const costFor = (incident: Incident) =>
      totalRunCostUsd(jobsByIncident.get(`${incident.organizationId}:${incident.id}`) ?? []);
    const incidentColumn = ({
      title: (incident: Incident) => incident.canonicalTitle ?? incident.title,
      service: (incident: Incident) => incident.error.service,
      agent: agentLabel,
      status: (incident: Incident) => incident.status,
      state: (incident: Incident) => incident.state,
      lastSeen: (incident: Incident) => incident.lastSeenAt,
      cost: costFor,
    } as Partial<Record<string, (incident: Incident) => string | number | undefined>>)[options.sort];
    filtered.sort((left, right) => {
      if (incidentColumn) {
        return compareColumn(incidentColumn(left), incidentColumn(right),
          options.direction ?? defaultColumnDirection(options.sort))
          || left.id.localeCompare(right.id);
      }
      if (options.sort === "attention") {
        return (attentionById.get(left.id)?.[0]?.priority ?? 99) - (attentionById.get(right.id)?.[0]?.priority ?? 99)
          || right.lastSeenAt.localeCompare(left.lastSeenAt) || left.id.localeCompare(right.id);
      }
      if (options.sort === "priority") {
        return compareIncidentPriority(left, right);
      }
      if (options.sort === "occurrences") {
        return aggregateFor(right) - aggregateFor(left);
      }
      const direction = options.sort === "oldest" ? 1 : -1;
      return direction * left.lastSeenAt.localeCompare(right.lastSeenAt);
    });

    const start = (options.page - 1) * options.pageSize;
    return {
      items: filtered.slice(start, start + options.pageSize).map((incident) => {
        const linked = duplicatesByPrimary.get(incident.id);
        const investigation = attentionInvestigation(
          jobsByIncident.get(`${incident.organizationId}:${incident.id}`) ?? []);
        const prBabysitting = summarizePrBabysitting(investigation);
        const investigationAgent = investigationAgentSummary(investigation, data.agents);
        const estimatedCostUsd = costFor(incident);
        const { jevAssessments: _jevAssessments, ...summaryIncident } = incident;
        return {
          ...summaryIncident,
          ...(combinedByPrimary.has(incident.id) ? { combinedIncidentCount: combinedByPrimary.get(incident.id)!.length } : {}),
          attention: attentionById.get(incident.id) ?? [],
          manualStart: manualStartFor(incident, investigation),
          ...(prBabysitting?.referenceUrl === incident.pullRequestUrl ? { prBabysitting } : {}),
          ...(investigationAgent ? { investigationAgent } : {}),
          ...(estimatedCostUsd !== undefined ? { estimatedCostUsd } : {}),
          ...(linked?.length
            ? {
                linkedDuplicateCount: linked.length,
                aggregateOccurrences: aggregateFor(incident),
              }
            : {}),
        };
      }),
      page: options.page,
      pageSize: options.pageSize,
      total: filtered.length,
    };
  }

  async listIncidentLinkedDuplicates(
    organizationId: string,
    incidentId: string,
    page: number,
    pageSize: number,
    relation: "duplicate" | "combined" = "duplicate",
  ): Promise<IncidentLinkedDuplicateListResponse | undefined> {
    if (this.context.backend.listIncidentLinkedDuplicateDocumentPage) {
      const result = await this.context.backend
        .listIncidentLinkedDuplicateDocumentPage({
          organizationId,
          incidentId,
          page,
          pageSize,
          relation,
        });
      if (!result) return undefined;
      return {
        items: normalizeData(
          { incidents: result.items },
          organizationId,
          false,
        ).incidents,
        page,
        pageSize,
        total: result.total,
      };
    }
    const data = await this.context.read({
      organizationId,
      collections: ["incidents"],
    });
    const primary = data.incidents.find((incident) =>
      incident.organizationId === organizationId
      && incident.id === incidentId
      && !incident.duplicateOfIncidentId);
    if (!primary) return undefined;
    const duplicates = data.incidents
      .filter((incident) =>
        incident.organizationId === organizationId
        && (relation === "combined"
          ? !incident.duplicateOfIncidentId && incident.combinedInvestigation?.primaryIncidentId === incidentId
          : incident.duplicateOfIncidentId === incidentId))
      .sort((left, right) => left.id.localeCompare(right.id));
    const start = (page - 1) * pageSize;
    return {
      items: duplicates.slice(start, start + pageSize),
      page,
      pageSize,
      total: duplicates.length,
    };
  }

  /**
   * Every other incident split from the same source email as `incidentId`,
   * with the server's verdict on whether it can be folded into a run
   * started from that incident. Returns undefined when the incident is
   * missing; an incident without an email intake gets an empty list.
   */
  async listIncidentEmailSiblings(
    organizationId: string,
    incidentId: string,
  ): Promise<IncidentEmailSiblingListResponse | undefined> {
    const data = await this.context.read({
      organizationId,
      collections: ["incidents", "jobs"],
    });
    const incident = data.incidents.find((candidate) =>
      candidate.organizationId === organizationId
      && candidate.id === incidentId);
    if (!incident) return undefined;
    const intakeId = incident.email?.intakeId;
    if (!intakeId) return { items: [] };
    const items = data.incidents
      .filter((candidate) =>
        candidate.organizationId === organizationId
        && candidate.id !== incident.id
        && candidate.email?.intakeId === intakeId)
      .sort((left, right) =>
        left.firstSeenAt.localeCompare(right.firstSeenAt)
        || left.id.localeCompare(right.id))
      .map((candidate) => {
        const investigation = investigationsForIncident(
          data.jobs,
          candidate.id,
          organizationId,
        )[0];
        const eligibility = combinedEligibility(candidate, incident, data.jobs);
        return {
          ...candidate,
          ...(investigation
            ? {
                investigationId: investigation.id,
                investigationState: investigation.state,
              }
            : {}),
          combinable: eligibility.allowed,
          combinableReason: eligibility.reason,
          manualStart: manualStartFor(candidate, investigation),
        };
      });
    return {
      intakeId,
      subject: incident.email?.subject,
      items,
    };
  }

  async listJobs(options: JobListOptions) {
    const inventory = await this.context.read({ organizationId: options.organizationId, collections: ["agents", "devices"] });
    const owner = (job: import("@faultline/contracts").InvestigationJob) => {
      const stationId = job.engineWorkspace?.stationId ?? job.claimedBy;
      if (!stationId) return undefined;
      const station = inventory.agents.find((agent) => agent.id === stationId && agent.organizationId === job.organizationId);
      const device = inventory.devices.find((item) => item.deviceId === station?.deviceId && item.organizationId === job.organizationId);
      return { stationId, label: station?.displayName ?? stationId, deviceId: station?.deviceId,
        machine: device?.friendlyName ?? device?.hostname, healthState: station?.healthState };
    };
    if (options.organizationId && this.context.backend.listJobDocumentPage) {
      const page = await this.context.backend.listJobDocumentPage({
        ...options,
        organizationId: options.organizationId,
      });
      return {
        items: page.items.flatMap((row) => {
          const normalized = normalizeData({
            jobs: [row.job],
            incidents: [row.incident],
          }, options.organizationId, false);
          const job = normalized.jobs[0];
          const incident = normalized.incidents[0];
          return job && incident ? [{
            ...job,
            mode: runMode(job),
            control: runControl(job),
            attention: incidentAttention(incident, job),
            workspaceOwner: owner(job),
            incident: {
              id: incident.id,
              title: incident.title,
              service: incident.error.service,
              repository: job.repositorySlug
                ?? incidentRepositorySlug(incident),
              severity: incident.severity,
            },
          }] : [];
        }),
        page: options.page,
        pageSize: options.pageSize,
        total: page.total,
      };
    }
    const data = await this.context.read({
      organizationId: options.organizationId,
      collections: ["jobs", "incidents"],
    });
    const query = options.query?.trim().toLowerCase();
    const states = options.states?.length ? new Set(options.states) : undefined;
    const filtered = data.jobs.flatMap((job) => {
      if (options.organizationId
        && job.organizationId !== options.organizationId) return [];
      // Investigation jobs are durable incident orchestration. They become
      // user-visible Runs only after an engine has created a real session.
      if (!options.includeUnstarted && !hasEngineSession(job)) return [];
      if (options.modes?.length && !options.modes.includes(runMode(job))) return [];
      if (options.incidentId && job.incidentId !== options.incidentId) return [];
      if (options.developerId && (job.engineWorkspace?.stationId ?? job.claimedBy) !== options.developerId) return [];
      if (options.ids && !options.ids.includes(job.id)) return [];
      if (options.workspace && (job.engineWorkspace?.status ?? "unknown") !== options.workspace) return [];
      if (options.archived === "only" ? !job.archivedAt
        : options.archived !== "include" && job.archivedAt) return [];
      const incident = data.incidents.find(
        (item) => item.id === job.incidentId && item.organizationId === job.organizationId,
      );
      if (!incident || (states && !states.has(job.state))) {
        return [];
      }
      if (options.repositoryId && (job.repositorySlug ?? incidentRepositorySlug(incident)) !== options.repositoryId) return [];
      if (query && ![
        incident.title,
        incident.error.service,
        job.repositorySlug ?? incidentRepositorySlug(incident),
        job.id,
      ].filter(Boolean).some((value) =>
        value!.toLowerCase().includes(query))) return [];
      return [{
        ...job,
        mode: runMode(job),
        control: runControl(job),
        attention: incidentAttention(incident, job),
        workspaceOwner: owner(job),
        incident: {
          id: incident.id,
          title: incident.title,
          service: incident.error.service,
          repository: job.repositorySlug ?? incidentRepositorySlug(incident),
          severity: incident.severity,
        },
      }];
    });
    const runColumn = ({
      investigation: (run: (typeof filtered)[number]) => run.incident.title,
      repository: (run: (typeof filtered)[number]) => run.incident.repository,
      state: (run: (typeof filtered)[number]) => run.state,
      station: (run: (typeof filtered)[number]) => run.workspaceOwner?.label,
      activity: (run: (typeof filtered)[number]) => run.lastActivityAt ?? run.updatedAt,
      cost: (run: (typeof filtered)[number]) => run.cost?.estimatedUsd,
    } as Partial<Record<string, (run: (typeof filtered)[number]) => string | number | undefined>>)[options.sort];
    filtered.sort((left, right) => runColumn
      ? compareColumn(runColumn(left), runColumn(right),
        options.direction ?? defaultColumnDirection(options.sort))
        || left.id.localeCompare(right.id)
      : options.sort === "priority"
      ? compareJobs(left, right)
      : (options.sort === "oldest" ? 1 : -1)
        * ((left.lastActivityAt ?? left.updatedAt).localeCompare(right.lastActivityAt ?? right.updatedAt)
          || left.id.localeCompare(right.id)));
    const start = (options.page - 1) * options.pageSize;
    return {
      items: filtered.slice(start, start + options.pageSize),
      page: options.page,
      pageSize: options.pageSize,
      total: filtered.length,
    };
  }
}
