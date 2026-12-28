import {
  EmailIntakeRecordSchema,
  type EmailFilterAssessment,
  type EmailIngestionConfiguration,
  type EmailIntakeRecord,
} from "@faultline/contracts";
import type { BrokerStore } from "../store.js";
import { emailFilterAssessment } from "./email-review-service.js";

export const EMAIL_FILTER_DRY_RUN_WINDOW_DAYS = 7;
export const EMAIL_FILTER_DRY_RUN_MAX_INTAKES = 500;

type EmailConfigurationView = Awaited<ReturnType<BrokerStore["listEmailConfiguration"]>>;

/**
 * - matched: both the current and the proposed filters route the email.
 * - caught: only the proposed filters route it.
 * - suppressed: only the current filters route it.
 * - unmatched: neither does.
 */
export type EmailFilterDryRunOutcome = "matched" | "caught" | "suppressed" | "unmatched";

export interface EmailFilterDryRunItem {
  intakeId: string;
  accountId: string;
  sender: string;
  subject: string;
  receivedAt: string;
  status: EmailIntakeRecord["status"];
  outcome: EmailFilterDryRunOutcome;
  targetsChanged: boolean;
  current: EmailFilterAssessment["matches"];
  proposed: EmailFilterAssessment["matches"];
}

export interface EmailFilterDryRunResult {
  window: { since: string; until: string; days: number; maximumIntakes: number };
  currentRevisionId: string;
  truncated: boolean;
  totals: Record<EmailFilterDryRunOutcome, number> & {
    evaluated: number;
    targetsChanged: number;
  };
  items: EmailFilterDryRunItem[];
}

/**
 * Newest intakes received inside the window, with full normalized bodies so
 * body patterns evaluate exactly as the worker would. Reads only.
 */
export async function recentEmailIntakesForDryRun(
  store: Pick<BrokerStore, "backend">,
  organizationId: string,
  since: string,
): Promise<{ intakes: EmailIntakeRecord[]; truncated: boolean }> {
  const documents = store.backend.listEmailIntakeDocuments
    ? await store.backend.listEmailIntakeDocuments(
        organizationId,
        EMAIL_FILTER_DRY_RUN_MAX_INTAKES + 1,
        false,
      )
    : ((await store.backend.read({ organizationId, collections: ["emailIntakes"] })) as {
        emailIntakes?: unknown[];
      }).emailIntakes ?? [];
  const intakes = documents.flatMap((document) => {
    const parsed = EmailIntakeRecordSchema.safeParse(document);
    return parsed.success && parsed.data.organizationId === organizationId
      ? [parsed.data]
      : [];
  })
    .filter((intake) => Date.parse(intakeTime(intake)) >= Date.parse(since))
    .sort((left, right) => Date.parse(intakeTime(right)) - Date.parse(intakeTime(left)));
  return {
    intakes: intakes.slice(0, EMAIL_FILTER_DRY_RUN_MAX_INTAKES),
    truncated: intakes.length > EMAIL_FILTER_DRY_RUN_MAX_INTAKES,
  };
}

/** Evaluates current and proposed filters side by side. Pure. */
export function dryRunEmailFilters(input: {
  intakes: EmailIntakeRecord[];
  current: EmailConfigurationView;
  proposed: EmailIngestionConfiguration;
  evaluatedAt: string;
  since: string;
  truncated: boolean;
}): EmailFilterDryRunResult {
  const proposedConfiguration: EmailConfigurationView = {
    ...input.current,
    accounts: input.proposed.accounts,
    filters: input.proposed.filters,
  };
  const assess = (configuration: EmailConfigurationView, intake: EmailIntakeRecord) => {
    const account = configuration.accounts.find((candidate) => candidate.id === intake.accountId);
    const filters = account
      ? configuration.filters.filter((filter) => account.filterIds.includes(filter.id))
      : [];
    return emailFilterAssessment(intake, filters, configuration, input.evaluatedAt).matches;
  };
  const totals = { evaluated: 0, matched: 0, caught: 0, suppressed: 0, unmatched: 0, targetsChanged: 0 };
  const items = input.intakes.map((intake): EmailFilterDryRunItem => {
    const current = assess(input.current, intake);
    const proposed = assess(proposedConfiguration, intake);
    const outcome: EmailFilterDryRunOutcome = current.length
      ? proposed.length ? "matched" : "suppressed"
      : proposed.length ? "caught" : "unmatched";
    const targets = (matches: EmailFilterAssessment["matches"]) =>
      [...new Set(matches.map((match) => match.repositorySlug))].sort().join("\n");
    const targetsChanged = targets(current) !== targets(proposed);
    totals.evaluated += 1;
    totals[outcome] += 1;
    if (targetsChanged) totals.targetsChanged += 1;
    return {
      intakeId: intake.id,
      accountId: intake.accountId,
      sender: intake.sender,
      subject: intake.subject.slice(0, 300),
      receivedAt: intakeTime(intake),
      status: intake.status,
      outcome,
      targetsChanged,
      current,
      proposed,
    };
  });
  return {
    window: {
      since: input.since,
      until: input.evaluatedAt,
      days: EMAIL_FILTER_DRY_RUN_WINDOW_DAYS,
      maximumIntakes: EMAIL_FILTER_DRY_RUN_MAX_INTAKES,
    },
    currentRevisionId: input.current.revisionId,
    truncated: input.truncated,
    totals,
    items,
  };
}

function intakeTime(intake: Pick<EmailIntakeRecord, "receivedAt" | "createdAt">): string {
  return intake.receivedAt ?? intake.createdAt;
}
