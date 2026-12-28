import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { ProviderRegistrationInput } from "@faultline/contracts";
import { BrokerStore } from "./store.js";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map(
    (directory) => rm(directory, { recursive: true, force: true }),
  ));
});

describe("broker provider registry", () => {
  it("persists tenant-scoped dual bindings and audits lifecycle changes", async () => {
    const fixture = await temporaryStore();
    const githubState = await fixture.store.saveProviderRegistration({
      adapterId: "github",
      label: "Acme GitHub",
      baseUrl: "https://github.com/",
      organizationOrProject: "acme",
      enabled: true,
    }, "oidc:acme:admin", "org_acme");
    const github = githubState.configuration.providerRegistrations[0]!;
    const jiraState = await fixture.store.saveProviderRegistration({
      adapterId: "jira",
      label: "Acme Jira",
      baseUrl: "https://acme.atlassian.net",
      organizationOrProject: "OPS",
      enabled: true,
    }, "oidc:acme:admin", "org_acme");
    const jira = jiraState.configuration.providerRegistrations.find(
      (registration) => registration.adapterId === "jira",
    )!;

    const bound = await fixture.store.saveRepositoryPolicy({
      slug: "acme/payments",
      scm: {
        adapterId: "github",
        registrationId: github.id,
        baseUrl: "https://github.com",
      },
      tracker: {
        adapterId: "jira",
        registrationId: jira.id,
      },
    }, "oidc:acme:admin", "org_acme");
    expect(bound.configuration.repositories[0]).toMatchObject({
      slug: "acme/payments",
      scm: {
        adapterId: "github",
        registrationId: github.id,
      },
      tracker: {
        adapterId: "jira",
        registrationId: jira.id,
        projectKey: "OPS",
      },
    });
    expect(bound.configuration.repositories[0]?.scm.baseUrl).toBeUndefined();
    expect(bound.configuration.repositories[0]?.tracker.baseUrl)
      .toBeUndefined();

    const disabled = await fixture.store.saveProviderRegistration({
      id: jira.id,
      adapterId: "jira",
      label: jira.label,
      baseUrl: jira.baseUrl,
      organizationOrProject: jira.organizationOrProject,
      enabled: false,
    }, "oidc:acme:admin", "org_acme");
    expect(disabled.configuration.providerRegistrations.find(
      (registration) => registration.id === jira.id,
    )?.enabled).toBe(false);
    await expect(fixture.store.saveRepositoryPolicy({
      slug: "acme/other",
      scm: { adapterId: "github", registrationId: github.id },
      tracker: { adapterId: "jira", registrationId: jira.id },
    }, "oidc:acme:admin", "org_acme")).rejects.toThrow(/unavailable/i);
    await expect(fixture.store.removeProviderRegistration(
      jira.id,
      "oidc:acme:admin",
      "org_acme",
    )).rejects.toThrow(/still referenced/i);

    const restarted = new BrokerStore(fixture.path);
    await restarted.initialize();
    expect((await restarted.getRepositoryDesiredState("org_acme"))
      .configuration.repositories[0]?.tracker.registrationId).toBe(jira.id);
    expect((await restarted.getRepositoryDesiredState("org_other"))
      .configuration.providerRegistrations).toEqual([]);
    const actions = (await restarted.listAudits("org_acme")).map(
      (audit) => audit.action,
    );
    expect(actions).toEqual(expect.arrayContaining([
      "provider-registration.create",
      "provider-registration.disable",
      "repository-policy.save",
    ]));
  });

  it("rejects credentials, unavailable adapters, cross-tenant edits, and scope escalation", async () => {
    const { store } = await temporaryStore();
    await expect(store.saveProviderRegistration({
      adapterId: "github",
      label: "Unsafe",
      token: "must-not-be-stored",
    } as unknown as ProviderRegistrationInput, "oidc:admin", "org_alpha"))
      .rejects.toThrow();
    await expect(store.saveProviderRegistration({
      adapterId: "bitbucket",
      label: "Deferred",
      baseUrl: "https://bitbucket.org",
      enabled: true,
    }, "oidc:admin", "org_alpha")).rejects.toThrow(/not bundled/i);

    const state = await store.saveProviderRegistration({
      adapterId: "github",
      label: "Alpha GitHub",
      baseUrl: "https://github.com",
      organizationOrProject: "alpha",
      enabled: true,
    }, "oidc:alpha:admin", "org_alpha");
    const github = state.configuration.providerRegistrations[0]!;
    await expect(store.saveProviderRegistration({
      id: github.id,
      adapterId: "github",
      label: "Copied identity",
      enabled: true,
    }, "oidc:beta:admin", "org_beta")).rejects.toThrow(/this tenant/i);
    await expect(store.saveRepositoryPolicy({
      slug: "other/payments",
      scm: { adapterId: "github", registrationId: github.id },
      tracker: { adapterId: "github", registrationId: github.id },
    }, "oidc:alpha:admin", "org_alpha")).rejects.toThrow(
      /outside provider scope/i,
    );
    await expect(store.saveRepositoryPolicy({
      slug: "alpha/payments",
      scm: { adapterId: "jira", registrationId: github.id },
      tracker: { adapterId: "github", registrationId: github.id },
    }, "oidc:alpha:admin", "org_alpha")).rejects.toThrow(/unavailable/i);
  });
});

async function temporaryStore(): Promise<{
  store: BrokerStore;
  path: string;
}> {
  const directory = await mkdtemp(join(tmpdir(), "faultline-provider-registry-"));
  temporaryDirectories.push(directory);
  const path = join(directory, "store.json");
  const store = new BrokerStore(path);
  await store.initialize();
  return { store, path };
}
