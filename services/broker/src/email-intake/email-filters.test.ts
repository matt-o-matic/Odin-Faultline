import { describe, expect, it } from "vitest";
import { EmailFilterSchema } from "@faultline/contracts";
import { collectAllowedEmailTargets, emailFilterMatches, validateSafeEmailRegex } from "./email-filters.js";

const target = { kind: "repository" as const, repositorySlug: "acme/app" };
const input = {
  senders: ["customer@example.com"],
  recipients: ["support@example.com"],
  subject: "Broken login",
  body: "The login is broken",
};

function filter(conditions: Record<string, unknown>) {
  return EmailFilterSchema.parse({
    id: "email_filter_test",
    label: "Test",
    target,
    ...conditions,
  });
}

describe("email routing filters", () => {
  it("requires a condition and accepts only bounded conservative email patterns", () => {
    expect(() => EmailFilterSchema.parse({
      id: "email_filter_empty",
      label: "empty",
      target,
    })).toThrow(/sender|recipient|subject|body|pattern/i);
    for (const pattern of ["missing-at", "two@@example.com", "white space@example.com", "user?@example.com", "user@example\\.com"])
      expect(() => filter({ senderPatterns: [pattern] })).toThrow(/email pattern|wildcard|exactly one|whitespace/i);
    expect(() => filter({ senderPatterns: Array.from({ length: 51 }, () => "*@example.com") })).toThrow(/50|too_big/i);
    for (const pattern of ["*@example.com", "developer@*", "developer@example.com"])
      expect(() => filter({ senderPatterns: [pattern] })).not.toThrow();
  });

  it("rejects unsupported subject and body RegExp extensions", () => {
    expect(() => validateSafeEmailRegex("(a+)+$"))
      .not.toThrow();
    expect(() => validateSafeEmailRegex("(a|aa)*$"))
      .not.toThrow();
    expect(() => validateSafeEmailRegex("a{2,}"))
      .not.toThrow();
    expect(() => validateSafeEmailRegex("a*a*a*b"))
      .not.toThrow();
    expect(() => validateSafeEmailRegex("(a)\\1"))
      .toThrow(/backreference/i);
    expect(() => validateSafeEmailRegex("error(?=timeout)"))
      .toThrow(/lookaround/i);
  });

  it("matches exact and wildcard email patterns case-insensitively with literal dots", () => {
    expect(emailFilterMatches(filter({ senderPatterns: ["Customer@Example.com"] }), input)).toBe(true);
    expect(emailFilterMatches(filter({ senderPatterns: ["*@example.com"] }), input)).toBe(true);
    expect(emailFilterMatches(filter({ senderPatterns: ["customer@*"] }), input)).toBe(true);
    expect(emailFilterMatches(filter({ senderPatterns: ["*@other.com"] }), input)).toBe(false);
    expect(emailFilterMatches(filter({ senderPatterns: ["*@example.com"] }), {
      ...input,
      senders: ["customer@exampleXcom"],
    })).toBe(false);
  });

  it("ORs populated subject and body conditions while requiring configured address groups", () => {
    const routed = filter({
      senderPatterns: ["*@other.com", "customer@*"],
      recipientPatterns: ["alerts@example.com", "support@*"],
      subjectPattern: "broken",
      bodyPattern: "login",
    });
    expect(emailFilterMatches(routed, {
      ...input,
      recipients: ["other@example.com", "SUPPORT@EXAMPLE.COM"],
    })).toBe(true);
    expect(emailFilterMatches(routed, { ...input, subject: "Feature request" })).toBe(true);
    expect(emailFilterMatches(routed, { ...input, subject: "Feature request", body: "No matching content" })).toBe(false);
    expect(emailFilterMatches(routed, { ...input, recipients: ["other@example.com"] })).toBe(false);
  });

  it("disregards a blank subject or body condition instead of treating it as a wildcard", () => {
    const bodyOnly = filter({ bodyPattern: "login" });
    expect(emailFilterMatches(bodyOnly, { ...input, subject: "Anything" })).toBe(true);
    expect(emailFilterMatches(bodyOnly, { ...input, subject: "login", body: "No match" })).toBe(false);

    const subjectOnly = filter({ subjectPattern: "broken" });
    expect(emailFilterMatches(subjectOnly, { ...input, body: "Anything" })).toBe(true);
    expect(emailFilterMatches(subjectOnly, { ...input, subject: "Feature request", body: "broken" })).toBe(false);
  });

  it("deduplicates normalized addresses case-insensitively and bounds expanded address lists", () => {
    const repeated = Array.from(
      { length: 500 },
      () => "Customer@Example.com customer@example.com",
    );
    expect(emailFilterMatches(filter({ senderPatterns: ["customer@example.com"] }), {
      ...input,
      senders: repeated,
    })).toBe(true);

    const expanded = Array.from(
      { length: 251 },
      (_, index) => `first${index}@example.com second${index}@example.com`,
    );
    expect(() => emailFilterMatches(filter({ senderPatterns: ["*@example.com"] }), {
      ...input,
      senders: expanded,
    })).toThrow(/bounded normalization/i);
  });

  it("accepts long decoded recipient headers within the aggregate bound", () => {
    const recipientHeader = [
      ...Array.from(
        { length: 20 },
        (_, index) => `Long Recipient Display Name ${index} <person${index}@example.com>`,
      ),
      "Target Recipient <later@example.com>",
    ].join(", ");
    expect(recipientHeader.length).toBeGreaterThan(320);
    expect(emailFilterMatches(filter({ recipientPatterns: ["later@example.com"] }), {
      ...input,
      recipients: [recipientHeader],
    })).toBe(true);
  });

  it("rejects aggregate sender and recipient identity input beyond 200,000 characters", () => {
    expect(() => emailFilterMatches(filter({ recipientPatterns: ["*@example.com"] }), {
      ...input,
      senders: ["a".repeat(100_001)],
      recipients: ["b".repeat(100_000)],
    })).toThrow(/bounded normalization/i);
  });

  it("keeps deprecated recipient regexes active for legacy revisions", () => {
    const legacy = filter({ recipientPattern: "support@example\\.com" });
    expect(legacy.senderPatterns).toEqual([]);
    expect(legacy.recipientPatterns).toEqual([]);
    expect(emailFilterMatches(legacy, input)).toBe(true);
    expect(emailFilterMatches(legacy, { ...input, recipients: ["other@example.com"] })).toBe(false);
  });

  it("deduplicates allowed targets across matching filters", () => {
    const filters = EmailFilterSchema.array().parse([
      { id: "email_filter_one", label: "recipient", recipientPatterns: ["support@example.com"], target },
      { id: "email_filter_two", label: "subject", subjectPattern: "broken", target: { kind: "repository", repositorySlug: "acme/app" } },
      { id: "email_filter_three", label: "other", bodyPattern: "different", target: { kind: "repository", repositorySlug: "acme/other" } },
    ]);
    const result = collectAllowedEmailTargets(filters, input, (target) => target.kind === "repository"
      ? { id: target.repositorySlug, label: target.repositorySlug, repositorySlug: target.repositorySlug }
      : undefined);
    expect(result.matches).toHaveLength(2);
    expect(result.targets.map((target) => target.repositorySlug)).toEqual(["acme/app"]);
  });
});
