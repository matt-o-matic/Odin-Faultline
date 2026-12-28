import { createHash, randomUUID } from "node:crypto";
import {
  AzureDevOpsSourceStateSchema,
  type AzureDevOpsFilter,
  type AzureDevOpsSource,
} from "@faultline/contracts";
import type { BrokerStore } from "../store.js";
import { AzureDevOpsClient } from "./client.js";
import { matchesAzureDevOpsFilter } from "./filters.js";

export interface AzureDevOpsWorkerOptions {
  intervalMs?: number;
  leaseSeconds?: number;
  workerId?: string;
  now?: () => string;
  fetch?: typeof fetch;
}

const WATERMARK_OVERLAP_MS = 5 * 60 * 1_000;
const RECONCILIATION_VERSION = 1;

export class AzureDevOpsIngestionWorker {
  private readonly intervalMs: number;
  private readonly leaseSeconds: number;
  private readonly workerId: string;
  private readonly now: () => string;
  private readonly request?: typeof fetch;
  private timer?: ReturnType<typeof setInterval>;
  private running = false;
  private tickInProgress = false;

  constructor(
    private readonly store: BrokerStore,
    options: AzureDevOpsWorkerOptions = {},
  ) {
    this.intervalMs = Math.max(5_000, Math.min(300_000, options.intervalMs ?? 30_000));
    this.leaseSeconds = Math.max(10, Math.min(300, options.leaseSeconds ?? 300));
    this.workerId = options.workerId?.trim() || `azure_devops_worker_${randomUUID()}`;
    this.now = options.now ?? (() => new Date().toISOString());
    this.request = options.fetch;
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    this.timer = setInterval(() => void this.runOnce(), this.intervalMs);
    this.timer.unref?.();
    void this.runOnce();
  }

  async stop(): Promise<void> {
    this.running = false;
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    while (this.tickInProgress) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  }

  async runOnce(): Promise<void> {
    if (this.tickInProgress) return;
    this.tickInProgress = true;
    try {
      const due = await this.store.listDueAzureDevOpsSourceRefs(this.now());
      const byOrganization = new Map<string, typeof due>();
      for (const ref of due) {
        const values = byOrganization.get(ref.organizationId) ?? [];
        values.push(ref);
        byOrganization.set(ref.organizationId, values);
      }
      for (const [organizationId, sourceRefs] of byOrganization) {
        const configuration = await this.store.listAzureDevOpsConfiguration(
          organizationId,
          false,
        );
        for (const ref of sourceRefs) {
          const source = configuration.sources.find((candidate) =>
            candidate.id === ref.sourceId && candidate.enabled);
          if (!source) continue;
          const account = configuration.accounts.find((candidate) =>
            candidate.id === source.accountId && candidate.enabled);
          if (!account?.credentialId) continue;
          const filters = source.filterIds.flatMap((filterId) => {
            const filter = configuration.filters.find((candidate) =>
              candidate.id === filterId && candidate.enabled);
            return filter ? [filter] : [];
          });
          await this.processSource(
            organizationId,
            account,
            source,
            filters,
            configuration.repositories,
          ).catch(() => undefined);
        }
      }
    } finally {
      this.tickInProgress = false;
    }
  }

  async testConnection(
    organizationId: string,
    accountId: string,
    project?: string,
  ): Promise<{ ok: boolean; detail: string; projects?: Array<{ id: string; name: string }> }> {
    try {
      const configuration = await this.store.listAzureDevOpsConfiguration(organizationId);
      const account = configuration.accounts.find((candidate) => candidate.id === accountId);
      if (!account?.credentialId) throw new Error("Azure DevOps account credential is unavailable.");
      const client = await this.client(organizationId, account.organization, account.credentialId);
      const detail = await client.probe(project);
      await this.store.markAzureDevOpsCredentialVerified(organizationId, account.credentialId);
      return {
        ok: true,
        detail,
        projects: project ? undefined : await client.listProjects(),
      };
    } catch (error) {
      return {
        ok: false,
        detail: boundedError(error),
      };
    }
  }

  private async processSource(
    organizationId: string,
    account: { id: string; organization: string; credentialId?: string },
    source: AzureDevOpsSource,
    filters: AzureDevOpsFilter[],
    repositories: readonly {
      slug: string;
      associations: { services: readonly string[] };
    }[],
  ): Promise<void> {
    const claimed = await this.store.claimAzureDevOpsSourceLease({
      organizationId,
      sourceId: source.id,
      owner: this.workerId,
      leaseSeconds: this.leaseSeconds,
      now: this.now(),
    });
    if (!claimed || !account.credentialId) return;
    try {
      const client = await this.client(
        organizationId,
        account.organization,
        account.credentialId,
      );
      const firstPoll = !claimed.changedSince;
      const pollStartedAt = this.now();
      const changedSince = claimed.changedSince ?? pollStartedAt;
      const reconciliationFingerprint = filterFingerprint(filters);
      const changedItems = firstPoll
        ? []
        : await client.queryChanged(
            source.project,
            azureDevOpsScanSince(changedSince),
            200,
          );
      const reconciliationItems = (claimed.reconciliationVersion ?? 0) < RECONCILIATION_VERSION
        || claimed.reconciliationFingerprint !== reconciliationFingerprint
        ? await client.queryCurrentMatches(source.project, filters, 200)
        : [];
      const items = [...new Map(
        [...changedItems, ...reconciliationItems].map((item) => [item.id, item]),
      ).values()];
      const links = await this.store.listAzureDevOpsLinksForSource(organizationId, source.id);
      const linkedIds = new Map(links.map((entry) => [entry.link.workItemId, entry]));
      const itemFailures: Array<{ workItemId: number; error: string }> = [];
      for (const item of items) {
        try {
          const linked = linkedIds.get(item.id);
          if (linked) {
            await this.store.updateLinkedAzureDevOpsWorkItem({
              organizationId,
              linkId: linked.link.id,
              incidentId: linked.incident.id,
              intakeId: linked.intake?.id,
              source,
              workItem: item,
            });
            continue;
          }
          const filter = filters.find((candidate) =>
            matchesAzureDevOpsFilter(candidate, item));
          if (!filter) continue;
          const repositorySlug = resolveRepository(
            filter,
            repositories.map((repository) => ({
              slug: repository.slug,
              services: repository.associations.services,
            })),
          );
          if (!repositorySlug) continue;
          await this.store.recordAzureDevOpsWorkItem({
            organizationId,
            accountId: account.id,
            source,
            filterId: filter.id,
            repositorySlug,
            environment: filter.environment,
            workItem: item,
          });
        } catch (error) {
          itemFailures.push({
            workItemId: item.id,
            error: boundedError(error),
          });
        }
      }
      const localStateFailures = await this.syncLocalStates(
        client,
        organizationId,
        source,
      );
      const pollFailures = [...itemFailures, ...localStateFailures];
      const newestChanged = items.reduce<string | undefined>(
        (latest, item) => !latest || item.changedAt > latest ? item.changedAt : latest,
        undefined,
      );
      const watermark = nextAzureDevOpsWatermark(
        claimed.changedSince,
        pollStartedAt,
        newestChanged,
      );
      const consecutiveFailures = pollFailures.length
        ? claimed.health.consecutiveFailures + 1
        : 0;
      await this.store.saveAzureDevOpsSourceState(AzureDevOpsSourceStateSchema.parse({
        ...claimed,
        changedSince: watermark,
        reconciliationVersion: RECONCILIATION_VERSION,
        reconciliationFingerprint,
        health: {
          state: pollFailures.length
            ? consecutiveFailures >= 3 ? "failed" : "degraded"
            : "healthy",
          consecutiveFailures,
          lastCheckedAt: this.now(),
          lastSuccessfulPollAt: this.now(),
          ...(pollFailures.length
            ? { detail: workItemFailureDetail(pollFailures) }
            : {}),
        },
        leaseOwner: undefined,
        leaseExpiresAt: undefined,
        updatedAt: this.now(),
      }), this.workerId);
    } catch (error) {
      const failures = claimed.health.consecutiveFailures + 1;
      await this.store.saveAzureDevOpsSourceState(AzureDevOpsSourceStateSchema.parse({
        ...claimed,
        health: {
          state: failures >= 3 ? "failed" : "degraded",
          consecutiveFailures: failures,
          lastCheckedAt: this.now(),
          detail: boundedError(error),
          ...(claimed.health.lastSuccessfulPollAt
            ? { lastSuccessfulPollAt: claimed.health.lastSuccessfulPollAt }
            : {}),
        },
        leaseOwner: undefined,
        leaseExpiresAt: undefined,
        updatedAt: this.now(),
      }), this.workerId);
      throw error;
    }
  }

  private async syncLocalStates(
    client: AzureDevOpsClient,
    organizationId: string,
    source: AzureDevOpsSource,
  ): Promise<Array<{ workItemId: number; error: string }>> {
    const linked = await this.store.listAzureDevOpsLinksForSource(organizationId, source.id);
    const failures: Array<{ workItemId: number; error: string }> = [];
    for (const { link, incident } of linked) {
      if (link.lastIncidentState === incident.state) continue;
      const remoteState = source.stateMapping[incident.state];
      try {
        const updated = await client.updateState(
          source.project,
          link.workItemId,
          remoteState,
          link.revision,
        );
        await this.store.saveAzureDevOpsLink({
          ...link,
          revision: updated.revision,
          remoteState: updated.state,
          lastIncidentState: incident.state,
          lastSyncedAt: this.now(),
          updatedAt: this.now(),
        });
      } catch (error) {
        failures.push({
          workItemId: link.workItemId,
          error: boundedError(error),
        });
      }
    }
    return failures;
  }

  private async client(
    organizationId: string,
    organization: string,
    credentialId: string,
  ): Promise<AzureDevOpsClient> {
    const pat = await this.store.getAzureDevOpsCredential(organizationId, credentialId);
    if (!pat) throw new Error("Azure DevOps PAT is unavailable.");
    return new AzureDevOpsClient({ organization, pat, fetch: this.request });
  }
}

export function nextAzureDevOpsWatermark(
  previous: string | undefined,
  pollStartedAt: string,
  newestChanged: string | undefined,
): string {
  const observed = newestChanged
    ? new Date(Math.max(0, Date.parse(newestChanged) - 1_000)).toISOString()
    : pollStartedAt;
  return previous && previous > observed ? previous : observed;
}

export function azureDevOpsScanSince(watermark: string): string {
  return new Date(
    Math.max(0, Date.parse(watermark) - WATERMARK_OVERLAP_MS),
  ).toISOString();
}

function filterFingerprint(filters: readonly AzureDevOpsFilter[]): string {
  return createHash("sha256")
    .update(JSON.stringify(filters))
    .digest("hex");
}

function resolveRepository(
  filter: AzureDevOpsFilter,
  repositories: readonly { slug: string; services: readonly string[] }[],
): string | undefined {
  if (filter.target.kind === "repository") return filter.target.repositorySlug;
  const service = filter.target.service;
  const matches = repositories.filter((repository) =>
    repository.services.includes(service));
  return matches.length === 1 ? matches[0]!.slug : undefined;
}

function boundedError(error: unknown): string {
  return (error instanceof Error ? error.message : "Azure DevOps request failed")
    .replace(/[\u0000-\u001f\u007f]+/gu, " ")
    .trim()
    .slice(0, 1_000);
}

function workItemFailureDetail(
  failures: readonly { workItemId: number; error: string }[],
): string {
  const examples = failures.slice(0, 5)
    .map((failure) => `#${failure.workItemId}: ${failure.error}`)
    .join("; ");
  return `Azure DevOps poll advanced with ${failures.length} isolated work-item failure${
    failures.length === 1 ? "" : "s"
  }: ${examples}`.slice(0, 1_000);
}
