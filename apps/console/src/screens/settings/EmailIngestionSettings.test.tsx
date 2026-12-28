import { describe, expect, it } from "vitest";
import { assignFilterToAccounts, emailOAuthQueryState, orphanedEmailCredentialIds, removeFilterFromAccounts } from "./EmailIngestionSettings.js";

describe("email filter removal state", () => {
  it("removes a deleted filter from every mailbox selection", () => {
    const accounts = [
      { id: "email_account_one", filterIds: ["email_filter_one", "email_filter_two"] },
      { id: "email_account_two", filterIds: ["email_filter_two"] },
    ] as any;
    expect(removeFilterFromAccounts(accounts, "email_filter_two").map((account) => account.filterIds)).toEqual([["email_filter_one"], []]);
  });

  it("applies a filter drawer mailbox selection without a second mailbox edit", () => {
    const accounts = [
      { id: "email_account_one", filterIds: [] },
      { id: "email_account_two", filterIds: ["email_filter_one"] },
    ] as any;
    expect(assignFilterToAccounts(accounts, "email_filter_one", ["email_account_one"]).map((account) => account.filterIds)).toEqual([["email_filter_one"], []]);
  });

  it("identifies credentials orphaned by removal or provider changes", () => {
    const previous = [
      { id: "email_account_gmail", credentialId: "email_credential_gmail" },
      { id: "email_account_shared", credentialId: "email_credential_shared" },
    ] as any;
    expect(orphanedEmailCredentialIds(previous, [
      { id: "email_account_gmail" },
      { id: "email_account_shared", credentialId: "email_credential_shared" },
    ] as any)).toEqual(["email_credential_gmail"]);
  });
});

describe("email OAuth return", () => {
  it("recognizes a provider-canceled OAuth return without treating it as connected", () => {
    expect(emailOAuthQueryState("?email_oauth=1&state=callback&error=access_denied")).toBe("cancelled");
    expect(emailOAuthQueryState("?email_oauth=1&state=callback&code=authorization-code")).toBe("complete");
    expect(emailOAuthQueryState("?email_oauth=1&state=callback")).toBe("none");
  });
});
