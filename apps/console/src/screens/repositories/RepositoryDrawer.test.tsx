// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { RepositoryDrawer } from "./RepositoryDrawer.js";
import { ProviderRegistrationSchema, RepositoryPolicySchema, StationPolicySchema } from "@faultline/contracts";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const { saveRepositoryConfiguration } = vi.hoisted(() => ({
  saveRepositoryConfiguration: vi.fn(async (policy: any) => ({
    revisionId: "rev_saved",
    authoredAt: "2026-08-12T02:00:00.000Z",
    authoredBy: "portal:test",
    configuration: { repositories: [policy] },
  })),
}));

vi.mock("../../api.js", () => ({
  removeRepositoryConfiguration: vi.fn(),
  saveRepositoryConfiguration,
}));

// The overview and Runs tab load live data; these tests cover the editable tabs.
vi.mock("./RepositoryOverview.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("./RepositoryOverview.js")>(),
  RepositoryOverview: () => null,
}));

let unmount: (() => void) | undefined;

afterEach(() => {
  unmount?.();
  unmount = undefined;
  document.body.innerHTML = "";
  saveRepositoryConfiguration.mockClear();
});

describe("repository enrollment drawer", () => {
  it.each([true, false])("persists and reloads the publication choice from approval=%s", async (approvalRequired) => {
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    unmount = () => act(() => root.unmount());
    const registration = ProviderRegistrationSchema.parse({ id: "prg_github", organizationId: "org_test",
      adapterId: "github", label: "GitHub", enabled: true,
      createdAt: "2026-09-19T12:00:00Z", updatedAt: "2026-09-19T12:00:00Z" });
    let policy = RepositoryPolicySchema.parse({ slug: "example/app", scm: { adapterId: "github", registrationId: registration.id },
      tracker: { adapterId: "github", registrationId: registration.id },
      publication: { mode: "live", changeRequestApprovalRequired: approvalRequired } });
    const render = async () => act(async () => root.render(<MemoryRouter><RepositoryDrawer
      repository={{ slug: policy.slug, description: "Example", isPrivate: true, url: "https://github.com/example/app",
        defaultBranch: "main", pushedAt: "2026-09-19T12:00:00Z", viewerPermission: "ADMIN" }}
      policy={policy} policies={[policy]} processes={[]} providerRegistrations={[registration]}
      stations={[]} stationStatuses={[]} monitorSources={[]} selectedStationId="" expectedRevisionId="rev_test"
      onClose={() => undefined} onChooseClone={() => undefined} onSelectStation={() => undefined}
      onSaved={() => undefined} onRemoved={() => undefined}
    /></MemoryRouter>));
    await render();
    const button = (text: string) => [...container.querySelectorAll("button")].find((node) => node.textContent === text)!;
    await act(async () => button("Publication").click());
    const select = () => [...container.querySelectorAll("select")].find((node) => node.parentElement?.textContent?.includes("Pull request creation"))!;
    expect(select().value).toBe(approvalRequired ? "approval" : "automatic");
    await act(async () => {
      select().value = approvalRequired ? "automatic" : "approval";
      select().dispatchEvent(new Event("change", { bubbles: true }));
    });
    await act(async () => button("Save repository").click());
    expect(saveRepositoryConfiguration).toHaveBeenCalledWith(expect.objectContaining({
      publication: expect.objectContaining({ mode: "live", changeRequestApprovalRequired: !approvalRequired }),
    }), "rev_test");
    policy = RepositoryPolicySchema.parse(saveRepositoryConfiguration.mock.calls[0]![0]);
    await render();
    expect(select().value).toBe(approvalRequired ? "automatic" : "approval");
  });

  it("enrolls a repository for the selected station in dry-run with its tracker registration", async () => {
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    const onSaved = vi.fn();
    await act(async () => root.render(<MemoryRouter><RepositoryDrawer
      repository={{
        slug: "example/app",
        description: "Example application",
        isPrivate: true,
        url: "https://github.com/example/app",
        defaultBranch: "main",
        pushedAt: "2026-08-11T12:00:00.000Z",
        viewerPermission: "ADMIN",
      }}
      policies={[]}
      processes={[]}
      providerRegistrations={[{
        id: "prg_github",
        organizationId: "org_test",
        adapterId: "github",
        label: "GitHub",
        baseUrl: "https://github.com",
        enabled: true,
        createdAt: "2026-08-11T12:00:00.000Z",
        updatedAt: "2026-08-11T12:00:00.000Z",
      }] as any}
      stations={[]}
      stationStatuses={[{
        id: "dev_mac",
        label: "MacBook Developer",
        connected: true,
        sourceFolders: ["/Users/test/source"],
        checkouts: [],
        providerAuthentication: [],
      }] as any}
      monitorSources={[]}
      selectedStationId="dev_mac"
      expectedRevisionId="rev_current"
      onClose={() => undefined}
      onChooseClone={() => undefined}
      onSelectStation={() => undefined}
      onSaved={onSaved}
      onRemoved={() => undefined}
    /></MemoryRouter>));
    unmount = () => act(() => root.unmount());

    const enroll = [...document.body.querySelectorAll<HTMLButtonElement>("button")]
      .find((button) => button.textContent?.includes("Assign repository"));
    expect(enroll?.disabled).toBe(false);
    await act(async () => enroll!.click());
    expect(saveRepositoryConfiguration).toHaveBeenCalledWith(
      expect.objectContaining({
        slug: "example/app",
        eligibleStationIds: ["dev_mac"],
        publication: expect.objectContaining({ mode: "dry-run", changeRequestApprovalRequired: false }),
        tracker: expect.objectContaining({
          adapterId: "github",
          registrationId: "prg_github",
        }),
      }),
      "rev_current",
    );
    expect(onSaved).toHaveBeenCalledTimes(1);
  });

  it("lists only Developer devices, links each inline, and keeps edits across catalog reloads", async () => {
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    unmount = () => act(() => root.unmount());
    const registration = ProviderRegistrationSchema.parse({ id: "prg_github", organizationId: "org_test",
      adapterId: "github", label: "GitHub", enabled: true,
      createdAt: "2026-09-19T12:00:00Z", updatedAt: "2026-09-19T12:00:00Z" });
    const policy = RepositoryPolicySchema.parse({ slug: "example/app", eligibleStationIds: ["dev_mac"],
      scm: { adapterId: "github", registrationId: registration.id },
      tracker: { adapterId: "github", registrationId: registration.id } });
    const stations = [
      StationPolicySchema.parse({ stationId: "dev_mac", displayName: "MacBook Developer" }),
      StationPolicySchema.parse({ stationId: "mon_web", displayName: "Intake web" }),
    ];
    // Every catalog reload hands the drawer fresh, equal objects.
    const render = async () => act(async () => root.render(<MemoryRouter><RepositoryDrawer
      repository={{ slug: policy.slug, description: "Example", isPrivate: true, url: "https://github.com/example/app",
        defaultBranch: "main", pushedAt: "2026-09-19T12:00:00Z", viewerPermission: "ADMIN" }}
      policy={structuredClone(policy)} policies={[structuredClone(policy)]} processes={[]}
      providerRegistrations={[structuredClone(registration)]} stations={structuredClone(stations)}
      stationStatuses={[{ id: "dev_mac", label: "MacBook Developer", connected: true, sourceFolders: [],
        checkouts: [], providerAuthentication: [] }]}
      monitorSources={[]} selectedStationId="dev_mac" expectedRevisionId="rev_test"
      onClose={() => undefined} onChooseClone={() => undefined} onSelectStation={() => undefined}
      onSaved={() => undefined} onRemoved={() => undefined}
    /></MemoryRouter>));
    await render();
    const button = (text: string) => [...container.querySelectorAll("button")].find((node) => node.textContent === text)!;
    await act(async () => button("Devices").click());
    const choices = [...container.querySelectorAll(".binding-choice strong")].map((node) => node.textContent);
    expect(choices).toEqual(["MacBook Developer"]);
    const link = container.querySelector<HTMLAnchorElement>(".binding-choice a.device-open-link");
    expect(link?.getAttribute("aria-label")).toBe("Open MacBook Developer in Devices");
    expect(link?.getAttribute("href")).toBe("/devices?endpoint=dev_mac");

    await act(async () => button("Publication").click());
    const branch = () => [...container.querySelectorAll("input")].find((node) => node.parentElement?.textContent?.includes("Default branch"))!;
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
      setter.call(branch(), "release");
      branch().dispatchEvent(new Event("input", { bubbles: true }));
    });
    await render();
    expect(branch().value).toBe("release");
  });
});
