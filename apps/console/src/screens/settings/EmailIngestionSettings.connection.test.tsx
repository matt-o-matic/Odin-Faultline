// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { EmailAccountConfig, EmailFilter } from "@faultline/contracts";

const api = vi.hoisted(() => ({
  beginEmailOAuth: vi.fn(),
  completeEmailOAuth: vi.fn(),
  fetchEmailIngestion: vi.fn(),
  fetchEmailIntakeDetail: vi.fn(),
  overrideEmailIntake: vi.fn(),
  publishEmailIngestion: vi.fn(),
  revokeEmailCredential: vi.fn(),
  saveEmailCredential: vi.fn(),
  testEmailCredential: vi.fn(),
  testEmailFilters: vi.fn(),
}));

vi.mock("../../api.js", () => api);

import { EmailIngestionSettings } from "./EmailIngestionSettings.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const defaults = {
  maxAttachmentBytes: 20 * 1024 * 1024,
  maxMessageBytes: 50 * 1024 * 1024,
  maxMimeParts: 50,
  maxPdfPages: 100,
  maxSpreadsheetCells: 50_000,
  maxDecodedTextBytes: 2 * 1024 * 1024,
};

const gmailAccount: EmailAccountConfig = {
  id: "email_account_gmail",
  label: "Gmail mailbox",
  enabled: true,
  adapterId: "gmail",
  mailbox: "placeholder@example.com",
  labelId: "INBOX",
  filterIds: [],
  pollIntervalSeconds: 60,
};

const imapAccount: EmailAccountConfig = {
  id: "email_account_imap",
  label: "IMAP mailbox",
  enabled: true,
  adapterId: "imap",
  host: "imap.example.com",
  port: 993,
  folder: "INBOX",
  tls: true,
  filterIds: [],
  pollIntervalSeconds: 60,
};

function response(accounts: EmailAccountConfig[], credentials: any[] = [], repositories: any[] = [], filters: EmailFilter[] = []) {
  return {
    accounts,
    filters,
    repositories,
    confidenceThreshold: 0.65,
    attachmentLimits: defaults,
    states: [],
    credentials,
  } as any;
}

function mount(value: any, emailError?: string): { container: HTMLElement; unmount: () => void } {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const onError = vi.fn();
  lastOnError = onError;
  act(() => {
    root.render(createElement(EmailIngestionSettings, {
      value,
      revisionId: "rev_email-test",
      canManage: true,
      intakes: [],
      onIntakesChanged: vi.fn(),
      onSaved: vi.fn(),
      emailError,
      onError,
      onBusy: vi.fn(),
    }));
  });
  return {
    container,
    unmount: () => {
      act(() => root.unmount());
      container.remove();
    },
  };
}

function button(container: HTMLElement, text: string): HTMLButtonElement {
  const found = [...container.querySelectorAll<HTMLButtonElement>("button")]
    .find((candidate) => candidate.textContent?.includes(text));
  if (!found) throw new Error(`Missing button ${text}`);
  return found;
}

function buttonByLabel(container: HTMLElement, label: string): HTMLButtonElement {
  const found = container.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);
  if (!found) throw new Error(`Missing button ${label}`);
  return found;
}

function inputForLabel(container: HTMLElement, text: string): HTMLInputElement {
  const label = [...container.querySelectorAll("label")]
    .find((candidate) => candidate.textContent?.includes(text));
  const input = label?.querySelector("input");
  if (!(input instanceof HTMLInputElement)) throw new Error(`Missing input ${text}`);
  return input;
}

function textareaForLabel(container: HTMLElement, text: string): HTMLTextAreaElement {
  const label = [...container.querySelectorAll("label")]
    .find((candidate) => candidate.textContent?.includes(text));
  const textarea = label?.querySelector("textarea");
  if (!(textarea instanceof HTMLTextAreaElement)) throw new Error(`Missing textarea ${text}`);
  return textarea;
}

function setInput(input: HTMLInputElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
  setter?.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

function setTextarea(textarea: HTMLTextAreaElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
  setter?.call(textarea, value);
  textarea.dispatchEvent(new Event("input", { bubbles: true }));
}

let unmount: (() => void) | undefined;
let consoleError: ReturnType<typeof vi.spyOn>;
let lastOnError: ReturnType<typeof vi.fn>;

beforeEach(() => {
  for (const mock of Object.values(api)) mock.mockReset();
  api.beginEmailOAuth.mockResolvedValue({ state: "state", authorizationUrl: "https://accounts.google.com/authorize", scopes: [] });
  api.fetchEmailIngestion.mockResolvedValue(response([]));
  api.publishEmailIngestion.mockResolvedValue({ configuration: { emailIngestion: { accounts: [], filters: [], confidenceThreshold: 0.65, attachmentLimits: defaults } } });
  api.testEmailCredential.mockResolvedValue({ ok: true, detail: "read-only connection succeeded" });
  api.testEmailFilters.mockResolvedValue({ matches: [] });
  consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
});

afterEach(() => {
  unmount?.();
  unmount = undefined;
  consoleError.mockRestore();
  window.history.replaceState({}, "", "/settings");
});

describe("email connection orchestration", () => {
  it("keeps configured mailbox controls visible with a transient email error", () => {
    unmount = mount(response([gmailAccount]), "Email OAuth connection failed").unmount;
    expect(document.body.querySelector('[role="alert"]')?.textContent).toContain("Email OAuth connection failed");
    expect(button(document.body, "Edit")).not.toBeNull();
    expect(document.body.textContent).toContain("Mailbox accounts");
  });

  it("starts new filters with blank email-pattern lists and the first configured repository", () => {
    const repositories = [{ slug: "acme/support", associations: { services: ["support"], processes: [], logPaths: [] } }];
    unmount = mount(response([], [], repositories)).unmount;
    act(() => button(document.body, "Routing filters").click());
    act(() => button(document.body, "Add filter").click());
    expect(textareaForLabel(document.body, "Sender email patterns").value).toBe("");
    expect(textareaForLabel(document.body, "Recipient email patterns").value).toBe("");
    const subject = inputForLabel(document.body, "Subject regex");
    const body = textareaForLabel(document.body, "Body regex");
    expect(subject.value).toBe("");
    expect(body.value).toBe("");
    const targetSelects = [...document.body.querySelectorAll<HTMLSelectElement>('[role="dialog"] select')];
    expect(targetSelects.find((select) => select.querySelector('option[value="acme/support"]'))?.value).toBe("acme/support");
    expect(inputForLabel(document.body, "Filter enabled").checked).toBe(true);
  });

  it("sends bounded sender and recipient sample arrays to the filter test route", async () => {
    const repositories = [{ slug: "acme/support", associations: { services: ["support"], processes: [], logPaths: [] } }];
    const routingFilter: EmailFilter = {
      id: "email_filter_support",
      label: "Support",
      enabled: true,
      senderPatterns: ["*@example.com"],
      recipientPatterns: ["support@*"],
      target: { kind: "repository", repositorySlug: "acme/support" },
    };
    unmount = mount(response([], [], repositories, [routingFilter])).unmount;
    act(() => button(document.body, "Routing filters").click());
    act(() => {
      setTextarea(textareaForLabel(document.body, "Sender samples"), " first@example.com \n\nFIRST@example.com\nsecond@example.com ");
      setTextarea(textareaForLabel(document.body, "Recipient samples"), " other@example.com\nSUPPORT@example.com \nsupport@example.com");
    });
    await act(async () => {
      button(document.body, "Test filters").click();
      await Promise.resolve();
    });
    expect(api.testEmailFilters).toHaveBeenCalledWith(expect.objectContaining({
      senders: ["first@example.com", "second@example.com"],
      recipients: ["other@example.com", "SUPPORT@example.com"],
    }));
  });

  it("does not publish a legacy recipient regex as a newly saved rule", () => {
    const repositories = [{ slug: "acme/support", associations: { services: ["support"], processes: [], logPaths: [] } }];
    const legacyFilter: EmailFilter = {
      id: "email_filter_legacy",
      label: "Legacy",
      enabled: true,
      senderPatterns: [],
      recipientPatterns: [],
      recipientPattern: ".*support.*",
      target: { kind: "repository", repositorySlug: "acme/support" },
    };
    unmount = mount(response([], [], repositories, [legacyFilter])).unmount;
    act(() => button(document.body, "Routing filters").click());
    act(() => button(document.body, "Save email settings").click());
    expect(api.publishEmailIngestion).not.toHaveBeenCalled();
    expect(lastOnError).toHaveBeenCalledWith("Replace or remove legacy recipient regexes before saving email settings.");
  });

  it("clears a canceled OAuth return without exchanging or creating credentials", async () => {
    window.history.replaceState({}, "", "/settings?email_oauth=1&state=cancelled&error=access_denied");
    unmount = mount(response([gmailAccount])).unmount;
    await act(async () => {
      await Promise.resolve();
    });

    expect(api.completeEmailOAuth).not.toHaveBeenCalled();
    expect(api.saveEmailCredential).not.toHaveBeenCalled();
    expect(lastOnError).toHaveBeenCalledWith("Email OAuth was canceled");
    expect(window.location.search).toBe("");
  });

  it("starts Gmail OAuth without persisting a pending credential", async () => {
    api.beginEmailOAuth.mockRejectedValueOnce(new Error("test navigation boundary"));
    unmount = mount(response([gmailAccount])).unmount;
    act(() => button(document.body, "Edit").click());
    await act(async () => {
      button(document.body, "Connect Gmail").click();
      await Promise.resolve();
    });

    expect(api.saveEmailCredential).not.toHaveBeenCalled();
    expect(api.beginEmailOAuth).toHaveBeenCalledWith(
      expect.stringMatching(/^email_credential_gmail_/),
      expect.stringContaining("/settings?email_oauth=1"),
      expect.objectContaining({ id: gmailAccount.id, adapterId: "gmail" }),
      "rev_email-test",
    );
  });

  it("saves IMAP credentials before publishing the mailbox association", async () => {
    const order: string[] = [];
    api.saveEmailCredential.mockImplementation(async () => {
      order.push("save");
      return { id: "email_credential_imap", adapterId: "imap", identity: "imap-user" };
    });
    api.publishEmailIngestion.mockImplementation(async () => {
      order.push("publish");
      return { configuration: { emailIngestion: { accounts: [{ ...imapAccount, credentialId: "email_credential_imap" }], filters: [], confidenceThreshold: 0.65, attachmentLimits: defaults } } };
    });
    api.testEmailCredential.mockImplementation(async () => {
      order.push("test");
      return { ok: true, detail: "read-only connection succeeded" };
    });
    api.fetchEmailIngestion.mockImplementation(async () => {
      order.push("fetch");
      return response([{ ...imapAccount, credentialId: "email_credential_imap" }], [{ id: "email_credential_imap", adapterId: "imap", identity: "imap-user", lastVerifiedAt: "2026-08-11T00:00:00.000Z" }]);
    });

    unmount = mount(response([imapAccount])).unmount;
    act(() => button(document.body, "Edit").click());
    const username = inputForLabel(document.body, "IMAP username");
    const password = inputForLabel(document.body, "IMAP password");
    act(() => {
      setInput(username, "imap-user");
      setInput(password, "imap-password");
    });
    await act(async () => {
      button(document.body, "Save mailbox").click();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(order).toEqual(["save", "publish", "test", "fetch"]);
    expect(api.publishEmailIngestion).toHaveBeenCalledWith(expect.objectContaining({
      expectedRevisionId: "rev_email-test",
      emailIngestion: expect.objectContaining({
        accounts: [expect.objectContaining({ credentialId: "email_credential_imap" })],
      }),
    }));
  });

  it("swaps IMAP credentials and revokes the prior credential only after publication", async () => {
    const existing = { ...imapAccount, credentialId: "email_credential_imap_old" };
    const order: string[] = [];
    api.saveEmailCredential.mockImplementation(async (input: any) => {
      order.push("save");
      return { ...input, id: input.id, adapterId: "imap", identity: "imap-user" };
    });
    api.publishEmailIngestion.mockImplementation(async (input: any) => {
      order.push("publish");
      return { configuration: { emailIngestion: { accounts: input.emailIngestion.accounts, filters: [], confidenceThreshold: 0.65, attachmentLimits: defaults } } };
    });
    api.testEmailCredential.mockImplementation(async () => {
      order.push("test");
      return { ok: true, detail: "read-only connection succeeded" };
    });
    api.revokeEmailCredential.mockImplementation(async (id: string) => {
      order.push(`revoke:${id}`);
      return { id, adapterId: "imap", identity: "imap-user" };
    });
    api.fetchEmailIngestion.mockImplementation(async () => {
      order.push("fetch");
      return response([{ ...existing, credentialId: "email_credential_imap_new" }], [{ id: "email_credential_imap_new", adapterId: "imap", identity: "imap-user", lastVerifiedAt: "2026-08-11T00:00:00.000Z" }]);
    });

    unmount = mount(response([existing], [{ id: "email_credential_imap_old", adapterId: "imap", identity: "old-user", lastVerifiedAt: "2026-08-11T00:00:00.000Z" }])).unmount;
    act(() => button(document.body, "Edit").click());
    act(() => setInput(inputForLabel(document.body, "IMAP password"), "new-password"));
    await act(async () => {
      button(document.body, "Save mailbox").click();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(order).toEqual(["save", "publish", "revoke:email_credential_imap_old", "test", "fetch"]);
    expect(api.saveEmailCredential).toHaveBeenCalledWith(expect.objectContaining({
      id: expect.stringMatching(/^email_credential_imap_/),
    }));
    expect(api.saveEmailCredential.mock.calls[0]?.[0]?.id).not.toBe("email_credential_imap_old");
  });

  it("keeps the prior IMAP credential when the replacement publication fails", async () => {
    const existing = { ...imapAccount, credentialId: "email_credential_imap_old" };
    api.saveEmailCredential.mockResolvedValue({ id: "email_credential_imap_new", adapterId: "imap", identity: "imap-user" });
    api.publishEmailIngestion.mockRejectedValue(new Error("stale revision"));
    api.revokeEmailCredential.mockResolvedValue({ id: "email_credential_imap_new", adapterId: "imap", identity: "imap-user" });

    unmount = mount(response([existing], [{ id: "email_credential_imap_old", adapterId: "imap", identity: "old-user" }])).unmount;
    act(() => button(document.body, "Edit").click());
    act(() => setInput(inputForLabel(document.body, "IMAP password"), "new-password"));
    await act(async () => {
      button(document.body, "Save mailbox").click();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(api.revokeEmailCredential).toHaveBeenCalledWith(expect.stringMatching(/^email_credential_imap_/));
    expect(api.revokeEmailCredential).not.toHaveBeenCalledWith("email_credential_imap_old");
  });

  it("revokes credentials orphaned by mailbox removal after publication and refreshes summaries", async () => {
    const removed = { ...imapAccount, credentialId: "email_credential_removed" };
    const remaining = gmailAccount;
    const order: string[] = [];
    api.publishEmailIngestion.mockImplementation(async (input: any) => {
      order.push("publish");
      return { configuration: { emailIngestion: { accounts: input.emailIngestion.accounts, filters: [], confidenceThreshold: 0.65, attachmentLimits: defaults } } };
    });
    api.revokeEmailCredential.mockImplementation(async (id: string) => {
      order.push(`revoke:${id}`);
      return { id, adapterId: "imap", identity: "old-user", revokedAt: "2026-08-11T00:01:00.000Z" };
    });
    api.fetchEmailIngestion.mockImplementation(async () => {
      order.push("fetch");
      return response([remaining], [{ id: "email_credential_removed", adapterId: "imap", identity: "old-user", revokedAt: "2026-08-11T00:01:00.000Z" }]);
    });

    unmount = mount(response([removed, remaining], [{ id: "email_credential_removed", adapterId: "imap", identity: "old-user" }])).unmount;
    act(() => buttonByLabel(document.body, "Remove account").click());
    await act(async () => {
      button(document.body, "Save email settings").click();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(order).toEqual(["publish", "revoke:email_credential_removed", "fetch"]);
    expect(api.revokeEmailCredential).toHaveBeenCalledWith("email_credential_removed", expect.objectContaining({ signal: expect.any(AbortSignal) }));
  });

  it("does not revoke an orphaned credential when email publication fails", async () => {
    const removed = { ...gmailAccount, credentialId: "email_credential_preserve" };
    api.publishEmailIngestion.mockRejectedValue(new Error("stale revision"));
    unmount = mount(response([removed], [{ id: "email_credential_preserve", adapterId: "gmail", identity: "old@example.com" }])).unmount;
    act(() => buttonByLabel(document.body, "Remove account").click());
    await act(async () => {
      button(document.body, "Save email settings").click();
      await Promise.resolve();
    });
    expect(api.revokeEmailCredential).not.toHaveBeenCalled();
    expect(api.fetchEmailIngestion).not.toHaveBeenCalled();
  });
});
