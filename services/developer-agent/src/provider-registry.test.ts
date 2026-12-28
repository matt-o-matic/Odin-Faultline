import { describe, expect, it } from "vitest";
import {
  ProviderRegistrationSchema,
  RepositoryConfigurationSchema,
  type ProviderAdapter,
  type ProviderBinding,
  type ProviderCapability,
} from "@faultline/contracts";
import {
  observeProviderRegistrations,
  resolveStationRepositoryPolicies,
} from "./provider-registry.js";

describe("developer-station provider registry", () => {
  it("reports authentication and capabilities per safe registration identity", async () => {
    const github = registration(
      "prg_github",
      "github",
      "https://github.com",
      "acme",
    );
    const jira = registration(
      "prg_jira",
      "jira",
      "https://acme.atlassian.net",
      "OPS",
    );
    const disabled = {
      ...registration(
        "prg_disabled",
        "github",
        "https://github.com",
        "other",
      ),
      enabled: false,
    };
    const githubAdapter = new ProbeProvider("github", [
      "repository-resolution",
      "checkout-materialization",
      "duplicate-search",
      "issue-operations",
      "change-publication",
      "reference-status",
      "authentication-probe",
    ]);
    const jiraAdapter = new ProbeProvider("jira", [
      "duplicate-search",
      "issue-operations",
      "reference-status",
      "authentication-probe",
    ]);

    const observed = await observeProviderRegistrations(
      [github, jira, disabled],
      [githubAdapter, jiraAdapter],
    );

    expect(observed).toEqual([
      expect.objectContaining({
        registrationId: github.id,
        adapterId: "github",
        authenticated: true,
      }),
      expect.objectContaining({
        registrationId: jira.id,
        adapterId: "jira",
        authenticated: true,
      }),
      expect.objectContaining({
        registrationId: disabled.id,
        authenticated: false,
        detail: "Disabled by broker desired state.",
      }),
    ]);
    expect(githubAdapter.bindings).toEqual([{
      adapterId: "github",
      registrationId: github.id,
      baseUrl: "https://github.com",
    }]);
    expect(jiraAdapter.bindings).toEqual([{
      adapterId: "jira",
      registrationId: jira.id,
      baseUrl: "https://acme.atlassian.net",
      projectKey: "OPS",
    }]);
  });

  it("resolves a mixed GitHub-SCM/Jira-tracker policy without credentials", () => {
    const github = registration(
      "prg_github",
      "github",
      "https://github.com",
      "acme",
    );
    const jira = registration(
      "prg_jira",
      "jira",
      "https://acme.atlassian.net",
      "OPS",
    );
    const configuration = RepositoryConfigurationSchema.parse({
      providerRegistrations: [github, jira],
      repositories: [{
        slug: "acme/payments",
        scm: { adapterId: "github", registrationId: github.id },
        tracker: { adapterId: "jira", registrationId: jira.id },
      }],
    });

    expect(resolveStationRepositoryPolicies(
      configuration,
      "org_test",
    )[0]).toMatchObject({
      slug: "acme/payments",
      scm: {
        adapterId: "github",
        registrationId: github.id,
        baseUrl: "https://github.com",
      },
      tracker: {
        adapterId: "jira",
        registrationId: jira.id,
        baseUrl: "https://acme.atlassian.net",
        projectKey: "OPS",
      },
    });
    expect(JSON.stringify(configuration)).not.toMatch(
      /token|password|credential/i,
    );
  });

  it("rejects cross-tenant registration projection and omits disabled bindings", () => {
    const github = registration(
      "prg_github",
      "github",
      "https://github.com",
      "acme",
    );
    const configuration = RepositoryConfigurationSchema.parse({
      providerRegistrations: [github],
      repositories: [{
        slug: "acme/payments",
        scm: { adapterId: "github", registrationId: github.id },
        tracker: { adapterId: "github", registrationId: github.id },
      }],
    });
    expect(() => resolveStationRepositoryPolicies(
      configuration,
      "org_other",
    )).toThrow(/another tenant/i);
    expect(resolveStationRepositoryPolicies(
      {
        ...configuration,
        providerRegistrations: [{ ...github, enabled: false }],
      },
      "org_test",
    )).toEqual([]);
  });

  it("rejects registration-less compatibility policies at the station edge", () => {
    const configuration = RepositoryConfigurationSchema.parse({
      repositories: [{
        slug: "acme/legacy",
      }],
    });

    expect(() => resolveStationRepositoryPolicies(
      configuration,
      "org_test",
    )).toThrow(/unknown provider registration/i);
  });
});

class ProbeProvider implements ProviderAdapter {
  readonly capabilities: ReadonlySet<ProviderCapability>;
  readonly bindings: Array<ProviderBinding | undefined> = [];

  constructor(
    readonly id: "github" | "jira",
    capabilities: ProviderCapability[],
  ) {
    this.capabilities = new Set(capabilities);
  }

  async probeAuthentication(binding?: ProviderBinding) {
    this.bindings.push(binding);
    return {
      authenticated: true,
      accountLabel: `${this.id}-account`,
      detail: `Connected to ${this.id}.`,
    };
  }

  async resolveRepository(): Promise<never> {
    throw new Error("Not used.");
  }

  async materializeCheckout(): Promise<never> {
    throw new Error("Not used.");
  }

  async searchDuplicates(): Promise<{ outcome: "none" }> {
    return { outcome: "none" };
  }

  async findOperationReference() {
    return undefined;
  }

  async getReferenceStatus() {
    return undefined;
  }

  async createIssue(): Promise<never> {
    throw new Error("Not used.");
  }

  async publishChange(): Promise<never> {
    throw new Error("Not used.");
  }

  async auditWrites() {
    return {
      passed: true,
      unexplainedCommits: [],
      unexplainedReferences: [],
      checkedAt: new Date().toISOString(),
    };
  }
}

function registration(
  id: string,
  adapterId: "github" | "jira",
  baseUrl: string,
  organizationOrProject: string,
) {
  return ProviderRegistrationSchema.parse({
    id,
    organizationId: "org_test",
    adapterId,
    label: id,
    baseUrl,
    organizationOrProject,
    enabled: true,
    createdAt: "2026-07-24T00:00:00.000Z",
    updatedAt: "2026-07-24T00:00:00.000Z",
  });
}
