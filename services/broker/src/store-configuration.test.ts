import { generateKeyPairSync } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  CONTRACT_VERSION,
  DEFAULT_ORGANIZATION_ID,
  type AgentInventory,
  type ProviderRegistration,
} from "@faultline/contracts";
import { BrokerStore } from "./store.js";
import { hubSourceSummaries } from "./store-configuration.js";
import type { StateReadScope, StateTransactionScope } from "./state-backend.js";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(
    temporaryDirectories.splice(0).map(
      (directory) => rm(directory, { recursive: true, force: true }),
    ),
  );
});

describe("BrokerStore configuration revisions", () => {
  it("persists the Jira completion status through canonicalization and reload", async () => {
    const store = await temporaryStore();
    await store.saveProviderRegistration({ adapterId: "github", label: "GitHub", enabled: true }, "test", "org_jira");
    const registered = await store.saveProviderRegistration({ adapterId: "jira", label: "Jira", enabled: true,
      baseUrl: "https://example.atlassian.net", organizationOrProject: "APP" }, "test", "org_jira");
    const providers = registered.configuration.providerRegistrations;
    await store.saveRepositoryPolicy({ slug: "example/app",
      scm: { adapterId: "github", registrationId: providers.find((p) => p.adapterId === "github")!.id },
      tracker: { adapterId: "jira", registrationId: providers.find((p) => p.adapterId === "jira")!.id,
        projectKey: "APP", closeStatus: "Released" } }, "test", "org_jira", registered.revisionId);
    const reloaded = await store.getRepositoryDesiredState("org_jira");
    expect(reloaded.configuration.repositories[0]!.tracker).toMatchObject({ projectKey: "APP", closeStatus: "Released" });
  });

  it("summarizes Hub email and Azure DevOps filters with their source status", async () => {
    const store = await temporaryStore();
    const current = await store.getRepositoryDesiredState("org_hub-sources");
    const configured = {
      ...current,
      configuration: {
        ...current.configuration,
        emailIngestion: {
          accounts: [{
            id: "email_account_support",
            label: "Support",
            enabled: true,
            adapterId: "gmail" as const,
            mailbox: "support@example.com",
            labelId: "INBOX",
            filterIds: ["email_filter_support"],
            pollIntervalSeconds: 60,
          }],
          filters: [{
            id: "email_filter_support",
            label: "Support mail",
            enabled: true,
            senderPatterns: ["*@example.com"],
            recipientPatterns: [],
            target: { kind: "repository" as const, repositorySlug: "acme/api" },
          }],
          confidenceThreshold: 0.65,
          attachmentLimits: {
            maxAttachmentBytes: 20 * 1024 * 1024,
            maxMessageBytes: 50 * 1024 * 1024,
            maxMimeParts: 50,
            maxPdfPages: 100,
            maxSpreadsheetCells: 50_000,
            maxDecodedTextBytes: 2 * 1024 * 1024,
          },
        },
        azureDevOpsIngestion: {
          accounts: [],
          sources: [],
          filters: [{
            id: "azure_devops_filter_tasks",
            label: "Tasks",
            enabled: false,
            environment: "production" as const,
            workItemTypes: ["Issue"],
            states: [],
            assignees: [],
            tags: [],
            target: { kind: "repository" as const, repositorySlug: "acme/tasks" },
          }],
        },
      },
    };

    expect(hubSourceSummaries(configured, [{
      organizationId: "org_hub-sources",
      accountId: "email_account_support",
      health: {
        state: "healthy",
        consecutiveFailures: 0,
        lastSuccessfulPollAt: "2026-08-13T12:00:00.000Z",
      },
      updatedAt: "2026-08-13T12:00:00.000Z",
    }], [])).toEqual([
      expect.objectContaining({
        id: "email_filter_support",
        adapterId: "email",
        status: "online",
        configurationPath: "/settings?tab=email&section=filters",
      }),
      expect.objectContaining({
        id: "azure_devops_filter_tasks",
        adapterId: "azure-devops",
        status: "disabled",
      }),
    ]);
  });
  it("loads an Azure DevOps credential when publishing its account", async () => {
    const store = await temporaryStore();
    const organizationId = "org_azure-configuration";
    const accountId = "azure_devops_account_primary";
    const credentialId = "azure_devops_credential_primary";
    await store.saveAzureDevOpsCredential({
      id: credentialId,
      accountId,
      pat: "test-pat",
    }, organizationId, "oidc:test:admin");
    const current = await store.getRepositoryDesiredState(organizationId);
    const read = store.backend.read.bind(store.backend);
    const write = store.backend.write.bind(store.backend);
    let readScope: StateReadScope | undefined;
    let writeScope: StateTransactionScope | undefined;
    store.backend.read = async (scope) => {
      readScope = scope;
      return read(scope);
    };
    store.backend.write = async (document, scope) => {
      writeScope = scope;
      return write(document, scope);
    };

    const saved = await store.publishRepositoryConfiguration({
      expectedRevisionId: current.revisionId,
      auditReason: "Configure Azure DevOps",
      configuration: {
        ...current.configuration,
        providerRegistrations: [{
          id: "prg_azure_primary",
          organizationId,
          adapterId: "azure-devops",
          label: "Azure DevOps",
          baseUrl: "https://dev.azure.com",
          organizationOrProject: "acme",
          enabled: true,
          createdAt: "2026-08-13T00:00:00.000Z",
          updatedAt: "2026-08-13T00:00:00.000Z",
        }],
        azureDevOpsIngestion: {
          accounts: [{
            id: accountId,
            label: "Product engineering",
            organization: "acme",
            credentialId,
            providerRegistrationId: "prg_azure_primary",
            enabled: true,
          }],
          sources: [],
          filters: [],
        },
      },
    }, "oidc:test:admin", organizationId);

    expect(saved.configuration.azureDevOpsIngestion?.accounts[0]?.credentialId)
      .toBe(credentialId);
    const expectedScope = {
      organizationId,
      collections: [
        "repositoryDesiredStates",
        "audits",
        "agents",
        "azureDevOpsCredentials",
      ],
      appendOnlyCollections: ["audits"],
      locks: [{ collection: "repositoryDesiredStates" }],
    };
    expect(readScope).toEqual(expectedScope);
    expect(writeScope).toEqual(expectedScope);
  });

  it("owns repository policy revisions and transfers exclusive source bindings", async () => {
    const store = await temporaryStore();
    const github = await registerGitHub(store);

    const first = await store.saveRepositoryPolicy(
      repositoryPolicy("example/one", "api", github.id),
      "portal:Admin",
    );
    const second = await store.saveRepositoryPolicy(
      repositoryPolicy("example/two", "api", github.id),
      "portal:Admin",
    );

    expect(second.revisionId).not.toBe(first.revisionId);
    expect(second.authoredBy).toBe("portal:Admin");
    expect(second.configuration.repositories.find(
      (policy) => policy.slug === "example/one",
    )?.associations.services).toEqual([]);
    expect(second.configuration.repositories.find(
      (policy) => policy.slug === "example/two",
    )?.associations.services).toEqual(["api"]);
  });

  it("does not fetch or validate email credentials during a repository save", async () => {
    const store = await temporaryStore();
    const github = await registerGitHub(store);
    await store.saveEmailCredential({
      id: "email_credential_repository_save",
      adapterId: "gmail",
      identity: "support@example.com",
      secret: "",
    }, DEFAULT_ORGANIZATION_ID, "portal:Admin");
    const current = await store.getRepositoryDesiredState(
      DEFAULT_ORGANIZATION_ID,
    );
    const configured = await store.publishRepositoryConfiguration({
      expectedRevisionId: current.revisionId,
      auditReason: "Configure support email",
      configuration: {
        ...current.configuration,
        emailIngestion: {
          accounts: [{
            id: "email_account_repository_save",
            label: "Support",
            enabled: true,
            adapterId: "gmail",
            mailbox: "support@example.com",
            labelId: "INBOX",
            credentialId: "email_credential_repository_save",
            filterIds: [],
            pollIntervalSeconds: 60,
          }],
          filters: [],
          confidenceThreshold: 0.65,
          attachmentLimits: {
            maxAttachmentBytes: 20 * 1024 * 1024,
            maxMessageBytes: 50 * 1024 * 1024,
            maxMimeParts: 50,
            maxPdfPages: 100,
            maxSpreadsheetCells: 50_000,
            maxDecodedTextBytes: 2 * 1024 * 1024,
          },
        },
      },
    }, "portal:Admin", DEFAULT_ORGANIZATION_ID);
    await store.revokeEmailCredential(
      "email_credential_repository_save",
      DEFAULT_ORGANIZATION_ID,
      "portal:Admin",
    );

    const read = store.backend.read.bind(store.backend);
    const write = store.backend.write.bind(store.backend);
    let readScope: StateReadScope | undefined;
    let writeScope: StateTransactionScope | undefined;
    store.backend.read = async (scope) => {
      readScope = scope;
      return read(scope);
    };
    store.backend.write = async (document, scope) => {
      writeScope = scope;
      return write(document, scope);
    };

    const saved = await store.saveRepositoryPolicy(
      repositoryPolicy("example/with-email", "api", github.id),
      "portal:Admin",
      DEFAULT_ORGANIZATION_ID,
      configured.revisionId,
    );

    expect(saved.configuration.emailIngestion?.accounts[0]?.credentialId)
      .toBe("email_credential_repository_save");
    const expectedScope = {
      organizationId: DEFAULT_ORGANIZATION_ID,
      collections: ["repositoryDesiredStates", "audits", "agents"],
      appendOnlyCollections: ["audits"],
      locks: [{ collection: "repositoryDesiredStates" }],
    };
    expect(readScope).toEqual(expectedScope);
    expect(writeScope).toEqual(expectedScope);
  });

  it("rejects stale narrow repository saves and removals", async () => {
    const store = await temporaryStore();
    const github = await registerGitHub(store);
    const current = await store.getRepositoryDesiredState(
      DEFAULT_ORGANIZATION_ID,
    );
    const saved = await store.saveRepositoryPolicy(
      repositoryPolicy("example/one", "api", github.id),
      "portal:Admin",
      DEFAULT_ORGANIZATION_ID,
      current.revisionId,
    );

    await expect(
      store.saveRepositoryPolicy(
        repositoryPolicy("example/two", "worker", github.id),
        "portal:Admin",
        DEFAULT_ORGANIZATION_ID,
        current.revisionId,
      ),
    ).rejects.toMatchObject({
      currentRevisionId: saved.revisionId,
    });
    await expect(
      store.removeRepositoryPolicy(
        "example/one",
        "portal:Admin",
        DEFAULT_ORGANIZATION_ID,
        current.revisionId,
      ),
    ).rejects.toMatchObject({
      currentRevisionId: saved.revisionId,
    });
  });

  it("rejects stale narrow provider saves and removals", async () => {
    const store = await temporaryStore();
    const current = await store.getRepositoryDesiredState(
      DEFAULT_ORGANIZATION_ID,
    );
    const saved = await store.saveProviderRegistration(
      {
        adapterId: "github",
        label: "Acme GitHub",
        baseUrl: "https://github.com",
        enabled: true,
      },
      "portal:Admin",
      DEFAULT_ORGANIZATION_ID,
      current.revisionId,
    );
    const registration = saved.configuration.providerRegistrations[0]!;

    await expect(
      store.saveProviderRegistration(
        {
          id: registration.id,
          adapterId: "github",
          label: "Stale GitHub",
          baseUrl: "https://github.com",
          enabled: true,
        },
        "portal:Admin",
        DEFAULT_ORGANIZATION_ID,
        current.revisionId,
      ),
    ).rejects.toMatchObject({
      currentRevisionId: saved.revisionId,
    });
    await expect(
      store.removeProviderRegistration(
        registration.id,
        "portal:Admin",
        DEFAULT_ORGANIZATION_ID,
        current.revisionId,
      ),
    ).rejects.toMatchObject({
      currentRevisionId: saved.revisionId,
    });
  });

  it("validates complete configuration drafts against tenant-owned agents and references", async () => {
    const store = await temporaryStore();
    const developer = await activeTestAgent(store);
    const monitor = await activeTestAgent(store, "monitor");
    const github = await registerGitHub(store);
    const configuration = await store.validateRepositoryConfiguration({
      stations: [
        {
          stationId: developer.id,
          displayName: "Developer",
          enabledCapabilities: ["developer.status"],
        },
        { stationId: monitor.id, displayName: "Monitor" },
      ],
      providerRegistrations: [github],
      repositories: [{
        slug: "example/repo",
        eligibleStationIds: [developer.id],
        scm: { adapterId: "github", registrationId: github.id },
        tracker: { adapterId: "github", registrationId: github.id },
      }],
      monitorSources: [{
        id: "src_logs",
        label: "Logs",
        adapterId: "flat-file",
        environment: "production",
        enabled: true,
        paths: ["/var/log/app.log"],
        repositorySlug: "example/repo",
        monitorAgentIds: [monitor.id],
      }],
    }, DEFAULT_ORGANIZATION_ID);

    expect(configuration.repositories[0]?.slug).toBe("example/repo");
    await store.saveEmailCredential({ id: "email_credential_config", adapterId: "gmail", identity: "support@example.com", secret: "" }, DEFAULT_ORGANIZATION_ID, "portal:Admin");
    const emailConfiguration = {
      accounts: [{ id: "email_account_config", label: "Support", enabled: true, adapterId: "gmail" as const, mailbox: "support@example.com", labelId: "INBOX", credentialId: "email_credential_config", filterIds: ["email_filter_config"], pollIntervalSeconds: 60 }],
      filters: [{ id: "email_filter_config", label: "Support", recipientPattern: "support@example.com", target: { kind: "repository" as const, repositorySlug: "example/repo" } }],
      confidenceThreshold: 0.65,
      attachmentLimits: { maxAttachmentBytes: 20 * 1024 * 1024, maxMessageBytes: 50 * 1024 * 1024, maxMimeParts: 50, maxPdfPages: 100, maxSpreadsheetCells: 50_000, maxDecodedTextBytes: 2 * 1024 * 1024 },
    };
    const validatedEmailConfiguration = await store.validateRepositoryConfiguration({ ...configuration, emailIngestion: emailConfiguration }, DEFAULT_ORGANIZATION_ID);
    expect(validatedEmailConfiguration.emailIngestion?.filters[0]).toMatchObject({
      recipientPattern: "support@example.com",
      senderPatterns: [],
      recipientPatterns: [],
    });
    await store.revokeEmailCredential("email_credential_config", DEFAULT_ORGANIZATION_ID, "portal:Admin");
    await expect(store.validateRepositoryConfiguration({ ...configuration, emailIngestion: emailConfiguration }, DEFAULT_ORGANIZATION_ID)).rejects.toThrow(/active tenant-scoped credential/i);
    await expect(store.validateRepositoryConfiguration({
      ...configuration,
      stations: configuration.stations.map((station) =>
        station.stationId === developer.id
          ? { ...station, sourceFolders: ["/srv/source"] }
          : station),
      repositories: [{
        ...configuration.repositories[0]!,
        setupDocs: ["../outside/INSTRUCTIONS.md"],
      }],
    }, DEFAULT_ORGANIZATION_ID)).rejects.toThrow(/instruction-document/i);
    await expect(store.validateRepositoryConfiguration({
      ...configuration,
      stations: configuration.stations.map((station) =>
        station.stationId === developer.id
          ? { ...station, sourceFolders: ["/srv/source"] }
          : station),
      repositories: [{
        ...configuration.repositories[0]!,
        checkoutSelections: [{
          stationId: developer.id,
          path: "/etc/faultline",
        }],
      }],
    }, DEFAULT_ORGANIZATION_ID)).rejects.toThrow(/escapes/i);
    await expect(store.validateRepositoryConfiguration({
      ...configuration,
      tlsValidationDisabled: true,
    }, DEFAULT_ORGANIZATION_ID)).rejects.toThrow();
    await expect(store.validateRepositoryConfiguration({
      ...configuration,
      stations: configuration.stations.map((station) =>
        station.stationId === developer.id
          ? {
              ...station,
              engineRouting: {
                ...station.engineRouting,
                routes: {
                  "complex-fix": {
                    adapterId: "claude-code",
                    modelId: "fable",
                  },
                },
              },
            }
          : station),
    }, DEFAULT_ORGANIZATION_ID)).rejects.toThrow(
      /does not advertise routing engine claude-code/i,
    );
    await expect(store.validateRepositoryConfiguration({
      repositories: [{ slug: "example/repo", eligibleStationIds: [developer.id] }],
    }, "org_other")).rejects.toThrow(/unavailable developer station/i);
  });

  it("publishes one reasoned configuration revision per expected predecessor", async () => {
    const store = await temporaryStore();
    const organizationId = "org_configuration-test";
    const current = await store.getRepositoryDesiredState(organizationId);
    const attempts = await Promise.allSettled([
      store.publishRepositoryConfiguration({
        expectedRevisionId: current.revisionId,
        auditReason: "Set the tenant recurrence policy",
        configuration: {
          ...current.configuration,
          triage: {
            ...current.configuration.triage,
            recurrenceWindowMinutes: 720,
          },
        },
      }, "oidc:test:admin", organizationId),
      store.publishRepositoryConfiguration({
        expectedRevisionId: current.revisionId,
        auditReason: "Conflicting tenant configuration edit",
        configuration: current.configuration,
      }, "oidc:test:admin", organizationId),
    ]);
    const successful = attempts.filter(
      (result): result is PromiseFulfilledResult<
        Awaited<ReturnType<typeof store.publishRepositoryConfiguration>>
      > => result.status === "fulfilled",
    );
    const rejected = attempts.filter(
      (result): result is PromiseRejectedResult => result.status === "rejected",
    );

    expect(successful).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(String(rejected[0]?.reason)).toMatch(/current revision/i);
    expect(successful[0]?.value).toMatchObject({
      schemaVersion: 1,
      authoredBy: "oidc:test:admin",
    });
    expect(successful[0]?.value.auditReason).toMatch(
      /tenant (recurrence policy|configuration edit)/i,
    );
    expect((await store.listAudits(organizationId)).some(
      (event) =>
        event.action === "configuration.publish"
        && event.reason === successful[0]?.value.auditReason
        && event.afterRevisionId === successful[0]?.value.revisionId,
    )).toBe(true);
  });

  it("accepts observed configuration only for a known revision, author, and capacity", async () => {
    const store = await temporaryStore();
    const developer = await activeTestAgent(store);
    const desired = await store.saveStationPolicy({
      stationId: developer.id,
      displayName: "Developer station",
      maxConcurrentInvestigations: 2,
    }, "oidc:test:admin", DEFAULT_ORGANIZATION_ID);
    const observed = {
      organizationId: DEFAULT_ORGANIZATION_ID,
      agentId: developer.id,
      observedAt: new Date().toISOString(),
      capabilities: [
        ...developer.capabilities,
        { id: "developer.investigation.revalidate", version: 1 },
      ],
      appliedRevisionId: desired.revisionId,
      appliedRevisionAuthor: desired.authoredBy,
      activeCommands: [],
      capacity: { active: 0, maximum: 2 },
    };

    await expect(store.updateObservedState(developer, observed))
      .resolves.toMatchObject(observed);
    await expect(store.listAgents(DEFAULT_ORGANIZATION_ID))
      .resolves.toEqual(expect.arrayContaining([
        expect.objectContaining({
          id: developer.id,
          capabilities: expect.arrayContaining([
            { id: "developer.investigation.revalidate", version: 1 },
          ]),
        }),
      ]));
    await expect(store.updateObservedState(developer, {
      ...observed,
      appliedRevisionAuthor: "oidc:forged:author",
    })).rejects.toThrow(/known tenant revision/i);
    await expect(store.updateObservedState(developer, {
      ...observed,
      capacity: { active: 0, maximum: 1 },
    })).rejects.toThrow(/station policy/i);
  });

  it("rejects stale station, checkout, retention, triage, and rollout mutations", async () => {
    const store = await temporaryStore();
    const developer = await activeTestAgent(store);
    const github = await registerGitHub(store);
    let current = await store.getRepositoryDesiredState(
      DEFAULT_ORGANIZATION_ID,
    );
    const station = {
      stationId: developer.id,
      displayName: "Developer station",
      sourceFolders: ["/srv/source"],
      maxConcurrentInvestigations: 1,
      engineSettings: { adapterId: "codex" },
    };
    const beforeStation = current.revisionId;
    current = await store.saveStationPolicy(
      station,
      "oidc:test:admin",
      DEFAULT_ORGANIZATION_ID,
      beforeStation,
    );
    await expect(store.saveStationPolicy(
      { ...station, displayName: "Stale station name" },
      "oidc:test:admin",
      DEFAULT_ORGANIZATION_ID,
      beforeStation,
    )).rejects.toMatchObject({
      currentRevisionId: current.revisionId,
    });
    const policy = repositoryPolicy("example/api", "api", github.id);
    current = await store.saveRepositoryPolicy(
      {
        ...policy,
        eligibleStationIds: [developer.id],
      },
      "oidc:test:admin",
      DEFAULT_ORGANIZATION_ID,
      current.revisionId,
    );
    const beforeCheckout = current.revisionId;
    current = (await store.setRepositoryCheckoutPath(
      "example/api",
      developer.id,
      "/srv/source/api",
      "oidc:test:admin",
      DEFAULT_ORGANIZATION_ID,
      beforeCheckout,
    ))!;
    await expect(store.saveRetentionPolicy(
      { detailedDays: 30, highLevelDays: 365 },
      "oidc:test:admin",
      DEFAULT_ORGANIZATION_ID,
      beforeCheckout,
    )).rejects.toMatchObject({
      currentRevisionId: current.revisionId,
    });

    const beforeRetention = current.revisionId;
    current = await store.saveRetentionPolicy(
      { detailedDays: 45, highLevelDays: 365 },
      "oidc:test:admin",
      DEFAULT_ORGANIZATION_ID,
      beforeRetention,
    );
    await expect(store.saveTriagePolicy(
      {
        recurrenceWindowMinutes: 720,
        nanoClassTier: "nano-class",
        miniClassTier: "mini-class",
        semanticClustering: false,
      },
      "oidc:test:admin",
      DEFAULT_ORGANIZATION_ID,
      beforeRetention,
    )).rejects.toMatchObject({
      currentRevisionId: current.revisionId,
    });

    const beforeRollout = current.revisionId;
    current = await store.stageAgentRelease(
      {
        version: "0.2.0",
        canaryAgentId: developer.id,
        updatePolicy: "drain",
      },
      "oidc:test:admin",
      DEFAULT_ORGANIZATION_ID,
      beforeRollout,
    );
    await expect(store.stageAgentRelease(
      {
        version: "0.2.1",
        canaryAgentId: developer.id,
        updatePolicy: "drain",
      },
      "oidc:test:admin",
      DEFAULT_ORGANIZATION_ID,
      beforeRollout,
    )).rejects.toMatchObject({
      currentRevisionId: current.revisionId,
    });
  });

  it("retains tenant-scoped configuration history and rolls back by publishing a new revision", async () => {
    const store = await temporaryStore();
    const historyGitHub = await registerGitHub(store, "org_history");
    const otherGitHub = await registerGitHub(store, "org_other");
    const first = await store.saveRepositoryPolicy(
      repositoryPolicy("example/one", "api", historyGitHub.id),
      "portal:Admin",
      "org_history",
    );
    const second = await store.saveRepositoryPolicy(
      repositoryPolicy("example/two", "worker", historyGitHub.id),
      "portal:Admin",
      "org_history",
    );
    await store.saveRepositoryPolicy(
      repositoryPolicy("other/tenant", "api", otherGitHub.id),
      "portal:Other",
      "org_other",
    );

    const history = await store.listRepositoryDesiredStateRevisions("org_history");
    expect(history.slice(0, 2).map((revision) => revision.revisionId))
      .toEqual([second.revisionId, first.revisionId]);
    expect(history.at(-1)?.authoredBy).toBe("system:bootstrap");
    expect(history.every(
      (revision) => revision.organizationId === "org_history",
    )).toBe(true);

    const restored = await store.rollbackRepositoryDesiredState(
      first.revisionId,
      "portal:Admin",
      "org_history",
      second.revisionId,
    );
    expect(restored?.revisionId).not.toBe(first.revisionId);
    expect(restored?.configuration).toEqual(first.configuration);
    expect((await store.getRepositoryDesiredState("org_history")).revisionId)
      .toBe(restored?.revisionId);
    expect(await store.rollbackRepositoryDesiredState(
      first.revisionId,
      "portal:Other",
      "org_other",
    )).toBeUndefined();
    await expect(store.rollbackRepositoryDesiredState(
      first.revisionId,
      "portal:Admin",
      "org_history",
      second.revisionId,
    )).rejects.toMatchObject({
      currentRevisionId: restored?.revisionId,
    });
    expect((await store.listAudits("org_history")).some(
      (event) =>
        event.action === "configuration.rollback"
        && event.afterRevisionId === restored?.revisionId,
    )).toBe(true);
  });
});

async function temporaryStore(): Promise<BrokerStore> {
  const directory = await mkdtemp(join(tmpdir(), "faultline-store-config-"));
  temporaryDirectories.push(directory);
  const store = new BrokerStore(join(directory, "store.json"), { emailCredentialKey: Buffer.alloc(32, 5).toString("base64") });
  await store.initialize();
  return store;
}

function repositoryPolicy(
  slug: string,
  service: string,
  registrationId: string,
) {
  return {
    slug,
    defaultBranch: "main",
    testCommands: [],
    setupDocs: ["AGENTS.md"],
    associations: { services: [service], processes: [], logPaths: [] },
    scm: { adapterId: "github" as const, registrationId },
    tracker: { adapterId: "github" as const, registrationId },
  };
}

async function registerGitHub(
  store: BrokerStore,
  organizationId = DEFAULT_ORGANIZATION_ID,
): Promise<ProviderRegistration> {
  const desired = await store.saveProviderRegistration({
    adapterId: "github",
    label: `${organizationId} GitHub`,
    baseUrl: "https://github.com",
    enabled: true,
  }, "oidc:test:admin", organizationId);
  return desired.configuration.providerRegistrations.at(-1)!;
}

async function activeTestAgent(
  store: BrokerStore,
  agentType: "developer" | "monitor" = "developer",
): Promise<AgentInventory> {
  const enrollment = await store.createEnrollmentToken({
    organizationId: DEFAULT_ORGANIZATION_ID,
    agentType,
    actor: "portal:Admin",
  });
  const { publicKey } = generateKeyPairSync("ed25519");
  const agent = await store.enrollAgent({
    enrollmentToken: enrollment.token,
    displayName: `${agentType} test agent`,
    publicKeyJwk: publicKey.export({ format: "jwk" }) as Record<string, unknown>,
    platform: { os: "linux", architecture: "x64", version: "test" },
    capabilities: agentType === "developer"
      ? [
          { id: "developer.status", version: 1 },
          { id: "engine.t3", version: 1 },
          { id: "engine.codex", version: 1 },
          { id: "provider.github", version: 1 },
          { id: "tracker.github", version: 1 },
        ]
      : [{ id: "monitor.source.flat-file", version: 1 }],
    supportedContractVersions: [CONTRACT_VERSION],
  });
  return (await store.setAgentStatus(
    DEFAULT_ORGANIZATION_ID,
    agent.id,
    "active",
    "portal:Admin",
  ))!;
}
