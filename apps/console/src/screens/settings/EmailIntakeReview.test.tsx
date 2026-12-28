// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { EmailIntakeReview } from "./EmailIntakeReview.js";
import * as intakeApi from "../../api-email-intake-review.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const detail = {
  intake: {
    id: "email_intake_review",
    organizationId: "org_alpha",
    receiptId: "email_receipt_review",
    accountId: "email_account_review",
    sender: "reporter@example.com",
    recipients: ["support@example.com"],
    recipientRole: "to",
    subject: "Two separate failures",
    normalizedBody: "The dashboard is blank. Exports also time out.",
    authoredContribution: "The dashboard is blank. Exports also time out.",
    disposition: "actionable",
    status: "pending",
    issues: [
      { id: "email_issue_dashboard", category: "bug-frontend", confidence: 0.96, rationale: "Distinct blank UI", title: "Dashboard is blank", summary: "The dashboard renders no content.", targetId: "acme/app", sourceSpans: [{ start: 0, end: 23 }], attachments: [] },
      { id: "email_issue_export", category: "bug-backend", confidence: 0.93, rationale: "Distinct export timeout", title: "Export times out", summary: "The export operation does not complete.", targetId: "acme/app", sourceSpans: [{ start: 24, end: 46 }], attachments: [] },
    ],
    issueIds: ["email_issue_dashboard", "email_issue_export"],
    issueIncidentIds: {},
    incidentIds: [],
    attachmentIds: [],
    filterAssessment: { revisionId: "revision_one", evaluatedAt: "2026-08-11T12:00:00.000Z", matches: [{ filterId: "email_filter_review", label: "Support", targetId: "acme/app", repositorySlug: "acme/app" }] },
    classificationModel: "gpt-5.6-luna",
    classificationRationale: "The message describes two distinct product failures.",
    receivedAt: "2026-08-10T09:30:00.000Z",
    createdAt: "2026-08-11T12:00:00.000Z",
    updatedAt: "2026-08-11T12:00:00.000Z",
    processingAttempts: 1,
  },
  attachments: [],
};

vi.mock("../../api.js", () => ({ fetchEmailIntakeDetail: vi.fn(async () => detail) }));
vi.mock("../../api-email-intake-review.js", () => ({
  fetchEmailIntakeReview: vi.fn(async () => []),
  watchEmailReprocessJob: vi.fn(),
  watchEmailReclassification: vi.fn(() => () => undefined),
  reclassifyEmailIntake: vi.fn(),
  rerunEmailIntakeFilters: vi.fn(),
  setEmailAttachmentRelevance: vi.fn(),
  startEmailReprocess: vi.fn(),
  createEmailIntakeIncidents: vi.fn(),
}));

beforeAll(() => vi.stubGlobal("ResizeObserver", class {
  observe() {}
  unobserve() {}
  disconnect() {}
}));

afterAll(() => vi.unstubAllGlobals());

let unmount: (() => void) | undefined;
afterEach(() => {
  unmount?.();
  unmount = undefined;
  document.body.innerHTML = "";
});

describe("email intake review", () => {
  it("does not mislabel first seen as received for legacy intake records", async () => {
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    await act(async () => root.render(<EmailIntakeReview
      accounts={[]}
      repositories={[]}
      intakes={[{ id: "email_intake_legacy", accountId: "email_account_review", sender: "reporter@example.com", subject: "Legacy message", recipientRole: "to", disposition: "actionable", status: "pending", firstSeenAt: "2026-08-11T12:00:00.000Z", updatedAt: "2026-08-11T12:00:00.000Z", issueCount: 1, attachmentCount: 0, incidentIds: [], targets: [] }]}
      onIntakesChanged={() => undefined}
    />));
    unmount = () => act(() => root.unmount());

    expect(container.textContent).toContain("ReceivedUnknown");
    expect(container.textContent).toContain("First seen");
  });

  it("uses 24 hours and 50 messages as editable reprocess defaults", async () => {
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    await act(async () => root.render(<EmailIntakeReview
      accounts={[{ id: "email_account_review", label: "Support", enabled: true, adapterId: "gmail", mailbox: "support@example.com", labelId: "INBOX", filterIds: [], pollIntervalSeconds: 60 }]}
      repositories={[]}
      intakes={[]}
      onIntakesChanged={() => undefined}
    />));
    unmount = () => act(() => root.unmount());

    const reprocessButton = [...container.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent?.includes("Reprocess email"));
    await act(async () => reprocessButton!.click());
    const lookback = [...document.body.querySelectorAll<HTMLInputElement>('input[type="radio"]')].find((input) => input.parentElement?.textContent?.includes("Look back"));
    await act(async () => lookback!.click());

    const maximum = document.body.querySelector<HTMLInputElement>("#email-reprocess-maximum");
    const start = document.body.querySelector<HTMLInputElement>('input[type="datetime-local"]');
    expect(maximum?.value).toBe("50");
    expect(maximum?.hasAttribute("max")).toBe(false);
    expect(start?.hasAttribute("min")).toBe(false);
    expect(Math.abs((Date.now() - new Date(start!.value).valueOf()) - 24 * 60 * 60 * 1_000)).toBeLessThan(2 * 60 * 1_000);
  });

  it("selects enabled mailboxes loaded before the dialog opens", async () => {
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    const render = (accounts: Parameters<typeof EmailIntakeReview>[0]["accounts"]) => root.render(<EmailIntakeReview
      accounts={accounts}
      repositories={[]}
      intakes={[]}
      onIntakesChanged={() => undefined}
    />);
    await act(async () => render([]));
    await act(async () => render([{ id: "email_account_review", label: "Support", enabled: true, adapterId: "gmail", mailbox: "support@example.com", labelId: "INBOX", filterIds: [], pollIntervalSeconds: 60 }]));
    unmount = () => act(() => root.unmount());

    await act(async () => [...container.querySelectorAll<HTMLButtonElement>("button")]
      .find((button) => button.textContent?.includes("Reprocess email"))!.click());

    const mailbox = [...document.body.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')]
      .find((input) => input.parentElement?.textContent?.includes("Support"));
    expect(mailbox?.checked).toBe(true);
  });

  it("shows the mailbox-specific reason when reprocessing fails", async () => {
    vi.mocked(intakeApi.startEmailReprocess).mockResolvedValueOnce({
      id: "email_reprocess_failed",
      organizationId: "org_alpha",
      request: { mode: "new", accountIds: ["email_account_review"], maxMessages: 50 },
      status: "failed",
      counters: { examined: 0, duplicates: 0, matched: 0, classified: 0, incidents: 0, hiddenUnmatched: 0, failed: 1 },
      failures: [{ accountId: "email_account_review", stage: "configuration", reason: "No enabled routing filters are assigned to this mailbox." }],
      error: "No messages could be processed.",
      createdAt: "2026-08-11T12:00:00.000Z",
      updatedAt: "2026-08-11T12:00:00.000Z",
      createdBy: "oidc:test:admin",
    });
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    await act(async () => root.render(<EmailIntakeReview
      accounts={[{ id: "email_account_review", label: "Support", enabled: true, adapterId: "gmail", mailbox: "support@example.com", labelId: "INBOX", filterIds: [], pollIntervalSeconds: 60 }]}
      repositories={[]}
      intakes={[]}
      onIntakesChanged={() => undefined}
    />));
    unmount = () => act(() => root.unmount());

    const reprocessButton = [...container.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent?.includes("Reprocess email"));
    await act(async () => reprocessButton!.click());
    const startButton = [...document.body.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent?.includes("Start reprocessing"));
    await act(async () => startButton!.click());

    expect(document.body.textContent).toContain("Failed");
    expect(document.body.textContent).toContain("Support");
    expect(document.body.textContent).toContain("No enabled routing filters are assigned to this mailbox.");
    expect([...document.body.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent === "Done")).toBeTruthy();
  });

  it("prevents duplicate submissions while a reprocess job is being created", async () => {
    let resolveStart!: (job: Awaited<ReturnType<typeof intakeApi.startEmailReprocess>>) => void;
    vi.mocked(intakeApi.startEmailReprocess).mockReturnValueOnce(new Promise((resolve) => {
      resolveStart = resolve;
    }));
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    await act(async () => root.render(<EmailIntakeReview
      accounts={[{ id: "email_account_review", label: "Support", enabled: true, adapterId: "gmail", mailbox: "support@example.com", labelId: "INBOX", filterIds: [], pollIntervalSeconds: 60 }]}
      repositories={[]}
      intakes={[]}
      onIntakesChanged={() => undefined}
    />));
    unmount = () => act(() => root.unmount());

    await act(async () => [...container.querySelectorAll<HTMLButtonElement>("button")]
      .find((button) => button.textContent?.includes("Reprocess email"))!.click());
    const startButton = [...document.body.querySelectorAll<HTMLButtonElement>("button")]
      .find((button) => button.textContent?.includes("Start reprocessing"))!;
    act(() => startButton.click());

    expect(startButton.disabled).toBe(true);
    expect(startButton.textContent).toContain("Start reprocessing");

    await act(async () => resolveStart({
      id: "email_reprocess_started",
      organizationId: "org_alpha",
      request: { mode: "new", accountIds: ["email_account_review"], maxMessages: 50 },
      status: "succeeded",
      counters: { examined: 0, duplicates: 0, matched: 0, classified: 0, incidents: 0, hiddenUnmatched: 0, failed: 0 },
      failures: [],
      createdAt: "2026-08-11T12:00:00.000Z",
      updatedAt: "2026-08-11T12:00:00.000Z",
      createdBy: "oidc:test:admin",
    }));
  });
});
