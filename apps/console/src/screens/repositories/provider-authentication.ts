import type {
  ProviderAuthenticationObservation,
  ProviderRegistration,
  RepositoryCatalogResponse,
} from "@faultline/contracts";

export type RepositoryStationStatus = NonNullable<
  RepositoryCatalogResponse["stations"]
>[number];

export function exactProviderAuthentication(
  station: RepositoryStationStatus | undefined,
  adapterId: string,
  registrationId: string,
): ProviderAuthenticationObservation | undefined {
  if (!registrationId) return undefined;
  return station?.providerAuthentication.find(
    (candidate) =>
      candidate.adapterId === adapterId
      && candidate.registrationId === registrationId,
  );
}

export function providerReadinessLabel(
  station: RepositoryStationStatus | undefined,
  adapterId: string,
  registrationId: string,
): string {
  if (!registrationId) return "not selected";
  const observation = exactProviderAuthentication(
    station,
    adapterId,
    registrationId,
  );
  if (!observation) return "not reported";
  if (!observation.authenticated) return "needs authentication";
  return observation.accountLabel
    ? `ready as ${observation.accountLabel}`
    : "ready";
}

export function providerRegistrationCoverage(
  registration: ProviderRegistration,
  stations: RepositoryStationStatus[],
): {
  ready: RepositoryStationStatus[];
  details: string[];
} {
  const ready: RepositoryStationStatus[] = [];
  const details = stations.map((station) => {
    const observation = exactProviderAuthentication(
      station,
      registration.adapterId,
      registration.id,
    );
    if (observation?.authenticated) ready.push(station);
    return `${station.label}: ${
      observation?.authenticated
        ? `authenticated${
            observation.accountLabel
              ? ` as ${observation.accountLabel}`
              : ""
          }`
        : observation?.detail ?? "not reported"
    }`;
  });
  return { ready, details };
}
