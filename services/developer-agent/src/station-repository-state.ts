import type {
  RepositoryCheckoutState,
  RepositoryDesiredState,
  RepositoryPolicy,
} from "@faultline/contracts";
import { resolve } from "node:path";
import { resolveStationRepositoryPolicies } from "./provider-registry.js";
import { configuredSourceFolders, discoverRepositoryCheckouts } from "./repository-service.js";

export function resolveStationWorktreeRoot(state: RepositoryDesiredState, stationId: string): string | undefined {
  const configured = state.configuration.stations.find((station) => station.stationId === stationId)?.worktreeRoot;
  return configured ? resolve(configured) : undefined;
}

export function createRepositoryCheckoutRefresh(input: {
  stationId: string;
  state(): RepositoryDesiredState;
  sourceFolders(): string[];
  apply(checkouts: RepositoryCheckoutState[]): void;
}, discover = discoverRepositoryCheckouts) {
  let pending: Promise<void> | undefined;
  return async () => {
    if (pending) return pending;
    const state = input.state();
    pending = discover(state.configuration.repositories, input.stationId, input.sourceFolders())
      .then((checkouts) => {
        if (input.state() === state) input.apply(checkouts);
      });
    try {
      await pending;
    } finally {
      pending = undefined;
    }
  };
}

export function startRepositoryCheckoutRecovery(input: {
  checkouts(): RepositoryCheckoutState[];
  refresh(): Promise<void>;
  report(): Promise<void>;
  failed(error: unknown): void;
}, intervalMilliseconds = 60_000): NodeJS.Timeout {
  let running = false;
  let reportPending = false;
  return setInterval(() => {
    if (running) return;
    const needsRefresh = input.checkouts().some((checkout) => checkout.status !== "available");
    if (!needsRefresh && !reportPending) return;
    running = true;
    void (async () => {
      try {
        if (needsRefresh) await input.refresh();
        reportPending = true;
        await input.report();
        reportPending = false;
      } catch (error) {
        input.failed(error);
      } finally {
        running = false;
      }
    })();
  }, intervalMilliseconds);
}

export function resolveCheckoutPolicies(
  state: RepositoryDesiredState,
  checkouts: RepositoryCheckoutState[],
): Map<string, RepositoryPolicy> {
  const checkoutsBySlug = new Map(
    checkouts.filter((checkout) => checkout.status === "available" && checkout.path)
      .map((checkout) => [checkout.repositorySlug, checkout]),
  );
  const providerResolved = resolveStationRepositoryPolicies(
    state.configuration,
    state.organizationId,
  );
  return new Map(providerResolved.map((policy) => {
    const resolvedPolicy: RepositoryPolicy = { ...policy };
    delete resolvedPolicy.localPath;
    const checkout = checkoutsBySlug.get(policy.slug);
    if (checkout) {
      resolvedPolicy.localPath = checkout.path;
      resolvedPolicy.defaultBranch = checkout.defaultBranch ?? policy.defaultBranch;
    }
    return [policy.slug, resolvedPolicy];
  }));
}

export function resolveStationSourceFolders(input: {
  state: RepositoryDesiredState;
  stationId: string;
  enrolled: boolean;
  projectRoot: string;
}): string[] {
  const managed = input.state.configuration.stations.find(
    (station) => station.stationId === input.stationId,
  )?.sourceFolders ?? [];
  if (input.enrolled) return managed.map((path) => resolve(path));
  return managed.length
    ? managed.map((path) => resolve(path))
    : configuredSourceFolders(input.projectRoot);
}
