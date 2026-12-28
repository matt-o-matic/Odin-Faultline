import type { FastifyRequest } from "fastify";
import { PORTS, type RepositoryDesiredState } from "@faultline/contracts";
import type { BrokerRouteContext } from "./routes/route-context.js";
import { projectRepositoryCheckouts } from "./repository-checkout-projection.js";
import { projectIncidentStationReadiness } from "./incident-station-readiness.js";

export async function repositoryCatalogForPortal(request: FastifyRequest, context: Pick<BrokerRouteContext, "store" | "portalOrganization" | "compatibilityMode" | "internalFetch" | "revisionSummary">) {
  const { store, portalOrganization, compatibilityMode, internalFetch, revisionSummary } = context;
  const organizationId = portalOrganization(request);
  const desiredState = await store.getRepositoryDesiredState(organizationId);
  const agents = (await store.listAgents(organizationId)).filter((agent) => agent.type === "developer" && agent.status !== "revoked");
  if (agents.length) {
    const requestedStationId = (request.query as { stationId?: string }).stationId;
    const [observedStates, commands, desiredStateRevisions] = await Promise.all([
      store.listObservedStates(organizationId),
      store.listCommands(organizationId),
      store.listRepositoryDesiredStateRevisions(organizationId),
    ]);
    const selectedAgent = agents.find((agent) => agent.id === requestedStationId)
      ?? agents.find((agent) => observedStates.some((state) => state.agentId === agent.id && state.repositoryCatalog))
      ?? agents[0]!;
    const observed = observedStates.find((state) => state.agentId === selectedAgent.id);
    const station = desiredState.configuration.stations.find((candidate) => candidate.stationId === selectedAgent.id);
    const sourceFolders = station?.sourceFolders
      ?? observed?.checkouts?.[0]?.sourceFolders
      ?? [];
    const checkouts = projectRepositoryCheckouts({
      stationId: selectedAgent.id,
      stationOs: selectedAgent.platform.os,
      sourceFolders,
      policies: desiredState.configuration.repositories,
      observed: observed?.checkouts ?? [],
      commands,
    });
    return {
      github: observed?.repositoryCatalog?.github ?? { authenticated: false, detail: "The selected station has not reported its repository catalog yet." },
      repositories: observed?.repositoryCatalog?.repositories ?? [],
      configuration: desiredState.configuration,
      processes: observed?.repositoryCatalog?.processes ?? [],
      desiredState: revisionSummary(desiredState),
      station: {
        id: selectedAgent.id,
        sourceFolders,
        checkouts,
        appliedRevisionId: observed?.appliedRevisionId,
        providerAuthentication: observed?.providerAuthentication ?? [],
      },
      stations: agents.map((agent) => {
        const state = observedStates.find((candidate) => candidate.agentId === agent.id);
        const stationPolicy = desiredState.configuration.stations.find(
          (candidate) => candidate.stationId === agent.id,
        );
        const stationSourceFolders = stationPolicy?.sourceFolders
          ?? state?.checkouts?.[0]?.sourceFolders
          ?? [];
        return {
          id: agent.id,
          label: agent.displayName,
          connected: Boolean(agent.lastHeartbeatAt && Date.now() - Date.parse(agent.lastHeartbeatAt) < 45_000),
          appliedRevisionId: state?.appliedRevisionId,
          sourceFolders: stationSourceFolders,
          checkouts: projectRepositoryCheckouts({
            stationId: agent.id,
            stationOs: agent.platform.os,
            sourceFolders: stationSourceFolders,
            policies: desiredState.configuration.repositories,
            observed: state?.checkouts ?? [],
            commands,
          }),
          providerAuthentication: state?.providerAuthentication ?? [],
          repositoryReadiness: desiredState.configuration.repositories
            .filter((policy) => !policy.eligibleStationIds.length || policy.eligibleStationIds.includes(agent.id))
            .map((policy) => ({
              repositorySlug: policy.slug,
              ...projectIncidentStationReadiness({ agents: [agent], desiredState, desiredStateRevisions, observedStates, repositorySlug: policy.slug })[0]!,
            })),
        };
      }),
    };
  }

  if (!compatibilityMode) return disconnectedRepositoryCatalog(desiredState, "Enroll and activate a developer station to discover repositories through its local provider login.");

  const response = await internalFetch(`http://127.0.0.1:${PORTS.developer}/api/repositories`, {}, 60_000);
  if (!response.ok) return disconnectedRepositoryCatalog(desiredState, "The local developer station is offline. Centrally configured repositories remain available.");
  return { ...(await response.json() as Record<string, unknown>), configuration: desiredState.configuration, desiredState: revisionSummary(desiredState) };
}

function disconnectedRepositoryCatalog(desiredState: RepositoryDesiredState, detail: string) {
  return {
    github: { authenticated: false, detail },
    repositories: [],
    configuration: desiredState.configuration,
    processes: [],
    desiredState: { revisionId: desiredState.revisionId, authoredAt: desiredState.authoredAt, authoredBy: desiredState.authoredBy },
    station: {
      id: "dev_unavailable",
      sourceFolders: [],
      checkouts: [],
      providerAuthentication: [],
    },
    stations: [],
  };
}
