import { z } from "zod";
import {
  EmailFilterSchema,
  MonitorSourceDefinitionSchema,
  type EmailAccountConfig,
  type EmailFilter,
} from "@faultline/contracts";
import { MCP_WRITE_SCOPE } from "../oauth/scopes.js";
import {
  errorResult,
  fromResponse,
  id,
  idempotencyKey,
  internalMutationKey,
  tool,
  write,
  type McpToolContext,
  type McpToolDefinition,
} from "./tool-kit.js";

/**
 * Email intake is tenant-admin territory (email-intake:manage), which only
 * the write scope's ceiling includes, so even its read-only tools require
 * `faultline.write`. Their annotations still say they change nothing.
 */
const ADMIN_READ = {
  scope: MCP_WRITE_SCOPE,
  annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
} as const;

interface EmailConfigurationResponse {
  revisionId: string;
  accounts: EmailAccountConfig[];
  filters: EmailFilter[];
  confidenceThreshold: number;
  attachmentLimits: unknown;
  repositories?: Array<{ slug: string }>;
}

const proposal = {
  filters: z.array(EmailFilterSchema).max(500)
    .describe("The complete proposed filter list; it replaces the current list."),
  accountFilters: z.array(z.object({
    accountId: z.string().trim().min(1).max(160),
    filterIds: z.array(z.string().trim().min(1).max(140)).max(200),
  }).strict()).max(50).optional()
    .describe("Which filters each mailbox account uses. Accounts not listed keep their current filters, minus any you removed."),
};

async function currentEmailConfiguration(context: McpToolContext) {
  const response = await context.call({ method: "GET", route: "/api/email-ingestion" });
  return { response, configuration: response.status === 200 ? response.json<EmailConfigurationResponse>() : undefined };
}

/** The full emailIngestion object the configuration routes require. */
function proposedEmailIngestion(
  current: EmailConfigurationResponse,
  input: { filters: EmailFilter[]; accountFilters?: Array<{ accountId: string; filterIds: string[] }> },
) {
  const filterIds = new Set(input.filters.map((filter) => filter.id));
  const overrides = new Map(input.accountFilters?.map((entry) => [entry.accountId, entry.filterIds]));
  return {
    accounts: current.accounts.map((account) => ({
      ...account,
      filterIds: overrides.get(account.id) ?? account.filterIds.filter((filterId) => filterIds.has(filterId)),
    })),
    filters: input.filters,
    confidenceThreshold: current.confidenceThreshold,
    attachmentLimits: current.attachmentLimits,
  };
}

export const intakeTools: McpToolDefinition[] = [
  tool({
    name: "get_email_filters",
    title: "Get email filters",
    description: "Current email routing filters, which mailbox accounts use them, and the configuration revisionId that update_email_filters needs. Tenant administrators only.",
    input: z.object({}).strict(),
    ...ADMIN_READ,
    routes: ["GET /api/email-ingestion"],
    async run(context) {
      return fromResponse(await context.call({ method: "GET", route: "/api/email-ingestion" }), (body: EmailConfigurationResponse) => ({
        revisionId: body.revisionId,
        filters: body.filters,
        accounts: body.accounts.map((account) => ({
          id: account.id,
          label: account.label,
          adapterId: account.adapterId,
          enabled: account.enabled,
          filterIds: account.filterIds,
        })),
        confidenceThreshold: body.confidenceThreshold,
        repositories: body.repositories?.map((repository) => repository.slug),
      }));
    },
  }),
  tool({
    name: "list_email_intakes",
    title: "List incoming emails",
    description: "Recent incoming emails and what intake did with each. Tenant administrators only.",
    input: z.object({ limit: z.number().int().min(1).max(500).default(100) }).strict(),
    ...ADMIN_READ,
    routes: ["GET /api/email-ingestion/intakes"],
    async run(context, input) {
      return fromResponse(await context.call({ method: "GET", route: "/api/email-ingestion/intakes", query: { limit: input.limit } }));
    },
  }),
  tool({
    name: "get_email_intake",
    title: "Get incoming email",
    description: "One incoming email with its classification, filter assessment, attachments, and created incidents. Tenant administrators only.",
    input: z.object({ intakeId: id("Email intake id.") }).strict(),
    ...ADMIN_READ,
    routes: ["GET /api/email-ingestion/intakes/:id"],
    async run(context, input) {
      return fromResponse(await context.call({ method: "GET", route: "/api/email-ingestion/intakes/:id", params: { id: input.intakeId } }));
    },
  }),
  tool({
    name: "test_email_filter_sample",
    title: "Test email filters on a sample",
    description: "Evaluate filters against a sample sender, recipients, subject, and body. Saves nothing.",
    input: z.object({
      filters: z.array(EmailFilterSchema).max(500),
      senders: z.array(z.string().max(320)).max(50),
      recipients: z.array(z.string().max(320)).max(50),
      subject: z.string().max(200_000),
      body: z.string().max(200_000),
    }).strict(),
    ...ADMIN_READ,
    routes: ["POST /api/email-ingestion/filters/test"],
    async run(context, input) {
      return fromResponse(await context.call({
        method: "POST",
        route: "/api/email-ingestion/filters/test",
        body: input,
        idempotencyKey: internalMutationKey(),
      }));
    },
  }),
  tool({
    name: "dry_run_email_filters",
    title: "Dry-run proposed email filters",
    description: "Evaluate a proposed filter list against the last 7 days of incoming email (up to 500 messages) and compare it with the current filters. Saves nothing.",
    input: z.object(proposal).strict(),
    ...ADMIN_READ,
    routes: ["GET /api/email-ingestion", "POST /api/email-ingestion/filters/dry-run"],
    async run(context, input) {
      const { response, configuration } = await currentEmailConfiguration(context);
      if (!configuration) return fromResponse(response);
      return fromResponse(await context.call({
        method: "POST",
        route: "/api/email-ingestion/filters/dry-run",
        body: { emailIngestion: proposedEmailIngestion(configuration, input) },
      }));
    },
  }),
  tool({
    name: "update_email_filters",
    title: "Update email filters",
    description: "Replace the email routing filters. Requires the revisionId from get_email_filters; refused if the configuration changed since. Run dry_run_email_filters first.",
    input: z.object({
      ...proposal,
      expectedRevisionId: z.string().trim().min(1).max(160),
      auditReason: z.string().trim().min(3).max(500).optional(),
      idempotencyKey,
    }).strict(),
    ...write(),
    routes: ["GET /api/email-ingestion", "PUT /api/email-ingestion/configuration"],
    async run(context, input) {
      const { response, configuration } = await currentEmailConfiguration(context);
      if (!configuration) return fromResponse(response);
      if (configuration.revisionId !== input.expectedRevisionId
        && !await context.receiptExists(input.idempotencyKey)) {
        return errorResult("The configuration changed since you read it. Read the filters again.", {
          refused: true,
          currentRevisionId: configuration.revisionId,
        });
      }
      return fromResponse(await context.call({
        method: "PUT",
        route: "/api/email-ingestion/configuration",
        body: {
          expectedRevisionId: input.expectedRevisionId,
          auditReason: input.auditReason ?? "Email filters updated through the Faultline MCP server.",
          emailIngestion: proposedEmailIngestion(configuration, input),
        },
        idempotencyKey: context.mutationKey(input.idempotencyKey),
      }), (state) => ({ revisionId: state.revisionId ?? state.desiredState?.revisionId, saved: true }));
    },
  }),
  tool({
    name: "save_log_source",
    title: "Save log source",
    description: "Create or replace a monitor log source (source selection). Requires the revisionId from list_log_sources; refused if the configuration changed since.",
    input: z.object({
      source: MonitorSourceDefinitionSchema,
      expectedRevisionId: z.string().trim().min(1).max(160),
      idempotencyKey,
    }).strict(),
    ...write(),
    routes: ["PUT /api/configuration/sources"],
    async run(context, input) {
      return fromResponse(await context.call({
        method: "PUT",
        route: "/api/configuration/sources",
        body: input.source,
        ifMatch: input.expectedRevisionId,
        idempotencyKey: context.mutationKey(input.idempotencyKey),
      }), (state) => ({ revisionId: state.revisionId, saved: true }));
    },
  }),
];
