import { z } from "zod";
import type { Incident } from "./fabric.js";
import type { ProviderObjectReference } from "./runtime.js";

/** Read-only reconciliation of an open review request containing the clean worktree head. */
export type PublishedChangeLookup = (input: {
  incident: Incident;
  binding: ProviderBinding;
  branch: string;
  baseBranch: string;
  workingDirectory: string;
  signal?: AbortSignal;
}) => Promise<{ reference: ProviderObjectReference; headRevision: string } | undefined>;

const ProviderOrganizationIdSchema = z.string()
  .regex(/^org_[\w.-]+$/)
  .max(120);

export const ProviderAdapterIdSchema = z.enum([
  "github",
  "jira",
  "azure-devops",
  "bitbucket",
]);
export type ProviderAdapterId = z.infer<typeof ProviderAdapterIdSchema>;

export const ProviderCapabilitySchema = z.enum([
  "repository-resolution",
  "checkout-materialization",
  "duplicate-search",
  "issue-operations",
  "change-publication",
  "reference-status",
  "authentication-probe",
]);
export type ProviderCapability = z.infer<typeof ProviderCapabilitySchema>;

export const ProviderRegistrationIdSchema = z.string()
  .regex(/^prg_[\w.-]+$/)
  .max(160);

export const ProviderBaseUrlSchema = z.string()
  .trim()
  .url()
  .superRefine((value, context) => {
    const parsed = new URL(value);
    if (parsed.protocol !== "https:") {
      context.addIssue({
        code: "custom",
        message: "Provider URLs must use HTTPS.",
      });
    }
    if (
      parsed.username
      || parsed.password
      || parsed.search
      || parsed.hash
      || (parsed.pathname !== "/" && parsed.pathname !== "")
    ) {
      context.addIssue({
        code: "custom",
        message: "Provider URLs must be credential-free HTTPS origins.",
      });
    }
  })
  .transform((value) => new URL(value).origin);

export const ProviderBindingSchema = z.object({
  adapterId: ProviderAdapterIdSchema,
  registrationId: ProviderRegistrationIdSchema.optional(),
  projectKey: z.string().trim().min(1).max(240).optional(),
  closeStatus: z.string().trim().min(1).max(240).optional(),
  baseUrl: ProviderBaseUrlSchema.optional(),
}).strict();
export type ProviderBinding = z.infer<typeof ProviderBindingSchema>;

export const ProviderRegistrationSchema = z.object({
  id: ProviderRegistrationIdSchema,
  organizationId: ProviderOrganizationIdSchema,
  adapterId: ProviderAdapterIdSchema,
  label: z.string().trim().min(1).max(160),
  baseUrl: ProviderBaseUrlSchema.optional(),
  organizationOrProject: z.string().trim().min(1).max(240).optional(),
  enabled: z.boolean().default(true),
  createdAt: z.string().datetime({ offset: true }),
  updatedAt: z.string().datetime({ offset: true }),
}).strict();
export type ProviderRegistration = z.infer<typeof ProviderRegistrationSchema>;

export const ProviderRegistrationInputSchema = z.object({
  id: ProviderRegistrationIdSchema.optional(),
  adapterId: ProviderAdapterIdSchema,
  label: z.string().trim().min(1).max(160),
  baseUrl: ProviderBaseUrlSchema.optional(),
  organizationOrProject: z.string().trim().min(1).max(240).optional(),
  enabled: z.boolean().default(true),
}).strict().superRefine((value, context) => {
  if (value.adapterId === "jira" && !value.baseUrl) {
    context.addIssue({
      code: "custom",
      path: ["baseUrl"],
      message: "A Jira registration requires its HTTPS site origin.",
    });
  }
  if (value.adapterId === "azure-devops" && !value.organizationOrProject) {
    context.addIssue({
      code: "custom",
      path: ["organizationOrProject"],
      message: "An Azure DevOps registration requires its organization.",
    });
  }
});
export type ProviderRegistrationInput = z.infer<
  typeof ProviderRegistrationInputSchema
>;

export const ProviderAuthenticationObservationSchema = z.object({
  adapterId: ProviderAdapterIdSchema,
  registrationId: ProviderRegistrationIdSchema.optional(),
  capabilities: z.array(ProviderCapabilitySchema).max(20).default([]),
  authenticated: z.boolean(),
  accountLabel: z.string().trim().min(1).max(240).optional(),
  detail: z.string().trim().min(1).max(2_000),
}).strict();
export type ProviderAuthenticationObservation = z.infer<
  typeof ProviderAuthenticationObservationSchema
>;
