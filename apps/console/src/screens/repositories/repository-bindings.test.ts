import { RepositoryConfigurationSchema } from "@faultline/contracts";
import { describe, expect, it } from "vitest";
import {
  isAssignedToStation,
  repositoryBindingCount,
} from "./repository-bindings.js";

describe("repository list presentation", () => {
  it("uses the selected station assignment instead of tenant enrollment", () => {
    const policy = RepositoryConfigurationSchema.parse({
      repositories: [{
        slug: "example/app",
        eligibleStationIds: ["dev_mac"],
      }],
    }).repositories[0];

    expect(isAssignedToStation(policy, "dev_mac")).toBe(true);
    expect(isAssignedToStation(policy, "dev_linux")).toBe(false);
  });

  it("counts monitor, email, and Azure DevOps routes as bindings", () => {
    const configuration = RepositoryConfigurationSchema.parse({
      monitorSources: [{
        id: "src_logs",
        label: "Logs",
        adapterId: "systemd-journal",
        environment: "production",
        repositorySlug: "example/app",
        monitorAgentIds: ["mon_logs"],
      }],
      emailIngestion: {
        accounts: [{
          id: "email_account_main",
          label: "Support",
          adapterId: "gmail",
          mailbox: "support@example.com",
          filterIds: ["email_filter_app"],
        }],
        filters: [{
          id: "email_filter_app",
          label: "App email",
          senderPatterns: ["*@example.com"],
          recipientPatterns: [],
          target: { kind: "repository", repositorySlug: "example/app" },
        }],
      },
      azureDevOpsIngestion: {
        accounts: [{
          id: "azure_devops_account_main",
          label: "DevOps",
          organization: "example",
          providerRegistrationId: "prg_azure",
        }],
        sources: [{
          id: "azure_devops_source_app",
          label: "App project",
          accountId: "azure_devops_account_main",
          project: "App",
          filterIds: ["azure_devops_filter_app"],
        }],
        filters: [{
          id: "azure_devops_filter_app",
          label: "App work",
          tags: ["faultline"],
          workItemTypes: [],
          states: [],
          assignees: [],
          target: { kind: "repository", repositorySlug: "example/app" },
        }],
      },
    });

    expect(repositoryBindingCount(configuration, "example/app")).toBe(3);
  });
});
