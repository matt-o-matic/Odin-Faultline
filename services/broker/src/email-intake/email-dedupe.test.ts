import { describe, expect, it } from "vitest";
import { EmailDeliveryDeduper } from "./email-dedupe.js";

const identity = (accountId = "email_account_one") => ({ organizationId: "org_alpha", accountId: accountId as "email_account_one", providerMessageId: "provider-1", messageId: "<one@example.com>", senderIdentity: "sender@example.com" });

describe("email delivery dedupe", () => {
  it("deduplicates before downstream processing and aliases RFC delivery across accounts", () => {
    const deduper = new EmailDeliveryDeduper();
    expect(deduper.record("email_receipt_one", identity())).toEqual({ state: "new" });
    expect(deduper.record("email_receipt_two", { ...identity("email_account_two"), providerMessageId: "other-provider-id" })).toEqual({ state: "duplicate", canonicalReceiptId: "email_receipt_one" });
    expect(deduper.record("email_receipt_three", { ...identity(), messageId: "<different@example.com>" })).toEqual({ state: "duplicate", canonicalReceiptId: "email_receipt_one" });
  });
});
