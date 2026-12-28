import { describe, expect, it } from "vitest";
import { EmailFilterSchema, EmailReprocessRequestSchema } from "./email-incident-ingestion.js";

const target = { kind: "repository" as const, repositorySlug: "acme/app" };

describe("email routing filter contract", () => {
  it("preserves a deprecated recipient regex when reading an old revision", () => {
    const parsed = EmailFilterSchema.parse({
      id: "email_filter_legacy",
      label: "Legacy",
      recipientPattern: "support@example\\.com",
      target,
    });
    expect(parsed).toMatchObject({
      senderPatterns: [],
      recipientPatterns: [],
      recipientPattern: "support@example\\.com",
    });
  });

  it("rejects unbounded or non-email pattern entries", () => {
    expect(() => EmailFilterSchema.parse({
      id: "email_filter_invalid",
      label: "Invalid",
      senderPatterns: ["user[0-9]+@example.com"],
      target,
    })).toThrow(/email pattern|wildcard/i);
    expect(() => EmailFilterSchema.parse({
      id: "email_filter_too_many",
      label: "Too many",
      recipientPatterns: Array.from({ length: 51 }, () => "*@example.com"),
      target,
    })).toThrow();
  });
});

describe("email reprocess request contract", () => {
  it("uses 50 messages as a default without treating it as a maximum", () => {
    const base = {
      mode: "lookback" as const,
      accountIds: ["email_account_one"],
      startAt: "2026-08-01T00:00:00.000Z",
      endAt: "2026-08-11T00:00:00.000Z",
    };

    expect(EmailReprocessRequestSchema.parse(base).maxMessages).toBe(50);
    expect(EmailReprocessRequestSchema.parse({ ...base, maxMessages: 250 }).maxMessages).toBe(250);
  });
});
