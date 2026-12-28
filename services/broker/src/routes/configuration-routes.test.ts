import Fastify from "fastify";
import { PORTAL_CONFIGURATION_CONTRACT_VERSION } from "@faultline/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { registerConfigurationRoutes } from "./configuration-routes.js";
import type { BrokerRouteContext } from "./route-context.js";
import { ConfigurationRevisionConflictError } from "../store-configuration.js";

const applications: Array<ReturnType<typeof Fastify>> = [];
const author = "oidc:test:tenant-admin";

afterEach(async () => {
  await Promise.all(applications.splice(0).map((app) => app.close()));
});

function register(
  store: Record<string, unknown>,
  overrides: Record<string, unknown> = {},
) {
  const app = Fastify();
  applications.push(app);
  registerConfigurationRoutes({
    app,
    store,
    portalAuth: { requirePortal: async () => undefined },
    compatibilityMode: false,
    broadcast: () => undefined,
    requirePortalPermission: () => async () => undefined,
    requirePortalMutation: () => async () => undefined,
    requireCompatibilityInternal: async () => undefined,
    portalAuthor: () => author,
    portalOrganization: () => "org_test",
    safeError: (error: unknown) =>
      error instanceof Error ? error.message : "safe error",
    revisionSummary: (value: unknown) => value,
    synchronizeDesiredState: async () => undefined,
    internalFetch: async () => { throw new Error("not used"); },
    repositoryCatalogForPortal: async () => ({ items: [] }),
    ...overrides,
  } as unknown as BrokerRouteContext);
  return app;
}

interface RevisionMutation {
  method: "PUT" | "POST" | "DELETE";
  url: string;
  payload?: Record<string, unknown>;
  storeMethod: string;
  // Store arguments before the trailing expected revision.
  args: unknown[];
  status: number;
}

describe("configuration routes", () => {
  it("requires If-Match on every configuration mutation, forwards the revision, and reports stale edits", async () => {
    const releases = [{
      platform: "macos",
      architecture: "arm64",
      version: "0.1.33",
    }];
    const releaseOverride = {
      platform: "macos",
      architecture: "arm64",
      version: "0.1.32",
    };
    const source = {
      id: "src_test",
      label: "API",
      environment: "production",
      enabled: true,
      monitorAgentIds: ["agt_monitor"],
      adapterId: "pm2",
      processNames: ["api"],
    };
    const station = {
      stationId: "agt_developer",
      displayName: "Developer station",
      sourceFolders: ["D:\\src"],
      maxConcurrentInvestigations: 1,
      engineSettings: { adapterId: "codex" },
    };
    const provider = {
      adapterId: "github",
      label: "Acme GitHub",
      baseUrl: "https://github.com",
      enabled: true,
    };
    const policy = {
      slug: "acme/api",
      defaultBranch: "main",
      associations: { processes: ["api"], logPaths: [], services: [] },
      scm: { adapterId: "github", registrationId: "prg_github" },
      tracker: { adapterId: "github", registrationId: "prg_github" },
    };
    const canary = {
      version: "0.2.0",
      canaryAgentId: "dev_canary",
      updatePolicy: "drain",
    };
    const stable = { version: "0.2.0" };
    const mutations: RevisionMutation[] = [
      { method: "PUT", url: "/api/device-release-overrides", payload: releaseOverride, storeMethod: "saveDeviceReleaseOverride", args: [releaseOverride, releases, author, "org_test"], status: 200 },
      { method: "PUT", url: "/api/configuration/sources", payload: source, storeMethod: "saveMonitorSource", args: [source, author, "org_test"], status: 200 },
      { method: "DELETE", url: "/api/configuration/sources/src_test", storeMethod: "removeMonitorSource", args: ["src_test", author, "org_test"], status: 200 },
      { method: "PUT", url: "/api/configuration/stations", payload: station, storeMethod: "saveStationPolicy", args: [station, author, "org_test"], status: 200 },
      { method: "PUT", url: "/api/configuration/providers", payload: provider, storeMethod: "saveProviderRegistration", args: [provider, author, "org_test"], status: 200 },
      { method: "DELETE", url: "/api/configuration/providers/prg_github", storeMethod: "removeProviderRegistration", args: ["prg_github", author, "org_test"], status: 200 },
      { method: "PUT", url: "/api/system/repositories/configuration", payload: policy, storeMethod: "saveRepositoryPolicy", args: [expect.objectContaining({ slug: "acme/api" }), author, "org_test"], status: 200 },
      { method: "DELETE", url: "/api/system/repositories/configuration", payload: { slug: "acme/api" }, storeMethod: "removeRepositoryPolicy", args: ["acme/api", author, "org_test"], status: 200 },
      { method: "POST", url: "/api/configuration/revisions/rev_target/rollback", storeMethod: "rollbackRepositoryDesiredState", args: ["rev_target", author, "org_test"], status: 200 },
      { method: "POST", url: "/api/agent-releases/canary", payload: canary, storeMethod: "stageAgentRelease", args: [canary, author, "org_test"], status: 202 },
      { method: "POST", url: "/api/agent-releases/stable", payload: stable, storeMethod: "promoteAgentRelease", args: [stable, author, "org_test"], status: 202 },
    ];

    for (const mutation of mutations) {
      const label = `${mutation.method} ${mutation.url}`;
      const desiredState = { revisionId: "rev_next", configuration: {} };
      const mutate = vi.fn()
        .mockResolvedValueOnce(desiredState)
        .mockRejectedValueOnce(
          new ConfigurationRevisionConflictError("rev_newer"),
        );
      const synchronizeDesiredState = vi.fn(async () => undefined);
      const app = register({ [mutation.storeMethod]: mutate }, {
        synchronizeDesiredState,
        deviceReleases: { list: vi.fn(async () => releases) },
      });
      const request = {
        method: mutation.method,
        url: mutation.url,
        ...(mutation.payload ? { payload: mutation.payload } : {}),
      };

      expect((await app.inject(request)).statusCode, label).toBe(428);
      expect(mutate, label).not.toHaveBeenCalled();

      const saved = await app.inject({
        ...request,
        headers: { "if-match": "\"rev_current\"" },
      });
      expect(saved.statusCode, label).toBe(mutation.status);
      expect(mutate, label).toHaveBeenCalledWith(...mutation.args, "rev_current");
      expect(synchronizeDesiredState, label).toHaveBeenCalledWith(
        desiredState,
        "rev_current",
      );

      const stale = await app.inject({
        ...request,
        headers: { "if-match": "rev_current" },
      });
      expect(stale.statusCode, label).toBe(409);
      expect(stale.json(), label).toMatchObject({
        currentRevisionId: "rev_newer",
      });
    }
  });

  it("publishes a reasoned whole configuration and reports stale edits", async () => {
    const desiredState = {
      contractVersion: 1,
      schemaVersion: 1,
      revisionId: "rev_next",
      authoredAt: "2026-07-24T12:00:01.000Z",
      authoredBy: author,
      auditReason: "Update tenant configuration",
      organizationId: "org_test",
      configuration: {
        repositories: [],
        stations: [],
        monitorSources: [],
        providerRegistrations: [],
        deviceReleaseOverrides: [],
        retention: { detailedDays: 30, highLevelDays: 365 },
        triage: {
          recurrenceWindowMinutes: 1_440,
          nanoClassTier: "nano-class",
          miniClassTier: "mini-class",
          semanticClustering: false,
        },
      },
    };
    const publishRepositoryConfiguration = vi.fn()
      .mockResolvedValueOnce(desiredState)
      .mockRejectedValueOnce(
        new ConfigurationRevisionConflictError("rev_newer"),
      );
    const synchronizeDesiredState = vi.fn(async () => undefined);
    const app = register(
      { publishRepositoryConfiguration },
      { synchronizeDesiredState },
    );

    const payload = {
      expectedRevisionId: "rev_current",
      auditReason: "Update tenant configuration",
      configuration: desiredState.configuration,
    };
    const mismatched = await app.inject({
      method: "PUT",
      url: "/api/configuration",
      payload,
    });
    expect(mismatched.statusCode).toBe(426);

    const headers = {
      "x-faultline-portal-configuration-version": String(
        PORTAL_CONFIGURATION_CONTRACT_VERSION,
      ),
    };
    const published = await app.inject({
      method: "PUT",
      url: "/api/configuration",
      headers,
      payload,
    });
    expect(published.statusCode).toBe(200);
    expect(publishRepositoryConfiguration).toHaveBeenCalledWith(
      payload,
      author,
      "org_test",
    );
    expect(synchronizeDesiredState).toHaveBeenCalledWith(
      desiredState,
      "rev_current",
    );

    const stale = await app.inject({
      method: "PUT",
      url: "/api/configuration",
      headers,
      payload,
    });
    expect(stale.statusCode).toBe(409);
    expect(stale.json()).toMatchObject({
      currentRevisionId: "rev_newer",
    });
  });

  it("queues a repository refresh only for the selected active developer", async () => {
    const desiredState = {
      revisionId: "rev_current",
      organizationId: "org_test",
    };
    const createCommands = vi.fn(async () => []);
    const repositoryCatalogForPortal = vi.fn(async () => ({ items: [] }));
    const app = register({
      listAgents: async () => [
        {
          id: "dev_one",
          organizationId: "org_test",
          type: "developer",
          status: "active",
        },
        {
          id: "dev_two",
          organizationId: "org_test",
          type: "developer",
          status: "active",
        },
        {
          id: "mon_one",
          organizationId: "org_test",
          type: "monitor",
          status: "active",
        },
      ],
      getRepositoryDesiredState: async () => desiredState,
      createCommands,
    }, { repositoryCatalogForPortal });

    const response = await app.inject({
      method: "POST",
      url: "/api/system/repositories/refresh?stationId=dev_one",
      headers: { "idempotency-key": "refresh-test" },
    });

    expect(response.statusCode).toBe(200);
    expect(createCommands).toHaveBeenCalledWith([
      expect.objectContaining({
        target: { kind: "agent", agentId: "dev_one" },
        type: "developer.repositories.refresh",
        policyRevisionId: "rev_current",
      }),
    ]);
    expect(repositoryCatalogForPortal).toHaveBeenCalledOnce();
  });

  it("builds the selected checkout with the target station's path semantics", async () => {
    const desiredState = {
      revisionId: "rev_current",
      authoredAt: "2026-07-24T12:00:00.000Z",
      authoredBy: author,
      organizationId: "org_test",
      configuration: {
        repositories: [{
          slug: "acme/api",
          eligibleStationIds: ["dev_windows"],
          checkoutSelections: [],
        }],
        stations: [{
          stationId: "dev_windows",
          sourceFolders: ["D:\\Source"],
        }],
      },
    };
    const revisedState = {
      ...desiredState,
      revisionId: "rev_checkout",
      configuration: {
        ...desiredState.configuration,
        repositories: [{
          ...desiredState.configuration.repositories[0],
          checkoutSelections: [{
            stationId: "dev_windows",
            path: "D:\\Source\\api",
          }],
        }],
      },
    };
    const setRepositoryCheckoutPath = vi.fn(async () => revisedState);
    const createCommand = vi.fn(async (envelope) => ({
      organizationId: "org_test",
      envelope,
      state: "queued",
      attempts: 0,
      updatedAt: "2026-07-24T12:00:01.000Z",
    }));
    const app = register({
      getRepositoryDesiredState: async () => desiredState,
      listAgents: async () => [{
        id: "dev_windows",
        organizationId: "org_test",
        type: "developer",
        displayName: "Windows station",
        platform: {
          os: "windows",
          architecture: "x64",
          version: "test",
        },
        capabilities: [],
        status: "active",
        enrolledAt: "2026-07-24T11:00:00.000Z",
      }],
      setRepositoryCheckoutPath,
      createCommand,
    });

    const missingPrecondition = await app.inject({
      method: "POST",
      url: "/api/system/repositories/clone",
      payload: {
        stationId: "dev_windows",
        repositorySlug: "acme/api",
        destinationRoot: "D:\\Source",
      },
    });
    expect(missingPrecondition.statusCode).toBe(428);
    expect(setRepositoryCheckoutPath).not.toHaveBeenCalled();

    const response = await app.inject({
      method: "POST",
      url: "/api/system/repositories/clone",
      headers: {
        "idempotency-key": "checkout-route-test",
        "if-match": "rev_current",
      },
      payload: {
        stationId: "dev_windows",
        repositorySlug: "acme/api",
        destinationRoot: "d:/source/",
      },
    });

    expect(response.statusCode).toBe(202);
    expect(setRepositoryCheckoutPath).toHaveBeenCalledWith(
      "acme/api",
      "dev_windows",
      "D:\\Source\\api",
      author,
      "org_test",
      "rev_current",
    );
    expect(createCommand).toHaveBeenCalledWith(expect.objectContaining({
      policyRevisionId: "rev_checkout",
      payload: {
        type: "developer.repository.clone",
        data: {
          stationId: "dev_windows",
          repositorySlug: "acme/api",
          destinationRoot: "d:/source/",
        },
      },
    }));

    desiredState.configuration.repositories[0]!.eligibleStationIds = [
      "dev_other",
    ];
    const unassigned = await app.inject({
      method: "POST",
      url: "/api/system/repositories/clone",
      headers: {
        "idempotency-key": "checkout-route-unassigned",
        "if-match": "rev_current",
      },
      payload: {
        stationId: "dev_windows",
        repositorySlug: "acme/api",
        destinationRoot: "D:\\Source",
      },
    });
    expect(unassigned.statusCode).toBe(409);
    expect(setRepositoryCheckoutPath).toHaveBeenCalledTimes(1);
  });

  it("runs a manual retention sweep only for the authenticated tenant with safe audit context", async () => {
    const runTenantRetentionSweep = vi.fn(async () => ({
      organizationsProcessed: 1,
      queuedArtifactDeletions: 2,
      detailedRecordsPruned: 3,
      highLevelRecordsDeleted: 4,
    }));
    const app = register({ runTenantRetentionSweep }, {
      requestCorrelation: () => "cor_retention-test",
      safeError: () => "safe error",
    });

    const response = await app.inject({
      method: "POST",
      url: "/api/system/retention/sweep",
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      organizationsProcessed: 1,
      queuedArtifactDeletions: 2,
      detailedRecordsPruned: 3,
      highLevelRecordsDeleted: 4,
    });
    expect(runTenantRetentionSweep).toHaveBeenCalledWith(
      "org_test",
      expect.any(Date),
      expect.objectContaining({
        actor: author,
        correlationId: "cor_retention-test",
        traceId: expect.stringMatching(/^trace_/),
      }),
    );
  });
});
