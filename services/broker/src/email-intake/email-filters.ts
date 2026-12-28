import {
  EmailFilterSchema,
  type EmailFilter,
  type EmailRoutingTarget,
} from "@faultline/contracts";
import { RE2 } from "re2-wasm";

const MAX_INPUT_LENGTH = 200_000;
const MAX_ADDRESS_COUNT = 500;
const EMAIL_ADDRESS = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+/gu;

/**
 * RE2 evaluates patterns in linear time and rejects the non-regular features
 * (backreferences and lookarounds) that are unsafe for mailbox content. Keep
 * the explicit syntax checks here so the published filter contract remains
 * clear even if the dependency changes its parser behavior.
 */
export function validateSafeEmailRegex(source: string): void {
  if (source.length === 0 || source.length > 500) {
    throw new Error("Email filter patterns must contain 1-500 characters.");
  }
  if (/[\u0000-\u001f\u007f]/u.test(source)) {
    throw new Error("Email filter patterns cannot contain control characters.");
  }
  if (/\\(?:[1-9][0-9]*|k<|k')/u.test(source)) {
    throw new Error("Backreferences are not allowed in email filter patterns.");
  }
  if (/\(\?(?:[=!<:]|<[=!])/u.test(source)) {
    throw new Error("Lookaround and inline RegExp extensions are not allowed in email filter patterns.");
  }
  try {
    // Compiling once here means invalid patterns fail configuration/publish
    // validation, never inside a mailbox polling loop. RE2 is deliberately
    // used for every subsequent match as well; native RegExp is never used
    // for operator-controlled patterns.
    // eslint-disable-next-line no-new
    new RE2(source, "iu");
  } catch {
    throw new Error("Email filter pattern is not a valid regular expression.");
  }
}

export function compileSafeEmailRegex(source: string): RE2 {
  validateSafeEmailRegex(source);
  return new RE2(source, "iu");
}

export interface EmailFilterInput {
  senders: string[];
  recipients: string[];
  subject: string;
  body: string;
}

export interface ResolvedEmailTarget {
  id: string;
  label: string;
  repositorySlug: string;
}

export interface EmailFilterMatch {
  filterId: string;
  target: ResolvedEmailTarget;
}

function normalizedEmailAddresses(values: readonly string[]): string[] {
  const normalized = new Set<string>();
  for (const value of values) {
    const matches = value.match(EMAIL_ADDRESS);
    for (const candidate of matches?.length ? matches : [value.trim()]) {
      if (!candidate) continue;
      normalized.add(candidate.toLowerCase());
      if (normalized.size > MAX_ADDRESS_COUNT)
        throw new Error("Email filter input exceeds the bounded normalization limit.");
    }
  }
  return [...normalized];
}

function emailAddressPatternMatches(pattern: string, address: string): boolean {
  const expected = pattern.toLowerCase();
  let patternIndex = 0;
  let addressIndex = 0;
  let wildcardIndex = -1;
  let wildcardAddressIndex = -1;
  while (addressIndex < address.length) {
    if (patternIndex < expected.length && expected[patternIndex] === address[addressIndex]) {
      patternIndex += 1;
      addressIndex += 1;
      continue;
    }
    if (patternIndex < expected.length && expected[patternIndex] === "*") {
      wildcardIndex = patternIndex;
      wildcardAddressIndex = addressIndex;
      patternIndex += 1;
      continue;
    }
    if (wildcardIndex >= 0) {
      patternIndex = wildcardIndex + 1;
      wildcardAddressIndex += 1;
      addressIndex = wildcardAddressIndex;
      continue;
    }
    return false;
  }
  while (expected[patternIndex] === "*") patternIndex += 1;
  return patternIndex === expected.length;
}

export function emailFilterMatches(filter: EmailFilter, input: EmailFilterInput): boolean {
  if (!filter.enabled) return false;
  const identityInputLength = input.senders.reduce((total, value) => total + value.length, 0)
    + input.recipients.reduce((total, value) => total + value.length, 0);
  if (input.senders.length > MAX_ADDRESS_COUNT
    || input.recipients.length > MAX_ADDRESS_COUNT
    || identityInputLength > MAX_INPUT_LENGTH
    || input.subject.length > MAX_INPUT_LENGTH
    || input.body.length > MAX_INPUT_LENGTH) {
    throw new Error("Email filter input exceeds the bounded normalization limit.");
  }
  const senders = normalizedEmailAddresses(input.senders);
  const recipients = normalizedEmailAddresses(input.recipients);
  const senderMatches = filter.senderPatterns.length === 0
    || filter.senderPatterns.some((pattern) =>
      senders.some((sender) => emailAddressPatternMatches(pattern, sender)));
  const recipientMatches = filter.recipientPatterns.length > 0
    ? filter.recipientPatterns.some((pattern) =>
        recipients.some((recipient) => emailAddressPatternMatches(pattern, recipient)))
    // Old revisions retain their RE2 recipient condition until an admin
    // explicitly replaces it with the canonical email-pattern list.
    : !filter.recipientPattern
      || compileSafeEmailRegex(filter.recipientPattern).test(input.recipients.join(","));
  const contentPatterns = [
    filter.subjectPattern
      ? compileSafeEmailRegex(filter.subjectPattern).test(input.subject)
      : undefined,
    filter.bodyPattern
      ? compileSafeEmailRegex(filter.bodyPattern).test(input.body)
      : undefined,
  ].filter((result): result is boolean => result !== undefined);
  return senderMatches
    && recipientMatches
    && (contentPatterns.length === 0 || contentPatterns.some(Boolean));
}

export function validateEmailFilters(filters: unknown): EmailFilter[] {
  const parsed = EmailFilterSchema.array().max(500).parse(filters);
  const ids = new Set<string>();
  for (const filter of parsed) {
    if (ids.has(filter.id)) throw new Error(`Email filter identifier ${filter.id} is duplicated.`);
    ids.add(filter.id);
    // senderPatterns and recipientPatterns are validated and matched as
    // bounded email globs; only deprecated recipientPattern compatibility and
    // the subject/body fields enter the RE2 path.
    for (const pattern of [filter.recipientPattern, filter.subjectPattern, filter.bodyPattern]) {
      if (pattern) validateSafeEmailRegex(pattern);
    }
  }
  return parsed;
}

export function collectAllowedEmailTargets(
  filters: readonly EmailFilter[],
  input: EmailFilterInput,
  resolveTarget: (target: EmailRoutingTarget) => ResolvedEmailTarget | undefined,
): { matches: EmailFilterMatch[]; targets: ResolvedEmailTarget[]; unmatched: boolean } {
  const matches: EmailFilterMatch[] = [];
  const byTarget = new Map<string, ResolvedEmailTarget>();
  for (const filter of filters) {
    if (!emailFilterMatches(filter, input)) continue;
    const target = resolveTarget(filter.target);
    // A service alias that is missing or ambiguous is intentionally not
    // guessed. The caller keeps the intake reviewable as unmatched/ambiguous.
    if (!target) continue;
    matches.push({ filterId: filter.id, target });
    byTarget.set(target.id, target);
  }
  return {
    matches,
    targets: [...byTarget.values()].slice(0, 100),
    unmatched: matches.length === 0,
  };
}
