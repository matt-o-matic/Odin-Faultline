import { describe, expect, it } from "vitest";
import { mergeEmailOAuthRefresh, replaceOrAppendById } from "./EmailIngestionSettings.js";
import { isEmailCredentialConnected } from "./EmailIngestionLists.js";

describe("email credential summary state", () => {
  it("requires verification before showing a provider as connected", () => {
    expect(isEmailCredentialConnected({ id: "email_credential_pending", adapterId: "gmail", identity: "oauth-pending" } as any)).toBe(false);
    expect(isEmailCredentialConnected({ id: "email_credential_verified", adapterId: "gmail", identity: "selected@example.com", lastVerifiedAt: "2026-08-11T00:00:00.000Z" } as any)).toBe(true);
  });

  it("replaces by id in place and appends only new records", () => {
    expect(replaceOrAppendById(
      [{ id: "one", value: 1 }, { id: "two", value: 2 }],
      { id: "one", value: 3 },
    )).toEqual([{ id: "one", value: 3 }, { id: "two", value: 2 }]);
    expect(replaceOrAppendById(
      [{ id: "one", value: 1 }, { id: "two", value: 2 }],
      { id: "three", value: 3 },
    )).toEqual([{ id: "one", value: 1 }, { id: "two", value: 2 }, { id: "three", value: 3 }]);
  });

});

describe("email OAuth callback state", () => {
  it("uses refreshed configuration before local state has initialized", () => {
    const refreshed = { accounts: [{ id: "fresh" }], filters: [{ id: "fresh-filter" }] } as any;
    expect(mergeEmailOAuthRefresh(refreshed, {
      initialized: false,
      accounts: [],
      filters: [],
      confidenceThreshold: 0.65,
    })).toBe(refreshed);
  });

  it("preserves initialized unsaved routing edits while applying refreshed credentials", () => {
    const refreshed = { accounts: [{ id: "server" }], filters: [{ id: "server-filter" }], credentials: [{ id: "oauth" }] } as any;
    const merged = mergeEmailOAuthRefresh(refreshed, {
      initialized: true,
      accounts: [{ id: "local" }] as any,
      filters: [{ id: "local-filter" }] as any,
      confidenceThreshold: 0.8,
    });
    expect(merged.accounts).toEqual([{ id: "local" }]);
    expect(merged.filters).toEqual([{ id: "local-filter" }]);
    expect(merged.credentials).toEqual([{ id: "oauth" }]);
    expect(merged.confidenceThreshold).toBe(0.8);
  });

  it("replaces the OAuth callback account in its existing position", () => {
    const refreshed = {
      accounts: [{ id: "updated" }, { id: "other" }] as any,
      filters: [],
      credentials: [],
    } as any;
    const merged = mergeEmailOAuthRefresh(refreshed, {
      initialized: true,
      accounts: [{ id: "updated", label: "old" }, { id: "other" }] as any,
      filters: [],
      confidenceThreshold: 0.65,
    }, "updated");
    expect(merged.accounts).toEqual([{ id: "updated" }, { id: "other" }]);
  });
});
