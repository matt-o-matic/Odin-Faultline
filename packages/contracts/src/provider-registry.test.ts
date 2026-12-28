import { describe, expect, it } from "vitest";
import {
  ProviderBaseUrlSchema,
  ProviderRegistrationInputSchema,
  ProviderRegistrationSchema,
  resolveRegisteredProviderBinding,
} from "./index.js";

describe("provider registry contracts", () => {
  it("accepts only credential-free HTTPS provider origins", () => {
    expect(ProviderBaseUrlSchema.parse("https://github.com/")).toBe(
      "https://github.com",
    );
    for (const value of [
      "http://github.com",
      "https://user:secret@github.com",
      "https://github.com/tenant/path",
      "https://github.com?token=secret",
      "https://github.com#secret",
    ]) {
      expect(() => ProviderBaseUrlSchema.parse(value)).toThrow();
    }
  });

  it("rejects credential-shaped and unknown registration fields", () => {
    expect(() => ProviderRegistrationInputSchema.parse({
      adapterId: "github",
      label: "GitHub",
      token: "must-never-enter-the-broker",
    })).toThrow();
    expect(() => ProviderRegistrationInputSchema.parse({
      adapterId: "jira",
      label: "Jira",
    })).toThrow(/HTTPS site origin/i);
  });

  it("resolves GitHub and Jira bindings from central registrations", () => {
    const registrations = [
      registration({
        id: "prg_github",
        adapterId: "github",
        label: "Acme GitHub",
        baseUrl: "https://github.com",
        organizationOrProject: "acme",
      }),
      registration({
        id: "prg_jira",
        adapterId: "jira",
        label: "Acme Jira",
        baseUrl: "https://acme.atlassian.net",
        organizationOrProject: "OPS",
      }),
    ];
    expect(resolveRegisteredProviderBinding(
      registrations,
      { adapterId: "github", registrationId: "prg_github" },
      "scm",
      "acme/payments",
    )).toEqual({
      adapterId: "github",
      registrationId: "prg_github",
      baseUrl: "https://github.com",
    });
    expect(resolveRegisteredProviderBinding(
      registrations,
      { adapterId: "jira", registrationId: "prg_jira", closeStatus: "Released" },
      "tracker",
      "acme/payments",
    )).toEqual({
      adapterId: "jira",
      registrationId: "prg_jira",
      baseUrl: "https://acme.atlassian.net",
      projectKey: "OPS",
      closeStatus: "Released",
    });
    const azure = registration({
      id: "prg_azure",
      adapterId: "azure-devops",
      label: "Acme Azure DevOps",
      baseUrl: "https://dev.azure.com",
      organizationOrProject: "acme",
    });
    expect(resolveRegisteredProviderBinding(
      [azure],
      { adapterId: "azure-devops", registrationId: azure.id, projectKey: "Payments" },
      "tracker",
      "acme/payments",
    )).toEqual({
      adapterId: "azure-devops",
      registrationId: azure.id,
      baseUrl: "https://dev.azure.com",
      projectKey: "Payments",
    });
  });

  it("fails closed on host, scope, role, and availability mismatches", () => {
    const github = registration({
      id: "prg_github",
      adapterId: "github",
      label: "Acme GitHub",
      baseUrl: "https://github.com",
      organizationOrProject: "acme",
    });
    expect(() => resolveRegisteredProviderBinding(
      [github],
      {
        adapterId: "github",
        registrationId: github.id,
        baseUrl: "https://enterprise.example",
      },
      "scm",
      "acme/payments",
    )).toThrow(/cannot override/i);
    expect(() => resolveRegisteredProviderBinding(
      [github],
      { adapterId: "github", registrationId: github.id },
      "scm",
      "other/payments",
    )).toThrow(/outside provider scope/i);
    expect(() => resolveRegisteredProviderBinding(
      [registration({
        id: "prg_jira",
        adapterId: "jira",
        label: "Jira",
        baseUrl: "https://acme.atlassian.net",
      })],
      { adapterId: "jira", registrationId: "prg_jira", projectKey: "OPS" },
      "scm",
      "acme/payments",
    )).toThrow(/required scm capabilities/i);
    expect(() => resolveRegisteredProviderBinding(
      [{ ...github, enabled: false }],
      { adapterId: "github", registrationId: github.id },
      "tracker",
      "acme/payments",
    )).toThrow(/unavailable/i);
  });
});

function registration(
  input: {
    id: string;
    adapterId: "github" | "jira" | "azure-devops";
    label: string;
    baseUrl?: string;
    organizationOrProject?: string;
  },
) {
  return ProviderRegistrationSchema.parse({
    organizationId: "org_test",
    enabled: true,
    createdAt: "2026-07-24T00:00:00.000Z",
    updatedAt: "2026-07-24T00:00:00.000Z",
    ...input,
  });
}
