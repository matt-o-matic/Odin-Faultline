import type {
  AgentReleaseControl,
  RepositoryConfiguration,
  RepositoryDesiredState,
} from "@faultline/contracts";
import { AgentReleaseControlSchema } from "@faultline/contracts";

export type AgentRepositoryDesiredState = Omit<
  RepositoryDesiredState,
  "configuration" | "releaseControl"
> & {
  releaseControl?: AgentReleaseControl;
  configuration: Omit<
    RepositoryConfiguration,
    | "azureDevOpsIngestion"
    | "deviceReleaseOverrides"
    | "emailIngestion"
    | "repositories"
    | "stations"
    | "triage"
  > & {
    repositories: Array<
      Omit<RepositoryConfiguration["repositories"][number], "publication">
      & {
        publication: Omit<
          RepositoryConfiguration["repositories"][number]["publication"],
          "issueTags"
        > & { issueTags?: string[] };
      }
    >;
    stations: Array<
      Omit<RepositoryConfiguration["stations"][number], "allowDowngrade">
      & { allowDowngrade?: boolean }
    >;
    triage: Omit<
      RepositoryConfiguration["triage"],
      "semanticClustering"
    > & {
      semanticClustering?: boolean;
    };
  };
};

export function agentRepositoryDesiredState(
  desiredState: RepositoryDesiredState,
  supportsSemanticClustering = true,
  supportsIssueTags = false,
  agentId?: string,
  negotiatedContractVersion: RepositoryDesiredState["contractVersion"] = 1,
  supportsIssueClosure = false,
): AgentRepositoryDesiredState {
  const {
    azureDevOpsIngestion: _azureDevOpsIngestion,
    deviceReleaseOverrides: _deviceReleaseOverrides,
    emailIngestion: _emailIngestion,
    ...configuration
  } = desiredState.configuration;
  const {
    semanticClustering: _semanticClustering,
    ...legacyTriage
  } = configuration.triage;
  const repositories = configuration.repositories.map((repository) => {
    const { issueTags: _issueTags, ...legacyPublication } =
      repository.publication;
    const { closeStatus: _scmCloseStatus, ...legacyScm } = repository.scm;
    const { closeStatus: _trackerCloseStatus, ...legacyTracker } = repository.tracker;
    return {
      ...repository,
      scm: supportsIssueClosure ? repository.scm : legacyScm,
      tracker: supportsIssueClosure ? repository.tracker : legacyTracker,
      publication: supportsIssueTags
        ? repository.publication
        : legacyPublication,
    };
  });
  const station = agentId
    ? configuration.stations.find((candidate) => candidate.stationId === agentId)
    : undefined;
  const stations = negotiatedContractVersion >= 2
    ? configuration.stations
    : configuration.stations.map(({ allowDowngrade: _allowDowngrade, ...policy }) => policy);
  const releaseControl = station && negotiatedContractVersion >= 2
    ? AgentReleaseControlSchema.parse({
        stationId: station.stationId,
        requestedVersion: station.requestedVersion,
        allowDowngrade: station.allowDowngrade,
        minimumVersion: station.minimumVersion,
        updatePolicy: station.updatePolicy,
        rolloutRing: station.rolloutRing,
      })
    : undefined;
  const { releaseControl: _storedReleaseControl, ...envelope } = desiredState;
  return {
    ...envelope,
    contractVersion: negotiatedContractVersion,
    ...(releaseControl ? { releaseControl } : {}),
    configuration: {
      ...configuration,
      repositories,
      stations,
      triage: supportsSemanticClustering
        ? configuration.triage
        : legacyTriage,
    },
  };
}
