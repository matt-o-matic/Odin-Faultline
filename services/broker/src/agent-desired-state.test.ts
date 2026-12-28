import {
  CONTRACT_VERSION,
  DESIRED_STATE_SCHEMA_VERSION,
  PublicationPolicySchema,
  ProviderBindingSchema,
  RepositoryConfigurationSchema,
  RepositoryDesiredStateSchema,
  RepositoryPolicySchema,
} from "@faultline/contracts";
import { z } from "zod";
import { describe, expect, it } from "vitest";
import { agentRepositoryDesiredState } from "./agent-desired-state.js";

const InstalledAgentConfigurationSchema = RepositoryConfigurationSchema.omit({
  deviceReleaseOverrides: true,
}).strict();
const InstalledAgentDesiredStateSchema = RepositoryDesiredStateSchema.extend({
  configuration: InstalledAgentConfigurationSchema,
}).strict();
const LegacyTriagePolicySchema = RepositoryConfigurationSchema.shape.triage
  .removeDefault()
  .omit({ semanticClustering: true })
  .strict();
const LegacyAgentConfigurationSchema = InstalledAgentConfigurationSchema
  .extend({
    stations: z.array(
      RepositoryConfigurationSchema.shape.stations.removeDefault().element
        .omit({ allowDowngrade: true })
        .strict(),
    ),
    triage: LegacyTriagePolicySchema,
  })
  .strict();
const LegacyAgentDesiredStateSchema = RepositoryDesiredStateSchema.extend({
  configuration: LegacyAgentConfigurationSchema,
}).strict();
const PreEmailIngestionConfigurationSchema = InstalledAgentConfigurationSchema
  .omit({ emailIngestion: true })
  .strict();
const PreEmailIngestionDesiredStateSchema = RepositoryDesiredStateSchema.extend({
  configuration: PreEmailIngestionConfigurationSchema,
}).strict();
const PreIssueTagsPublicationPolicySchema = PublicationPolicySchema
  .removeDefault()
  .omit({ issueTags: true })
  .strict();
const PreIssueTagsRepositoryPolicySchema = RepositoryPolicySchema.extend({
  publication: PreIssueTagsPublicationPolicySchema,
}).strict();
const PreAzureDevOpsDesiredStateSchema = RepositoryDesiredStateSchema.extend({
  configuration: InstalledAgentConfigurationSchema
    .omit({ azureDevOpsIngestion: true })
    .extend({ repositories: z.array(PreIssueTagsRepositoryPolicySchema) })
    .strict(),
}).strict();

describe("agent repository desired state", () => {
  it("sends Jira closure configuration only to capable Devices", () => {
    const desired = RepositoryDesiredStateSchema.parse({
      contractVersion: CONTRACT_VERSION, schemaVersion: DESIRED_STATE_SCHEMA_VERSION,
      organizationId: "org_test", revisionId: "rev_closure", authoredAt: "2026-09-19T12:00:00.000Z",
      authoredBy: "portal:test", configuration: { repositories: [{ slug: "example/repo",
        tracker: { adapterId: "jira", projectKey: "APP", closeStatus: "Released" } }] },
    });
    const legacy = agentRepositoryDesiredState(desired).configuration.repositories[0]!.tracker;
    expect(legacy).not.toHaveProperty("closeStatus");
    expect(() => ProviderBindingSchema.omit({ closeStatus: true }).strict().parse(legacy)).not.toThrow();
    const current = agentRepositoryDesiredState(desired, true, true, undefined, 2, true);
    expect(current.configuration.repositories[0]!.tracker.closeStatus).toBe("Released");
  });

  it("omits Hub-only release overrides for installed agent compatibility", () => {
    const desiredState = RepositoryDesiredStateSchema.parse({
      contractVersion: CONTRACT_VERSION,
      schemaVersion: DESIRED_STATE_SCHEMA_VERSION,
      organizationId: "org_test",
      revisionId: "rev_test",
      authoredAt: "2026-07-28T12:00:00.000Z",
      authoredBy: "system:test",
      configuration: {
        deviceReleaseOverrides: [{
          platform: "macos",
          architecture: "arm64",
          version: "0.1.32",
          automaticVersion: "0.1.33",
        }],
      },
    });

    const compatible = agentRepositoryDesiredState(desiredState);

    expect(compatible.contractVersion).toBe(1);
    expect(compatible.configuration).not.toHaveProperty(
      "deviceReleaseOverrides",
    );
    expect(() => InstalledAgentDesiredStateSchema.parse(compatible))
      .not.toThrow();
  });

  it("omits Hub-only email ingestion for installed agent compatibility", () => {
    const desiredState = RepositoryDesiredStateSchema.parse({
      contractVersion: CONTRACT_VERSION,
      schemaVersion: DESIRED_STATE_SCHEMA_VERSION,
      organizationId: "org_test",
      revisionId: "rev_email",
      authoredAt: "2026-08-12T02:00:00.000Z",
      authoredBy: "system:test",
      configuration: {
        emailIngestion: {
          accounts: [],
          filters: [],
        },
      },
    });

    const compatible = agentRepositoryDesiredState(desiredState);

    expect(compatible.configuration).not.toHaveProperty("emailIngestion");
    expect(() => PreEmailIngestionDesiredStateSchema.parse(compatible))
      .not.toThrow();
  });

  it("omits Azure ingestion and issue tags for installed agent compatibility", () => {
    const desiredState = RepositoryDesiredStateSchema.parse({
      contractVersion: CONTRACT_VERSION,
      schemaVersion: DESIRED_STATE_SCHEMA_VERSION,
      organizationId: "org_test",
      revisionId: "rev_azure",
      authoredAt: "2026-08-13T20:00:00.000Z",
      authoredBy: "system:test",
      configuration: {
        repositories: [{
          slug: "example/repository",
          publication: { issueTags: ["faultline", "example"] },
        }],
        azureDevOpsIngestion: {
          accounts: [],
          sources: [],
          filters: [],
        },
      },
    });

    const compatible = agentRepositoryDesiredState(desiredState);

    expect(compatible.configuration).not.toHaveProperty(
      "azureDevOpsIngestion",
    );
    expect(compatible.configuration.repositories[0]?.publication)
      .not.toHaveProperty("issueTags");
    expect(() => PreAzureDevOpsDesiredStateSchema.parse(compatible))
      .not.toThrow();
  });

  it("retains issue tags for capable agents", () => {
    const desiredState = RepositoryDesiredStateSchema.parse({
      contractVersion: CONTRACT_VERSION,
      schemaVersion: DESIRED_STATE_SCHEMA_VERSION,
      organizationId: "org_test",
      revisionId: "rev_tags",
      authoredAt: "2026-08-13T20:00:00.000Z",
      authoredBy: "system:test",
      configuration: {
        repositories: [{
          slug: "example/repository",
          publication: { issueTags: ["faultline"] },
        }],
      },
    });

    expect(agentRepositoryDesiredState(desiredState, true, true)
      .configuration.repositories[0]?.publication.issueTags)
      .toEqual(["faultline"]);
  });

  it("omits semantic clustering for agents without duplicate classification", () => {
    const desiredState = RepositoryDesiredStateSchema.parse({
      contractVersion: CONTRACT_VERSION,
      schemaVersion: DESIRED_STATE_SCHEMA_VERSION,
      organizationId: "org_test",
      revisionId: "rev_semantic",
      authoredAt: "2026-08-01T12:00:00.000Z",
      authoredBy: "system:test",
      configuration: {
        triage: { semanticClustering: true },
      },
    });

    const compatible = agentRepositoryDesiredState(desiredState, false);

    expect(compatible.configuration.triage).not.toHaveProperty(
      "semanticClustering",
    );
    expect(() => LegacyAgentDesiredStateSchema.parse(compatible))
      .not.toThrow();
  });

  it("retains semantic clustering for capable agents", () => {
    const desiredState = RepositoryDesiredStateSchema.parse({
      contractVersion: CONTRACT_VERSION,
      schemaVersion: DESIRED_STATE_SCHEMA_VERSION,
      organizationId: "org_test",
      revisionId: "rev_semantic",
      authoredAt: "2026-08-01T12:00:00.000Z",
      authoredBy: "system:test",
      configuration: {
        triage: { semanticClustering: true },
      },
    });

    expect(agentRepositoryDesiredState(desiredState).configuration.triage)
      .toMatchObject({ semanticClustering: true });
  });

  it("omits contract 2 station fields from a contract 1 projection", () => {
    const desiredState = RepositoryDesiredStateSchema.parse({
      contractVersion: CONTRACT_VERSION,
      schemaVersion: DESIRED_STATE_SCHEMA_VERSION,
      organizationId: "org_test",
      revisionId: "rev_legacy_station",
      authoredAt: "2026-08-19T03:00:00.000Z",
      authoredBy: "system:test",
      configuration: {
        stations: [{
          stationId: "dev_test",
          displayName: "Legacy station",
          allowDowngrade: true,
        }],
      },
    });

    const compatible = agentRepositoryDesiredState(
      desiredState,
      false,
      false,
      "dev_test",
      1,
    );

    expect(compatible.contractVersion).toBe(1);
    expect(compatible.releaseControl).toBeUndefined();
    expect(compatible.configuration.stations[0])
      .not.toHaveProperty("allowDowngrade");
    expect(() => LegacyAgentDesiredStateSchema.parse(compatible))
      .not.toThrow();
  });
});
