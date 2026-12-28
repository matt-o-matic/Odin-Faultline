import { randomUUID } from "node:crypto";
import {
  incidentRepositorySlug,
  configuredEngineAttention,
  type AgentObservedState,
  type Incident,
  type InvestigationJob,
  type InvestigationLaunchOptions,
  type StationPolicy,
} from "@faultline/contracts";
import {
  appendAudit,
  desiredStateFor,
  type BrokerData,
} from "./store-data.js";
import { jevMode } from "./jev-mode.js";

export type InvestigationEngineRouteOverride = NonNullable<
  InvestigationJob["engineRouteOverride"]
>;

export interface InvestigationLaunchSelection {
  combinedIncidentIds?: string[];
  autoBabysitPr?: boolean;
  repositorySlug?: string;
  engineRouteOverride?: InvestigationEngineRouteOverride | null;
  engineRouteOverrideSpecified?: boolean;
  actor: string;
}

export function projectInvestigationLaunchOptions(
  data: BrokerData,
  organizationId: string,
  incident: Incident,
  investigation?: InvestigationJob,
): InvestigationLaunchOptions {
  const desiredState = desiredStateFor(data, organizationId);
  const models = new Map<string, InvestigationLaunchOptions["models"][number]>();
  const unavailableStations: NonNullable<InvestigationLaunchOptions["unavailableStations"]> = [];
  for (const agent of data.agents) {
    if (
      agent.organizationId !== organizationId
      || agent.type !== "developer"
      || agent.status !== "active"
    ) continue;
    const station = desiredState.configuration.stations.find(
      (candidate) => candidate.stationId === agent.id,
    );
    const observed = data.observedStates.find(
      (candidate) => candidate.agentId === agent.id
        && candidate.organizationId === organizationId,
    );
    if (!station || !observed) continue;
    const repositories = new Set((observed.checkouts ?? [])
      .filter((checkout) =>
        checkout.status === "available"
        && Boolean(checkout.path)
        && desiredState.configuration.repositories.some((repository) =>
          repository.slug === checkout.repositorySlug))
      .map((checkout) => checkout.repositorySlug));
    if (!repositories.size) continue;
    const attention = configuredEngineAttention(station.engineSettings, observed);
    if (attention) unavailableStations.push({
      ...attention,
      agentId: agent.id,
      displayName: agent.displayName,
      repositories: [...repositories].sort(),
    });
    for (const model of eligibleInvestigationModels(station, observed)) {
      const route = { adapterId: model.adapterId, modelId: model.modelId };
      const key = `${route.adapterId}\0${route.modelId}`;
      const existing = models.get(key);
      const supportedRepositories = new Set([
        ...(existing?.repositories ?? []),
        ...repositories,
      ]);
      models.set(key, {
        ...route,
        ...(existing?.displayName || model.displayName
          ? { displayName: existing?.displayName ?? model.displayName }
          : {}),
        reasoningEfforts: existing?.reasoningEfforts.length
          ? existing.reasoningEfforts
          : [...model.reasoningEfforts],
        ...(existing?.defaultReasoningEffort || model.defaultReasoningEffort
          ? {
              defaultReasoningEffort: existing?.defaultReasoningEffort
                ?? model.defaultReasoningEffort,
            }
          : {}),
        repositories: [...supportedRepositories].sort(),
      });
    }
  }
  const jevAssessment = jevMode() === "on" && !investigation?.engineRouteOverride
    ? incident.jevAssessments?.[0]
    : undefined;
  return {
    autoBabysitPr: investigation?.autoBabysitPr ?? true,
    unavailableStations,
    ...(jevAssessment?.status === "complete" && jevAssessment.result?.route
      ? { jevRecommendation: {
          assessmentId: jevAssessment.id,
          route: {
            adapterId: jevAssessment.result.route.adapterId,
            modelId: jevAssessment.result.route.modelId,
          },
        } }
      : {}),
    ...(jevAssessment && jevAssessment.status !== "complete"
      ? { jevUnavailableReason: jevAssessment.failure
          ?? "Jev's latest assessment is still in progress." }
      : {}),
    ...(incidentRepositorySlug(incident)
      ? { repositorySlug: incidentRepositorySlug(incident) }
      : {}),
    repositories: desiredState.configuration.repositories
      .map((repository) => repository.slug)
      .sort(),
    ...(investigation?.engineRouteOverride
      ? { engineRouteOverride: investigation.engineRouteOverride }
      : {}),
    models: [...models.values()].sort((left, right) =>
      (left.displayName ?? left.modelId).localeCompare(
        right.displayName ?? right.modelId,
      ) || left.adapterId.localeCompare(right.adapterId)),
  };
}

export function developerSupportsEngineOverride(
  station: StationPolicy,
  observed: AgentObservedState | undefined,
  route: InvestigationEngineRouteOverride | undefined,
): boolean {
  if (!route) return true;
  if (!observed || station.engineSettings.adapterId !== route.adapterId) return false;
  return eligibleInvestigationModels(station, observed).some((model) =>
    model.adapterId === route.adapterId
    && model.modelId === route.modelId
    && supportsReasoningEffort(model, route.reasoningEffort));
}

function supportsReasoningEffort(
  model: { reasoningEfforts: string[] },
  reasoningEffort: string | undefined,
): boolean {
  return !reasoningEffort
    || model.reasoningEfforts.length === 0
    || model.reasoningEfforts.includes(reasoningEffort);
}

function eligibleInvestigationModels(
  station: StationPolicy,
  observed: AgentObservedState,
) {
  const adapterId = station.engineSettings.adapterId;
  const accountReports = observed.engineAccountReports
    ?? (observed.engineAccounts ? [observed.engineAccounts] : []);
  const authenticatedAccounts = new Set(accountReports
    .filter((report) => report.adapterId === adapterId)
    .flatMap((report) => report.accounts)
    .filter((account) =>
      account.active
      && account.authenticated
      && (!station.engineSettings.accountId
        || account.id === station.engineSettings.accountId))
    .map((account) => account.id));
  return (observed.engineRouting?.catalogs ?? []).flatMap((catalog) =>
    catalog.availability === "available"
    && catalog.adapterId === adapterId
      ? catalog.models.filter((model) =>
          model.adapterId === adapterId
          && authenticatedAccounts.has(model.accountId)
          && modelSupportsInvestigation(model))
      : [],
  );
}

export function applyInvestigationLaunchSelection(
  data: BrokerData,
  organizationId: string,
  incident: Incident,
  investigation: InvestigationJob | undefined,
  selection: InvestigationLaunchSelection,
): void {
  const options = projectInvestigationLaunchOptions(
    data,
    organizationId,
    incident,
    investigation,
  );
  const repositorySlug = selection.repositorySlug
    ?? incidentRepositorySlug(incident);
  if (!repositorySlug || !options.repositories.includes(repositorySlug)) {
    throw new Error(
      repositorySlug
        ? `Repository ${repositorySlug} is not configured.`
        : "Select a repository before starting this investigation.",
    );
  }
  if (selection.engineRouteOverride) {
    const override = selection.engineRouteOverride;
    const model = options.models.find((candidate) =>
      candidate.adapterId === override.adapterId
      && candidate.modelId === override.modelId
      && candidate.repositories.includes(repositorySlug));
    if (!model) {
      throw new Error(
        `Model ${override.adapterId}/${override.modelId} is not available for ${repositorySlug}.`,
      );
    }
    if (!supportsReasoningEffort(model, override.reasoningEffort)) {
      throw new Error(
        `Model ${override.adapterId}/${override.modelId} does not advertise the ${override.reasoningEffort} reasoning effort.`,
      );
    }
  }
  applyRepositorySelection(
    data,
    organizationId,
    incident,
    repositorySlug,
    selection.actor,
  );
}

function applyRepositorySelection(
  data: BrokerData,
  organizationId: string,
  incident: Incident,
  repositorySlug: string,
  actor: string,
): void {
  const sourceRepository = incident.error.repository?.slug;
  const normalizedOverride = repositorySlug === sourceRepository
    ? undefined
    : repositorySlug;
  const previousRepository = incidentRepositorySlug(incident);
  if (
    previousRepository === repositorySlug
    && incident.repositoryOverride?.slug === normalizedOverride
  ) return;
  const now = new Date().toISOString();
  incident.repositoryOverride = normalizedOverride
    ? { slug: normalizedOverride, updatedAt: now, updatedBy: actor }
    : undefined;
  incident.timeline.unshift({
    id: randomUUID(),
    at: now,
    kind: "status",
    label: normalizedOverride
      ? "Repository overridden at investigation launch"
      : "Repository restored at investigation launch",
    detail: `${previousRepository ?? "Unmapped"} → ${repositorySlug} · ${actor}`,
  });
  incident.timeline = incident.timeline.slice(0, 60);
  appendAudit(data, {
    organizationId,
    actor,
    action: normalizedOverride
      ? "incident.repository-override.set"
      : "incident.repository-override.clear",
    targetType: "incident",
    targetId: incident.id,
    reason: `${previousRepository ?? "unmapped"} -> ${repositorySlug}`,
    outcome: "succeeded",
    correlationId: incident.correlationId,
    traceId: incident.traceId,
  });
}

function modelSupportsInvestigation(model: {
  available: boolean;
  inputModalities: string[];
  tools: string[];
  maximumComplexity: "lightweight" | "standard" | "advanced";
}): boolean {
  return model.available
    && model.inputModalities.includes("text")
    && ["repository.read", "repository.edit", "shell"].every((tool) =>
      model.tools.includes(tool))
    && model.maximumComplexity !== "lightweight";
}
