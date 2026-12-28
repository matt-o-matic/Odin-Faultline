// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  IncidentDetail,
  IncidentEmailSibling,
  IncidentEmailSiblingListResponse,
} from "@faultline/contracts";

const mocks = vi.hoisted(() => ({
  fetchIncidentEmailSiblings: vi.fn<() => Promise<IncidentEmailSiblingListResponse>>(),
}));

vi.mock("../../api.js", () => ({
  fetchIncidentEmailSiblings: mocks.fetchIncidentEmailSiblings,
}));

vi.mock("../../system.js", () => ({
  useSystem: () => ({ revisions: { incidents: 0, runs: 0 } }),
}));

import { IncidentEmailSiblings } from "./IncidentEmailSiblings.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const mounted: Array<{ root: Root; container: HTMLDivElement }> = [];

afterEach(async () => {
  for (const { root, container } of mounted.splice(0)) {
    await act(async () => root.unmount());
    container.remove();
  }
  mocks.fetchIncidentEmailSiblings.mockReset();
});

function incident(id: string, title: string, overrides: Partial<IncidentEmailSibling> = {}): IncidentEmailSibling {
  const at = "2026-08-10T00:00:00.000Z";
  return {
    id,
    organizationId: "org_default",
    correlationId: `cor_${id}`,
    traceId: `trace_${id}`,
    fingerprint: id,
    state: "open",
    status: "new",
    severity: "error",
    title,
    error: {
      organizationId: "org_default",
      source: "manual",
      service: "email",
      environment: "email",
      severity: "error",
      message: `${title} for support users`,
      occurredAt: at,
      repository: { slug: "acme/app" },
      attributes: {},
    },
    occurrences: 1,
    firstSeenAt: at,
    lastSeenAt: at,
    timeline: [],
    origin: "email",
    email: {
      intakeId: "email_intake_one",
      issueId: `issue_${id}`,
      accountId: "email_account_one",
      receiptId: "email_receipt_one",
      sender: "reporter@example.com",
      subject: "Three things are broken",
      category: "bug-backend",
      targetId: "acme/app",
      summary: `${title} for support users`,
      rationale: "Reproduced",
      attachmentIds: [],
    },
    combinable: true,
    combinableReason: "This incident can be investigated together with the primary.",
    ...overrides,
  } as IncidentEmailSibling;
}

function detailFor(primary: IncidentEmailSibling): IncidentDetail {
  const { combinable: _combinable, combinableReason: _reason, ...rest } = primary;
  return {
    incident: rest,
    availableRepositories: [],
    manualStart: { allowed: true, code: "eligible", reason: "Eligible." },
    verification: { fullSuiteConfigured: false },
    stationReadiness: [],
  } as IncidentDetail;
}

async function mount(element: React.ReactElement) {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  mounted.push({ root, container });
  await act(async () => root.render(element));
  await act(async () => { await Promise.resolve(); });
  return container;
}

describe("IncidentEmailSiblings", () => {
  it("lists siblings, disables uncombinable ones, and hands the ticked set to the launcher", async () => {
    const primary = incident("inc_one", "Login fails");
    mocks.fetchIncidentEmailSiblings.mockResolvedValue({
      intakeId: "email_intake_one",
      subject: "Three things are broken",
      items: [
        incident("inc_two", "Export times out"),
        incident("inc_three", "Invoice totals wrong"),
        incident("inc_four", "Already running", {
          combinable: false,
          combinableReason: "Investigation job_four is already claimed.",
          investigationId: "job_four",
          investigationState: "claimed",
        }),
      ],
    });
    const onInvestigateTogether = vi.fn();
    const onOpenIncident = vi.fn();
    const container = await mount(
      <IncidentEmailSiblings
        detail={detailFor(primary)}
        canCombine
        onInvestigateTogether={onInvestigateTogether}
        onOpenIncident={onOpenIncident}
      />,
    );

    expect(mocks.fetchIncidentEmailSiblings).toHaveBeenCalledWith("inc_one", { workingMode: "default" });
    expect(container.textContent).toContain("Subject: Three things are broken");
    expect(container.textContent).toContain("Export times out");
    expect(container.textContent).toContain("Already running");
    expect(container.textContent).toContain("Investigation job_four is already claimed.");

    const checkboxes = [...container.querySelectorAll<HTMLInputElement>("input[type=checkbox]")];
    const byLabel = (label: string) =>
      checkboxes.find((input) => input.getAttribute("aria-label") === label)!;
    expect(byLabel("Select Already running").disabled).toBe(true);
    expect(byLabel("Select Export times out").disabled).toBe(false);

    const launch = [...container.querySelectorAll("button")]
      .find((button) => button.textContent?.startsWith("Investigate"))!;
    expect(launch.disabled).toBe(true);

    await act(async () => {
      byLabel("Select Export times out").click();
    });
    await act(async () => {
      byLabel("Select Invoice totals wrong").click();
    });
    expect(container.textContent).toContain("2 selected");
    expect(launch.textContent).toBe("Investigate 3 together");
    expect(launch.disabled).toBe(false);

    await act(async () => {
      launch.click();
    });
    expect(onInvestigateTogether).toHaveBeenCalledWith([
      { incidentId: "inc_two", issueId: "issue_inc_two", title: "Export times out" },
      { incidentId: "inc_three", issueId: "issue_inc_three", title: "Invoice totals wrong" },
    ]);

    await act(async () => {
      byLabel("Select every combinable incident").click();
    });
    expect(container.textContent).toContain("0 selected");

    const open = [...container.querySelectorAll<HTMLButtonElement>("button.text-button")]
      .find((button) => button.textContent === "Export times out")!;
    await act(async () => {
      open.click();
    });
    expect(onOpenIncident).toHaveBeenCalledWith("inc_two");
  });

  it("keeps the list and the selection in place when the drawer re-renders with a fresh detail object", async () => {
    const primary = incident("inc_one", "Login fails");
    mocks.fetchIncidentEmailSiblings.mockResolvedValue({
      intakeId: "email_intake_one",
      subject: "Three things are broken",
      items: [incident("inc_two", "Export times out")],
    });
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    mounted.push({ root, container });
    const render = (detail: IncidentDetail) => act(async () => root.render(
      <IncidentEmailSiblings
        detail={detail}
        canCombine
        onInvestigateTogether={() => undefined}
        onOpenIncident={() => undefined}
      />,
    ));
    await render(detailFor(primary));
    await act(async () => { await Promise.resolve(); });
    const box = container.querySelector<HTMLInputElement>("input[aria-label='Select Export times out']")!;
    await act(async () => { box.click(); });
    expect(container.textContent).toContain("1 selected");

    for (let index = 0; index < 5; index += 1) {
      await render(detailFor({ ...primary, timeline: [], occurrences: index + 2 }));
    }
    expect(mocks.fetchIncidentEmailSiblings).toHaveBeenCalledTimes(1);
    expect(container.textContent).not.toContain("Loading related incidents");
    expect(container.textContent).toContain("1 selected");
    expect(container.querySelector<HTMLInputElement>("input[aria-label='Select Export times out']")!.checked).toBe(true);
  });

  it("shows siblings read-only when the operator cannot promote, and flags a combined incident", async () => {
    const primary = incident("inc_two", "Export times out", {
      combinedInvestigation: {
        jobId: "job_one",
        primaryIncidentId: "inc_one",
        combinedAt: "2026-08-10T00:05:00.000Z",
        combinedBy: "oidc:test:admin",
      },
    });
    mocks.fetchIncidentEmailSiblings.mockResolvedValue({
      intakeId: "email_intake_one",
      subject: "Three things are broken",
      items: [incident("inc_one", "Login fails")],
    });
    const onOpenIncident = vi.fn();
    const container = await mount(
      <IncidentEmailSiblings
        detail={detailFor(primary)}
        canCombine={false}
        onInvestigateTogether={() => undefined}
        onOpenIncident={onOpenIncident}
      />,
    );
    expect(container.querySelectorAll("input[type=checkbox]")).toHaveLength(0);
    expect(container.textContent).toContain("combined into investigation job_one");
    const openPrimary = [...container.querySelectorAll("button")]
      .find((button) => button.textContent === "Open primary incident")!;
    await act(async () => {
      openPrimary.click();
    });
    expect(onOpenIncident).toHaveBeenCalledWith("inc_one");
  });
});
