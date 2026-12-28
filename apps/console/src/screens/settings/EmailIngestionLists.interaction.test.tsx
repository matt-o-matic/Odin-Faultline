// @vitest-environment jsdom
import { act, useState } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { EmailAccountConfig, EmailFilter } from "@faultline/contracts";
import { EmailAccountList, EmailFilterList } from "./EmailIngestionLists.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const account: EmailAccountConfig = {
  id: "email_account_existing",
  label: "Support mailbox",
  enabled: true,
  adapterId: "gmail",
  mailbox: "support@example.com",
  labelId: "INBOX",
  filterIds: [],
  pollIntervalSeconds: 60,
};

const filter: EmailFilter = {
  id: "email_filter_existing",
  label: "Support routing",
  enabled: true,
  senderPatterns: [],
  recipientPatterns: ["support@*"],
  target: { kind: "repository", repositorySlug: "acme/support" },
};

const repositories = [{
  slug: "acme/support",
  associations: { services: ["support"], processes: [], logPaths: [] },
}] as any;

let cleanup: (() => void) | undefined;

afterEach(() => {
  cleanup?.();
  cleanup = undefined;
  document.body.innerHTML = "";
});

function mount(node: React.ReactNode): HTMLElement {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  act(() => root.render(node));
  cleanup = () => {
    act(() => root.unmount());
    container.remove();
  };
  return container;
}

function buttonWithText(text: string): HTMLButtonElement {
  const button = [...document.body.querySelectorAll<HTMLButtonElement>("button")]
    .find((candidate) => candidate.textContent?.includes(text));
  if (!button) throw new Error(`Could not find button: ${text}`);
  return button;
}

function setInputValue(input: HTMLInputElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
  act(() => {
    setter?.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.dispatchEvent(new Event("change", { bubbles: true }));
  });
}

function setTextareaValue(textarea: HTMLTextAreaElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
  act(() => {
    setter?.call(textarea, value);
    textarea.dispatchEvent(new Event("input", { bubbles: true }));
    textarea.dispatchEvent(new Event("change", { bubbles: true }));
  });
}

function inputForLabel(text: string): HTMLInputElement {
  const label = [...document.body.querySelectorAll<HTMLLabelElement>("label")]
    .find((candidate) => candidate.textContent?.includes(text));
  const input = label?.querySelector<HTMLInputElement>("input");
  if (!input) throw new Error(`Missing input for label: ${text}`);
  return input;
}

function textareaForLabel(text: string): HTMLTextAreaElement {
  const label = [...document.body.querySelectorAll<HTMLLabelElement>("label")]
    .find((candidate) => candidate.textContent?.includes(text));
  const textarea = label?.querySelector<HTMLTextAreaElement>("textarea");
  if (!textarea) throw new Error(`Missing textarea for label: ${text}`);
  return textarea;
}

function pointerEvent(type: string, pointerType: "mouse" | "touch" | "pen"): Event {
  const event = new Event(type, { bubbles: true });
  Object.defineProperty(event, "pointerType", { value: pointerType });
  Object.defineProperty(event, "pointerId", { value: 1 });
  return event;
}

function AccountHarness({
  initialAccount = account,
  credentials = [],
  onConnectOAuth = vi.fn(),
  onRevokeConnection = vi.fn(),
}: {
  initialAccount?: EmailAccountConfig;
  credentials?: any[];
  onConnectOAuth?: (account: EmailAccountConfig) => void;
  onRevokeConnection?: (id: string) => void;
} = {}) {
  const [accounts, setAccounts] = useState([initialAccount]);
  const addAccount = () => ({ ...account, id: "email_account_new", label: "Gmail mailbox", enabled: true });
  const saveAccount = (next: EmailAccountConfig) => {
    setAccounts((current) => [...current.filter((candidate) => candidate.id !== next.id), next]);
  };
  const reorder = (from: number, to: number) => {
    setAccounts((current) => {
      const next = [...current];
      const [moved] = next.splice(from, 1);
      next.splice(to, 0, moved!);
      return next;
    });
  };
  return (
    <EmailAccountList
      accounts={accounts}
      credentials={credentials}
      states={[]}
      canManage
      onReorder={reorder}
      onSave={saveAccount}
      onConnectOAuth={onConnectOAuth}
      onTestConnection={vi.fn()}
      onRevokeConnection={onRevokeConnection}
      onRemove={vi.fn()}
      onAdd={addAccount}
    />
  );
}

function FilterHarness() {
  const [filters, setFilters] = useState([filter]);
  const addFilter = () => ({
    ...filter,
    id: "email_filter_new",
    label: "New filter",
    senderPatterns: [],
    recipientPatterns: [],
    subjectPattern: undefined,
    bodyPattern: undefined,
    target: { kind: "repository" as const, repositorySlug: "acme/support" },
  });
  const saveFilter = (next: EmailFilter) => {
    setFilters((current) => [...current.filter((candidate) => candidate.id !== next.id), next]);
  };
  return (
    <EmailFilterList
      filters={filters}
      accounts={[{ ...account, filterIds: filters.map((candidate) => candidate.id) }]}
      repositories={repositories}
      canManage
      onReorder={() => undefined}
      onSave={saveFilter}
      onRemove={() => undefined}
      onAdd={addFilter}
    />
  );
}

function EmptyFilterHarness() {
  const addFilter = () => ({ ...filter, id: "email_filter_new", label: "New filter", target: { kind: "repository" as const, repositorySlug: "" } });
  return (
    <EmailFilterList
      filters={[]}
      accounts={[account]}
      repositories={[]}
      canManage
      onReorder={() => undefined}
      onSave={vi.fn()}
      onRemove={() => undefined}
      onAdd={addFilter}
    />
  );
}

function ReorderHarness() {
  const [accounts, setAccounts] = useState([
    account,
    { ...account, id: "email_account_billing", label: "Billing mailbox" },
  ]);
  return (
    <EmailAccountList
      accounts={accounts}
      credentials={[]}
      states={[]}
      canManage
      onReorder={(from, to) => setAccounts((current) => {
        const next = [...current];
        const [moved] = next.splice(from, 1);
        next.splice(to, 0, moved!);
        return next;
      })}
      onSave={() => undefined}
      onConnectOAuth={vi.fn()}
      onTestConnection={vi.fn()}
      onRevokeConnection={vi.fn()}
      onRemove={() => undefined}
      onAdd={() => ({ ...account, id: "email_account_new" })}
    />
  );
}

describe("email list drawers and reordering", () => {
  it("shows the Gmail OAuth action inside the mailbox drawer", () => {
    mount(<AccountHarness />);
    act(() => buttonWithText("Edit").click());
    expect(document.querySelector('button[type="submit"]')?.textContent).toContain("Connect Gmail");
    expect([...document.body.querySelectorAll("button")].some((button) => button.textContent?.includes("Save mailbox"))).toBe(false);
    expect(document.body.textContent).toContain("Connect Gmail for read-only mailbox access.");
    expect(document.body.textContent).toContain("Connect Gmail to publish this mailbox after consent.");
  });

  it("keeps Edit mode for an existing mailbox named New mailbox", () => {
    mount(<AccountHarness initialAccount={{ ...account, label: "New mailbox" }} />);
    act(() => buttonWithText("Edit").click());
    expect(document.body.querySelector('[role="dialog"] h2')?.textContent).toBe("Edit mailbox");
  });

  it("locks provider changes for edits and starts new IMAP or Microsoft mailboxes blank", () => {
    mount(<AccountHarness />);
    act(() => buttonWithText("Edit").click());
    const editProvider = [...document.body.querySelectorAll<HTMLLabelElement>("label")]
      .find((label) => label.textContent?.includes("Provider"))
      ?.querySelector<HTMLSelectElement>("select");
    expect(editProvider?.disabled).toBe(true);
    expect(document.body.textContent).toContain("Provider cannot be changed after a mailbox is configured.");

    act(() => buttonWithText("Cancel").click());
    act(() => buttonWithText("Add mailbox").click());
    const addProvider = [...document.body.querySelectorAll<HTMLLabelElement>("label")]
      .find((label) => label.textContent?.includes("Provider"))
      ?.querySelector<HTMLSelectElement>("select");
    if (!addProvider) throw new Error("Missing add-mailbox provider select");
    expect(addProvider.disabled).toBe(false);
    act(() => {
      addProvider.value = "microsoft-365";
      addProvider.dispatchEvent(new Event("change", { bubbles: true }));
    });
    const microsoftMailbox = [...document.body.querySelectorAll<HTMLLabelElement>("label")]
      .find((label) => label.textContent?.startsWith("Mailbox"))
      ?.querySelector<HTMLInputElement>("input");
    expect(microsoftMailbox?.value).toBe("");
    act(() => {
      addProvider.value = "imap";
      addProvider.dispatchEvent(new Event("change", { bubbles: true }));
    });
    const imapHost = [...document.body.querySelectorAll<HTMLLabelElement>("label")]
      .find((label) => label.textContent?.startsWith("IMAP host"))
      ?.querySelector<HTMLInputElement>("input");
    expect(imapHost?.value).toBe("");
  });

  it("opens a new mailbox drawer without mutating the list before save", () => {
    const container = mount(<AccountHarness />);
    act(() => buttonWithText("Add mailbox").click());
    expect(document.body.querySelector('[role="dialog"]')).not.toBeNull();
    expect(document.body.querySelector('input[value="Gmail mailbox"]')).not.toBeNull();
    expect(document.body.textContent).toContain("Add mailbox");
    const label = [...document.body.querySelectorAll<HTMLInputElement>("input")]
      .find((candidate) => candidate.value === "Gmail mailbox");
    if (!label) throw new Error("Missing new mailbox label input");
    setInputValue(label, "Renamed mailbox");
    expect([...document.body.querySelectorAll<HTMLInputElement>("input")]
      .find((candidate) => candidate.type === "checkbox")?.checked).toBe(true);
    expect(document.body.textContent).toContain("Add mailbox");
    expect(container.querySelectorAll(".email-account-row")).toHaveLength(1);
    act(() => buttonWithText("Cancel").click());
    expect(document.body.querySelector('[role="dialog"]')).toBeNull();
    expect(container.querySelectorAll(".email-account-row")).toHaveLength(1);
  });

  it("does not apply mailbox edits when the drawer is canceled", () => {
    const container = mount(<AccountHarness />);
    act(() => buttonWithText("Edit").click());
    const input = [...document.body.querySelectorAll<HTMLInputElement>("input")]
      .find((candidate) => candidate.value === "Support mailbox");
    if (!input) throw new Error("Missing mailbox label input");
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
    act(() => {
      setter?.call(input, "Changed locally");
      input.dispatchEvent(new Event("input", { bubbles: true }));
      buttonWithText("Cancel").click();
    });
    expect(container.querySelector(".email-account-row strong")?.textContent).toBe("Support mailbox");
  });

  it("validates the mailbox before starting OAuth", () => {
    const onConnectOAuth = vi.fn();
    mount(<AccountHarness onConnectOAuth={onConnectOAuth} />);
    act(() => buttonWithText("Edit").click());
    const label = [...document.body.querySelectorAll<HTMLInputElement>("input")]
      .find((candidate) => candidate.value === "Support mailbox");
    if (!label) throw new Error("Missing mailbox label input");
    setInputValue(label, "");
    act(() => buttonWithText("Connect Gmail").click());
    expect(document.body.querySelector('[role="dialog"]')).not.toBeNull();
    expect(document.body.querySelector('[role="alert"]')?.textContent).toContain("Account label is required.");
    expect(onConnectOAuth).not.toHaveBeenCalled();
  });

  it("uses configured repository choices and keeps Add mode while the label changes", () => {
    mount(<FilterHarness />);
    act(() => buttonWithText("Add filter").click());
    expect(document.body.textContent).toContain("Add routing filter");
    expect(document.body.querySelector('select option[value="acme/support"]')).not.toBeNull();
    expect(document.body.querySelector('input[aria-label="Repository slug"]')).toBeNull();
    const label = [...document.body.querySelectorAll<HTMLInputElement>("input")]
      .find((candidate) => candidate.value === "New filter");
    if (!label) throw new Error("Missing new filter label input");
    setInputValue(label, "Renamed filter");
    expect(document.body.textContent).toContain("Add routing filter");
  });

  it("assigns a new filter to the sole mailbox inside the filter drawer", () => {
    mount(<FilterHarness />);
    act(() => buttonWithText("Add filter").click());
    const mailbox = [...document.body.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')]
      .find((input) => input.parentElement?.textContent?.includes("Support mailbox"));
    expect(mailbox?.checked).toBe(true);
    expect(document.body.textContent).toContain("Mailboxes");
  });

  it("keeps a legacy target visible while editing when it is no longer configured", () => {
    mount(
      <EmailFilterList
        filters={[filter]}
        accounts={[{ ...account, filterIds: [filter.id] }]}
        repositories={[]}
        canManage
        onReorder={() => undefined}
        onSave={vi.fn()}
        onRemove={() => undefined}
        onAdd={() => filter}
      />,
    );
    act(() => buttonWithText("Edit").click());
    const legacy = document.body.querySelector('select option[value="acme/support"]');
    expect(legacy?.textContent).toContain("current, unavailable");
  });

  it("confirms immediate credential revocation before calling the mutation", () => {
    const onRevokeConnection = vi.fn();
    const connected = { ...account, credentialId: "email_credential_gmail" };
    mount(
      <AccountHarness
        initialAccount={connected}
        credentials={[{ id: "email_credential_gmail", adapterId: "gmail", identity: "support@example.com", lastVerifiedAt: "2026-08-11T00:00:00.000Z" }]}
        onRevokeConnection={onRevokeConnection}
      />,
    );
    act(() => buttonWithText("Edit").click());
    act(() => buttonWithText("Revoke").click());
    expect(document.body.querySelectorAll('[role="dialog"]')).toHaveLength(1);
    expect(
      [...document.body.querySelectorAll('[role="dialog"] h2')]
        .find((heading) => heading.textContent === "Revoke email credentials?"),
    ).not.toBeUndefined();
    expect(onRevokeConnection).not.toHaveBeenCalled();
    act(() => buttonWithText("Revoke credentials").click());
    expect(onRevokeConnection).toHaveBeenCalledWith("email_credential_gmail");
  });

  it("returns to the same mailbox draft when revoke confirmation is canceled or escaped", () => {
    const onRevokeConnection = vi.fn();
    const connected = { ...account, credentialId: "email_credential_gmail" };
    mount(
      <AccountHarness
        initialAccount={connected}
        credentials={[{ id: "email_credential_gmail", adapterId: "gmail", identity: "support@example.com", lastVerifiedAt: "2026-08-11T00:00:00.000Z" }]}
        onRevokeConnection={onRevokeConnection}
      />,
    );
    act(() => buttonWithText("Edit").click());
    const label = [...document.body.querySelectorAll<HTMLInputElement>("input")]
      .find((candidate) => candidate.value === "Support mailbox");
    if (!label) throw new Error("Missing mailbox label input");
    setInputValue(label, "Draft mailbox");
    act(() => buttonWithText("Revoke").click());
    act(() => buttonWithText("Keep credentials").click());
    expect(document.body.querySelector('input[value="Draft mailbox"]')).not.toBeNull();
    expect(document.body.textContent).toContain("Edit mailbox");

    act(() => buttonWithText("Revoke").click());
    act(() => document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
    expect(document.body.querySelector('input[value="Draft mailbox"]')).not.toBeNull();
    expect(document.body.textContent).toContain("Edit mailbox");
    expect(onRevokeConnection).not.toHaveBeenCalled();
  });

  it("blocks a new filter when no configured target choices exist", () => {
    mount(<EmptyFilterHarness />);
    act(() => buttonWithText("Add filter").click());
    expect(document.body.textContent).toContain("No configured repositories are available");
    act(() => buttonWithText("Save filter").click());
    expect(document.body.querySelector('[role="dialog"]')).not.toBeNull();
    expect(document.body.querySelector('[role="alert"]')?.textContent).toContain("Select a configured repository.");
  });

  it("keeps an invalid filter draft open until it has a routing condition", () => {
    mount(<FilterHarness />);
    act(() => buttonWithText("Edit").click());
    setTextareaValue(textareaForLabel("Recipient email patterns"), "");
    act(() => buttonWithText("Save filter").click());
    expect(document.body.querySelector('[role="dialog"]')).not.toBeNull();
    expect(document.body.querySelector('[role="alert"]')?.textContent).toContain("at least one sender");
  });

  it("keeps a legacy recipient regex visible until it is explicitly replaced", async () => {
    const onSave = vi.fn();
    const legacyFilter: EmailFilter = {
      ...filter,
      recipientPatterns: [],
      recipientPattern: ".*support.*",
    };
    const container = mount(
      <EmailFilterList
        filters={[legacyFilter]}
        accounts={[{ ...account, filterIds: [legacyFilter.id] }]}
        repositories={repositories}
        canManage
        onReorder={() => undefined}
        onSave={onSave}
        onRemove={() => undefined}
        onAdd={() => filter}
      />,
    );
    expect(container.textContent).toContain("Legacy recipient regex · migrate");
    act(() => buttonWithText("Edit").click());
    expect(document.body.textContent).toContain("active legacy recipient regex");
    act(() => buttonWithText("Save filter").click());
    expect(document.body.querySelector('[role="alert"]')?.textContent).toContain("Replace or remove the active legacy recipient regex");
    setTextareaValue(textareaForLabel("Recipient email patterns"), "support@*");
    await act(async () => {
      buttonWithText("Save filter").click();
      await Promise.resolve();
    });
    expect(onSave).toHaveBeenCalledWith(expect.objectContaining({ recipientPatterns: ["support@*"] }), [account.id]);
    expect(onSave.mock.calls[0]?.[0]).not.toHaveProperty("recipientPattern");
  });

  it("removes a legacy recipient regex explicitly and saves another populated condition", async () => {
    const onSave = vi.fn();
    const legacyFilter: EmailFilter = {
      ...filter,
      recipientPatterns: [],
      recipientPattern: ".*support.*",
      subjectPattern: "incident",
    };
    mount(
      <EmailFilterList
        filters={[legacyFilter]}
        accounts={[{ ...account, filterIds: [legacyFilter.id] }]}
        repositories={repositories}
        canManage
        onReorder={() => undefined}
        onSave={onSave}
        onRemove={() => undefined}
        onAdd={() => filter}
      />,
    );
    act(() => buttonWithText("Edit").click());
    const removeLegacy = document.body.querySelector<HTMLButtonElement>(
      'button[aria-label="Remove legacy recipient regex condition"]',
    );
    expect(removeLegacy).not.toBeNull();
    act(() => removeLegacy!.click());
    expect(document.body.textContent).not.toContain("active legacy recipient regex");
    await act(async () => {
      buttonWithText("Save filter").click();
      await Promise.resolve();
    });
    expect(onSave).toHaveBeenCalledWith(expect.objectContaining({
      subjectPattern: "incident",
      recipientPatterns: [],
    }), [account.id]);
    expect(onSave.mock.calls[0]?.[0]).not.toHaveProperty("recipientPattern");
  });

  it("trims, removes blanks, and deduplicates email patterns before saving", async () => {
    const onSave = vi.fn();
    mount(
      <EmailFilterList
        filters={[filter]}
        accounts={[{ ...account, filterIds: [filter.id] }]}
        repositories={repositories}
        canManage
        onReorder={() => undefined}
        onSave={onSave}
        onRemove={() => undefined}
        onAdd={() => filter}
      />,
    );
    act(() => buttonWithText("Edit").click());
    setTextareaValue(
      textareaForLabel("Sender email patterns"),
      "  *@Example.com  \n\n*@example.com\n developer@* ",
    );
    await act(async () => {
      buttonWithText("Save filter").click();
      await Promise.resolve();
    });
    expect(onSave).toHaveBeenCalledWith(expect.objectContaining({
      senderPatterns: ["*@Example.com", "developer@*"],
    }), [account.id]);
  });

  it("blocks subject regex constructs rejected by the server validator", () => {
    mount(<FilterHarness />);
    act(() => buttonWithText("Edit").click());
    const subject = inputForLabel("Subject regex");
    for (const [pattern, message] of [
      ["(?=support)", "lookarounds"],
      ["\\\\1", "backreferences"],
      ["a".repeat(501), "1-500"],
      ["a\u0000", "control characters"],
    ] as const) {
      setInputValue(subject, pattern);
      act(() => buttonWithText("Save filter").click());
      expect(document.body.querySelector('[role="alert"]')?.textContent).toContain(message);
      expect(document.body.querySelector('[role="dialog"]')).not.toBeNull();
    }
  });

  it("uses Unicode regex semantics for identity escapes", () => {
    mount(<FilterHarness />);
    act(() => buttonWithText("Edit").click());
    const subject = inputForLabel("Subject regex");
    expect(() => new RegExp("\\a")).not.toThrow();
    setInputValue(subject, "\\a");
    act(() => buttonWithText("Save filter").click());
    expect(document.body.querySelector('[role="alert"]')?.textContent).toContain("regex is invalid");
    expect(document.body.querySelector('[role="dialog"]')).not.toBeNull();
  });

  it("supports keyboard reordering from the visible grip handle", () => {
    const container = mount(<ReorderHarness />);
    const handle = container.querySelector<HTMLButtonElement>('[aria-label="Reorder Support mailbox"]');
    if (!handle) throw new Error("Missing reorder handle");
    act(() => handle.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true })));
    expect(container.querySelector(".email-account-row strong")?.textContent).toBe("Billing mailbox");
    expect(container.querySelectorAll('[aria-label^="Reorder "]')).toHaveLength(2);
  });

  it("supports mouse pointer reordering with a visible drop target", () => {
    const container = mount(<ReorderHarness />);
    const handle = container.querySelector<HTMLButtonElement>('[aria-label="Reorder Support mailbox"]');
    const secondRow = container.querySelectorAll<HTMLElement>(".email-account-row")[1];
    if (!handle || !secondRow) throw new Error("Missing pointer reorder fixture");
    const originalElementFromPoint = document.elementFromPoint;
    Object.defineProperty(document, "elementFromPoint", {
      configurable: true,
      value: () => secondRow,
    });
    try {
      act(() => handle.dispatchEvent(pointerEvent("pointerdown", "mouse")));
      act(() => handle.dispatchEvent(pointerEvent("pointermove", "mouse")));
      expect(secondRow.className).toContain("email-row-drop-target");
      act(() => handle.dispatchEvent(pointerEvent("pointerup", "mouse")));
    } finally {
      Object.defineProperty(document, "elementFromPoint", {
        configurable: true,
        value: originalElementFromPoint,
      });
    }
    expect(container.querySelector(".email-account-row strong")?.textContent).toBe("Billing mailbox");
  });

  it("cleans up a canceled touch reorder without changing order", () => {
    const container = mount(<ReorderHarness />);
    const handle = container.querySelector<HTMLButtonElement>('[aria-label="Reorder Support mailbox"]');
    if (!handle) throw new Error("Missing pointer reorder handle");
    act(() => handle.dispatchEvent(pointerEvent("pointerdown", "touch")));
    expect(container.querySelector(".email-account-row")?.className).toContain("email-row-dragging");
    act(() => handle.dispatchEvent(pointerEvent("pointercancel", "touch")));
    expect(container.querySelector(".email-account-row")?.className).not.toContain("email-row-dragging");
    expect(container.querySelector(".email-account-row strong")?.textContent).toBe("Support mailbox");
  });
});
