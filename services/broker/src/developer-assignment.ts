import type {
  AgentInventory,
  AgentObservedState,
  ProviderBinding,
  RepositoryDesiredState,
} from "@faultline/contracts";
import {
  providerSupportsRole,
  type ProviderBindingRole,
} from "@faultline/contracts";

export type DeveloperAssignmentDecision =
  | {
      eligible: true;
      repositories: Set<string>;
      maximumConcurrent: number;
    }
  | {
      eligible: false;
      statusCode: 409 | 503;
      reason: string;
    };

export function evaluateDeveloperAssignment(input: {
  agent: AgentInventory;
  desiredState: RepositoryDesiredState;
  observed?: AgentObservedState;
  configurationCurrent?: boolean;
  requestedRepositories?: Iterable<string>;
  now?: number;
  freshnessMilliseconds?: number;
}): DeveloperAssignmentDecision {
  const { agent, desiredState, observed } = input;
  if (agent.type !== "developer" || agent.status !== "active") {
    return unavailable(409, "Only an active developer station can claim investigations.");
  }
  if (agent.lifecycleState !== "active") {
    return unavailable(409, `Developer station lifecycle is ${agent.lifecycleState}.`);
  }
  if (agent.readinessState !== "ready") {
    return unavailable(409, "Developer station endpoint is not ready.");
  }
  const capabilities = new Set(agent.capabilities.map((capability) => capability.id));
  if (!capabilities.has("developer.investigation")) {
    return unavailable(409, "Developer station does not advertise investigation capability.");
  }
  const station = desiredState.configuration.stations.find((candidate) => candidate.stationId === agent.id);
  if (!station) {
    return unavailable(409, "Developer station has no broker policy.");
  }
  const capabilityEnabled = (id: string) =>
    capabilities.has(id)
    && (station.enabledCapabilities.length === 0 || station.enabledCapabilities.includes(id));
  if (!capabilityEnabled("developer.investigation")) {
    return unavailable(409, "Investigation capability is disabled by broker policy.");
  }
  if (!capabilityEnabled(`engine.${station.engineSettings.adapterId}`)) {
    return unavailable(409, `Engine ${station.engineSettings.adapterId} is unavailable or disabled on this station.`);
  }
  if (!observed) {
    return unavailable(503, "Developer station has not reported observed state.");
  }
  const now = input.now ?? Date.now();
  const freshness = input.freshnessMilliseconds ?? 45_000;
  const observedTime = Date.parse(observed.observedAt);
  // Observed state is event-driven with a slow reconciliation interval, so
  // its own timestamp routinely exceeds the freshness window on a healthy
  // station. The broker-stamped session heartbeat (which is also immune to
  // device clock skew) is equally valid liveness evidence: a connected agent
  // would have pushed a new observed state on any material change.
  const heartbeatTime = agent.lastHeartbeatAt
    ? Date.parse(agent.lastHeartbeatAt)
    : Number.NaN;
  const liveness = Number.isFinite(heartbeatTime)
    ? Math.max(observedTime, heartbeatTime)
    : observedTime;
  if (!Number.isFinite(observedTime)
    || now - liveness > freshness
    || observedTime - now > freshness) {
    return unavailable(503, "Developer station observed state is stale.");
  }
  if (observed.rejectedRevisionId) {
    return unavailable(409, `Developer station rejected desired-state revision ${observed.rejectedRevisionId}.`);
  }
  if (
    input.configurationCurrent === false
    || (
      input.configurationCurrent === undefined
      && observed.appliedRevisionId !== desiredState.revisionId
    )
  ) {
    return unavailable(409, "Developer station has not applied the current desired-state revision.");
  }
  if (
    input.configurationCurrent === undefined
    && observed.appliedRevisionAuthor !== desiredState.authoredBy
  ) {
    return unavailable(409, "Developer station has not acknowledged the current desired-state author.");
  }
  if (observed.capacity?.maximum !== station.maxConcurrentInvestigations) {
    return unavailable(409, "Developer station has not acknowledged its configured concurrency.");
  }
  const accountReports = observed.engineAccountReports
    ?? (observed.engineAccounts ? [observed.engineAccounts] : []);
  const accountReport = accountReports.find((report) =>
    report.adapterId === station.engineSettings.adapterId);
  const activeAccount = accountReport?.accounts.find((account) =>
    account.active
    && (!station.engineSettings.accountId || account.id === station.engineSettings.accountId));
  if (accountReport?.adapterId !== station.engineSettings.adapterId
    || !activeAccount?.authenticated) {
    return unavailable(409, `Engine ${station.engineSettings.adapterId} is not authenticated on this station.`);
  }
  const simpleRoute = observed.engineRouting?.effectiveRoutes.find(
    (route) => route.taskKind === "simple-fix",
  );
  if (!simpleRoute?.adapterId
    || !simpleRoute.accountId
    || !simpleRoute.modelId) {
    return unavailable(
      409,
      simpleRoute?.unavailableReason
        ? `No eligible simple-fix engine route: ${simpleRoute.unavailableReason}`
        : "Developer station has not reported an eligible simple-fix engine route.",
    );
  }
  const routeAccount = accountReports.find((report) =>
    report.adapterId === simpleRoute.adapterId)?.accounts.find((account) =>
    account.id === simpleRoute.accountId
    && account.active
    && account.authenticated);
  if (!routeAccount) {
    return unavailable(
      409,
      "The effective simple-fix route has no authenticated local engine account.",
    );
  }

  const requested = input.requestedRepositories
    ? new Set([...input.requestedRepositories].map((slug) => slug.trim()).filter(Boolean))
    : undefined;
  const availableCheckouts = new Set(
    (observed.checkouts ?? [])
      .filter((checkout) => checkout.status === "available" && Boolean(checkout.path))
      .map((checkout) => checkout.repositorySlug),
  );
  const providerAvailable = (
    binding: ProviderBinding,
    role: ProviderBindingRole,
  ) => {
    if (binding.registrationId) {
      const registration = desiredState.configuration.providerRegistrations
        .find((candidate) => candidate.id === binding.registrationId);
      if (
        !registration
        || !registration.enabled
        || registration.adapterId !== binding.adapterId
      ) return false;
      const status = observed.providerAuthentication?.find(
        (candidate) =>
          candidate.registrationId === registration.id
          && candidate.adapterId === binding.adapterId,
      );
      return Boolean(
        status?.authenticated
        && providerSupportsRole(
          binding.adapterId,
          role,
          status.capabilities,
        ),
      );
    }
    const generic = observed.providerAuthentication
      ?.find((status) =>
        status.adapterId === binding.adapterId
        && !status.registrationId);
    if (generic) return generic.authenticated;
    return binding.adapterId === "github"
      && observed.repositoryCatalog?.github.authenticated === true;
  };
  const repositories = new Set(desiredState.configuration.repositories
    .filter((policy) =>
      (policy.eligibleStationIds.length === 0 || policy.eligibleStationIds.includes(agent.id))
      && capabilityEnabled(`provider.${policy.scm.adapterId}`)
      && capabilityEnabled(`tracker.${policy.tracker.adapterId}`)
      && providerAvailable(policy.scm, "scm")
      && providerAvailable(policy.tracker, "tracker")
      && availableCheckouts.has(policy.slug)
      && (!requested || requested.has(policy.slug)))
    .map((policy) => policy.slug));

  return {
    eligible: true,
    repositories,
    maximumConcurrent: station.maxConcurrentInvestigations,
  };
}

function unavailable(
  statusCode: 409 | 503,
  reason: string,
): Extract<DeveloperAssignmentDecision, { eligible: false }> {
  return { eligible: false, statusCode, reason };
}
