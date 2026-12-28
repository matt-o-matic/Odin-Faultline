import type {
  RepositoryDesiredState,
  RetentionPolicy,
  TriagePolicy,
} from "@faultline/contracts";
import {
  RepositoryConfigurationSchema,
  RetentionPolicySchema,
  TriagePolicySchema,
} from "@faultline/contracts";
import { StoreContext } from "./store-context.js";
import {
  appendAudit,
  appendDesiredState,
  desiredStateFor,
} from "./store-data.js";
import {
  ConfigurationStore,
  assertExpectedRevision,
  configurationMutationScope,
} from "./store-configuration.js";
import {
  capableActiveDeveloperStations,
  developerFleetConverged,
  retireLegacyDuplicateHolds,
} from "./legacy-duplicate-retirement.js";

/**
 * Tenant-wide policy saves (retention and triage) that version the
 * desired state through the configuration store's validated revision
 * factory. The triage save owns the semantic-clustering activation
 * gate and the plan §8 legacy-duplicate retirement.
 */
export class TenantPolicyStore {
  constructor(
    private readonly context: StoreContext,
    private readonly configuration: ConfigurationStore,
  ) {}

  async saveRetentionPolicy(
    input: RetentionPolicy,
    author: string,
    organizationId: string,
    expectedRevisionId?: string,
  ): Promise<RepositoryDesiredState> {
    const retention = RetentionPolicySchema.parse(input);
    return this.context.mutate((data) => {
      const current = desiredStateFor(data, organizationId);
      assertExpectedRevision(current, expectedRevisionId);
      const configuration = RepositoryConfigurationSchema.parse({ ...current.configuration, retention });
      const next = this.configuration.createRevision(
        configuration,
        author,
        organizationId,
        current.authoredAt,
        "Updated retention policy",
      );
      appendDesiredState(data, next);
      appendAudit(data, { organizationId, actor: author, action: "retention-policy.save", targetType: "organization", targetId: organizationId, outcome: "succeeded", beforeRevisionId: current.revisionId, afterRevisionId: next.revisionId });
      return next;
    }, configurationMutationScope(organizationId));
  }

  async saveTriagePolicy(
    input: TriagePolicy,
    author: string,
    organizationId: string,
    expectedRevisionId?: string,
  ): Promise<RepositoryDesiredState> {
    const triage = TriagePolicySchema.parse(input);
    let retiredHolds = 0;
    const revision = await this.context.mutate((data) => {
      const current = desiredStateFor(data, organizationId);
      assertExpectedRevision(current, expectedRevisionId);
      // Activation is gated on full fleet convergence: a station
      // without the capability runs older code that ignores the
      // claim-carried switch and would keep emitting legacy
      // possible-duplicate holds — "nothing new enters
      // possible-duplicate once the switch is on" only holds when
      // every active station is capable.
      if (
        triage.semanticClustering
        && !current.configuration.triage.semanticClustering
        && !developerFleetConverged(data, organizationId)
      ) {
        throw new Error(
          capableActiveDeveloperStations(data, organizationId).length === 0
            ? "Enable semantic clustering after at least one active developer station advertises duplicate classification (engine.classification.duplicate)."
            : "Enable semantic clustering after every active developer station advertises duplicate classification (engine.classification.duplicate); upgrade or revoke the stations that do not.",
        );
      }
      const configuration = RepositoryConfigurationSchema.parse({ ...current.configuration, triage });
      const next = this.configuration.createRevision(
        configuration,
        author,
        organizationId,
        current.authoredAt,
        "Updated triage policy",
      );
      appendDesiredState(data, next);
      appendAudit(data, { organizationId, actor: author, action: "triage-policy.save", targetType: "organization", targetId: organizationId, outcome: "succeeded", beforeRevisionId: current.revisionId, afterRevisionId: next.revisionId });
      // Plan §8 retirement: with the switch on and every active
      // developer station capable, held legacy duplicate reviews
      // requeue through the re-adjudicating claim-time gate.
      if (
        triage.semanticClustering
        && developerFleetConverged(data, organizationId)
      ) {
        retiredHolds = retireLegacyDuplicateHolds(
          data,
          organizationId,
          author,
          new Date().toISOString(),
        ).length;
      }
      return next;
    }, configurationMutationScope(organizationId, ["agents", "jobs", "incidents"]));
    if (retiredHolds > 0) {
      this.context.notifyDeveloperWorkAvailable(organizationId);
    }
    return revision;
  }

  /**
   * The periodic half of plan §8 retirement: a fleet that converges
   * *after* the switch was enabled (a straggler station upgraded in
   * place, or the last legacy station was revoked) must not leave held
   * legacy reviews stranded until someone happens to resave the
   * policy. Cheap read first; a per-organization transaction runs only
   * when there is actually something to retire.
   */
  async sweepConvergedLegacyHolds(): Promise<number> {
    const organizations: string[] = [];
    for (const organizationId of await this.context.listOrganizationIds()) {
      const snapshot = await this.context.read({
        organizationId,
        collections: [
          "jobs",
          "agents",
          "observedStates",
          "repositoryDesiredStates",
        ],
      });
      if (snapshot.jobs.some((job) =>
        job.state === "possible-duplicate" && !job.archivedAt)
        && desiredStateFor(snapshot, organizationId)
          .configuration.triage.semanticClustering
        && developerFleetConverged(snapshot, organizationId)) {
        organizations.push(organizationId);
      }
    }
    let retired = 0;
    for (const organizationId of organizations) {
      const count = await this.context.mutate((data) =>
        desiredStateFor(data, organizationId)
          .configuration.triage.semanticClustering
        && developerFleetConverged(data, organizationId)
          ? retireLegacyDuplicateHolds(
              data,
              organizationId,
              "system:legacy-retirement",
              new Date().toISOString(),
            ).length
          : 0, {
        organizationId,
        collections: [
          "jobs",
          "incidents",
          "agents",
          "repositoryDesiredStates",
          "audits",
        ],
        appendOnlyCollections: ["audits"],
        locks: [
          { collection: "jobs" },
          { collection: "incidents" },
        ],
      });
      if (count > 0) {
        retired += count;
        this.context.notifyDeveloperWorkAvailable(organizationId);
      }
    }
    return retired;
  }
}
