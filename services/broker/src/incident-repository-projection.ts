import {
  incidentRepositorySlug,
  type Incident,
  type IncidentDetail,
  type InvestigationJob,
} from "@faultline/contracts";
import { projectIncidentStationReadiness } from "./incident-station-readiness.js";
import { desiredStateFor, type BrokerData } from "./store-data.js";
import { isAuthoritativeInvestigation } from "./store-work-helpers.js";
import { incidentVerificationReadiness } from "./verification-readiness.js";

export function projectIncidentRepositoryDetail(
  data: BrokerData,
  organizationId: string,
  incident: Incident,
  investigation: InvestigationJob | undefined,
): Pick<
  IncidentDetail,
  "availableRepositories" | "verification" | "stationReadiness"
> {
  const desiredState = desiredStateFor(data, organizationId);
  const repositorySlug = investigation
    && isAuthoritativeInvestigation(investigation)
    ? investigation.repositorySlug ?? incidentRepositorySlug(incident)
    : incidentRepositorySlug(incident);
  return {
    availableRepositories: desiredState.configuration.repositories
      .map((repository) => repository.slug)
      .sort((left, right) => left.localeCompare(right)),
    verification: incidentVerificationReadiness(
      desiredState.configuration.repositories,
      repositorySlug,
    ),
    stationReadiness: projectIncidentStationReadiness({
      agents: data.agents,
      desiredState,
      desiredStateRevisions: data.repositoryDesiredStates,
      observedStates: data.observedStates,
      repositorySlug,
    }),
  };
}
