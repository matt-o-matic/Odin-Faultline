// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AzureDevOpsSettings } from "./AzureDevOpsSettings.js";

const apiMocks = vi.hoisted(() => ({
  fetchAzureDevOpsMetadata: vi.fn(),
  testAzureDevOpsConnection: vi.fn(),
}));

vi.mock("../../api-azure-devops.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../../api-azure-devops.js")>(),
  ...apiMocks,
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

afterEach(() => {
  document.body.innerHTML = "";
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

describe("Azure DevOps filter metadata", () => {
  it("offers users, work item types, and statuses reported by the selected monitor", async () => {
    vi.stubGlobal("ResizeObserver", class {
      observe(): void {}
      disconnect(): void {}
    });
    apiMocks.fetchAzureDevOpsMetadata.mockResolvedValue({
      users: [{ displayName: "Ada Lovelace", identity: "ada@example.com" }],
      projects: [{
        project: "Payments",
        workItemTypes: [{ name: "Bug", states: ["New", "Active"] }],
      }],
    });
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    act(() => root.render(<AzureDevOpsSettings
      value={{
        revisionId: "rev_current",
        accounts: [{
          id: "azure_devops_account_primary",
          label: "Example",
          organization: "example-dev",
          credentialId: "azure_devops_credential_primary",
          providerRegistrationId: "prg_azure_primary",
          enabled: true,
        }],
        sources: [{
          id: "azure_devops_source_payments",
          label: "Payments",
          accountId: "azure_devops_account_primary",
          project: "Payments",
          filterIds: ["azure_devops_filter_payments"],
          outboundWorkItemType: "Bug",
          stateMapping: { open: "New", active: "Active", blocked: "Active", closed: "Closed" },
          pollIntervalSeconds: 60,
          enabled: true,
        }],
        filters: [{
          id: "azure_devops_filter_payments",
          label: "Payments",
          enabled: true,
          environment: "production",
          workItemTypes: [],
          states: [],
          assignees: [],
          tags: ["faultline"],
          target: { kind: "repository", repositorySlug: "acme/payments" },
        }],
        repositories: [],
        states: [],
        credentials: [],
        intakes: [],
      }}
      onSaved={vi.fn()}
      onError={vi.fn()}
      onBusy={vi.fn()}
    />));
    const filtersTab = [...container.querySelectorAll<HTMLButtonElement>("button")]
      .find((button) => button.textContent === "Routing filters");
    act(() => filtersTab?.click());
    const edit = [...container.querySelectorAll<HTMLButtonElement>(".email-settings-panel:not([hidden]) button")]
      .find((button) => button.textContent?.includes("Edit"));
    await act(async () => {
      edit?.click();
      await Promise.resolve();
    });

    expect(apiMocks.fetchAzureDevOpsMetadata).toHaveBeenCalledWith({
      organization: "example-dev",
      credentialId: "azure_devops_credential_primary",
      projects: ["Payments"],
      includeUsers: true,
    });
    expect(document.querySelector("#azure-assignees")?.textContent).toContain("Ada Lovelace · ada@example.com");
    expect(document.querySelector("#azure-work-item-types")?.textContent).toContain("Bug");
    expect(document.querySelector("#azure-statuses")?.textContent).toContain("Active");
    const environment = [...document.querySelectorAll<HTMLLabelElement>("label")]
      .find((label) => label.textContent?.startsWith("Environment"))
      ?.querySelector<HTMLSelectElement>("select");
    expect(environment?.value).toBe("production");

    act(() => root.unmount());
  });
});

describe("Azure DevOps account credentials", () => {
  it("marks a stored PAT as write-only replacement input", () => {
    vi.stubGlobal("ResizeObserver", class {
      observe(): void {}
      disconnect(): void {}
    });
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    act(() => root.render(<AzureDevOpsSettings
      value={{
        revisionId: "rev_current",
        accounts: [{
          id: "azure_devops_account_primary",
          label: "Example",
          organization: "example-dev",
          credentialId: "azure_devops_credential_primary",
          providerRegistrationId: "prg_azure_primary",
          enabled: true,
        }],
        sources: [],
        filters: [],
        repositories: [],
        states: [],
        credentials: [{
          organizationId: "org_test",
          id: "azure_devops_credential_primary",
          accountId: "azure_devops_account_primary",
          createdAt: "2026-08-13T00:00:00.000Z",
          updatedAt: "2026-08-13T00:00:00.000Z",
        }],
        intakes: [],
      }}
      onSaved={vi.fn()}
      onError={vi.fn()}
      onBusy={vi.fn()}
    />));
    const edit = [...container.querySelectorAll<HTMLButtonElement>("button")]
      .find((button) => button.textContent?.includes("Edit"));
    act(() => edit?.click());

    const input = document.querySelector<HTMLInputElement>('[aria-label="Personal access token"]');
    const marker = document.querySelector<HTMLElement>('[aria-label="A personal access token is stored"]');
    expect(input?.value).toBe("");
    expect(input?.required).toBe(false);
    expect(marker?.textContent).toBe("*");
    act(() => marker?.focus());
    expect(document.body.querySelector(".portal-tooltip")?.textContent)
      .toContain("Enter a new token only to replace it");

    act(() => root.unmount());
  });
});
