import { z } from "zod";
import {
  IncidentClosureCodeSchema,
  SeveritySchema,
  type IncidentActions,
  type IncidentDetail,
} from "@faultline/contracts";
import type { BridgeRequest } from "./bridge.js";
import {
  allow,
  deny,
  expectedUpdatedAt,
  fromResponse,
  gatedWrite,
  id,
  idempotencyKey,
  incidentUpdatedAt,
  tool,
  write,
  type McpToolContext,
  type McpToolDefinition,
  type McpToolResult,
} from "./tool-kit.js";

const writeBase = { idempotencyKey, expectedUpdatedAt };
const incidentInput = z.object({ incidentId: id("Incident id, e.g. inc_…"), ...writeBase }).strict();

/** Reads the incident (404 across tenants), applies the gate, then calls the route. */
function incidentWrite(
  context: McpToolContext,
  input: { incidentId: string; idempotencyKey: string; expectedUpdatedAt?: string },
  gate: (detail: IncidentDetail) => { allowed: boolean; reason: string },
  request: (detail: IncidentDetail) => BridgeRequest,
): Promise<McpToolResult> {
  return gatedWrite<IncidentDetail>(context, input, {
    read: { method: "GET", route: "/api/incidents/:id", params: { id: input.incidentId } },
    updatedAt: (detail) => incidentUpdatedAt(detail.incident),
    gate,
    request: (detail) => {
      const call = request(detail);
      return { ...call, params: { id: input.incidentId, ...call.params } };
    },
  });
}

const correction = (detail: IncidentDetail, action: keyof IncidentActions) =>
  detail.actions?.[action] ?? deny("This incident offers no corrections.");
const noGate = () => allow("The route checks this change.");

export const incidentTools: McpToolDefinition[] = [
  tool({
    name: "create_incident",
    title: "Create incident",
    description: "Report a new incident for a configured repository. It goes through normal intake, so it may group into an existing incident (groupedIntoExisting) and is triaged normally. Starting an investigation is a separate launch_investigation call; attach screenshots with attach_incident_file.",
    input: z.object({
      repositorySlug: z.string().regex(/^[\w.-]+\/[\w.-]+$/).describe("A repository already configured in Faultline (owner/name)."),
      description: z.string().trim().min(1).max(19_000),
      title: z.string().trim().min(1).max(200).regex(/^[^\r\n]*$/, "A title is a single line.").optional(),
      service: z.string().trim().min(1).max(120).optional(),
      severity: SeveritySchema.optional(),
      environment: z.string().trim().min(1).max(80).optional(),
      idempotencyKey,
    }).strict(),
    ...write(),
    routes: ["POST /api/incidents"],
    async run(context, { idempotencyKey: key, ...body }) {
      return fromResponse(await context.call({
        method: "POST",
        route: "/api/incidents",
        body,
        idempotencyKey: context.mutationKey(key),
      }));
    },
  }),
  tool({
    name: "attach_incident_file",
    title: "Attach file to incident",
    description: "Add a PNG, JPEG, GIF, WebP, or PDF (up to 20 MiB) to an incident. Add-only: nothing is replaced or removed; the same file twice is one attachment. Files are malware-scanned and refused when scanning is unavailable.",
    input: incidentInput.extend({
      filename: z.string().trim().min(1).max(240).regex(/^[^/\\]+$/, "No path separators."),
      contentBase64: z.string().min(4).max(28 * 1024 * 1024).describe("The file content, standard base64."),
    }).strict(),
    ...write(),
    routes: ["GET /api/incidents/:id", "POST /api/incidents/:id/attachments"],
    run: (context, input) => incidentWrite(context, input, noGate, () => ({
      method: "POST",
      route: "/api/incidents/:id/attachments",
      body: { filename: input.filename, contentBase64: input.contentBase64 },
    })),
  }),
  tool({
    name: "close_incident",
    title: "Close incident",
    description: "Close an incident with a closure code. For a false positive use not-an-issue (the default). Closed incidents can be reopened.",
    input: incidentInput.extend({
      code: IncidentClosureCodeSchema.default("not-an-issue"),
      note: z.string().trim().min(1).max(2_000).optional(),
    }).strict(),
    ...write(),
    routes: ["GET /api/incidents/:id", "POST /api/incidents/:id/close"],
    run: (context, input) => incidentWrite(context, input,
      (detail) => detail.incident.state === "closed" ? deny("The incident is already closed.") : allow("Close the incident."),
      () => ({ method: "POST", route: "/api/incidents/:id/close", body: { code: input.code, ...(input.note ? { note: input.note } : {}) } })),
  }),
  tool({
    name: "reopen_incident",
    title: "Reopen incident",
    description: "Reopen a closed incident.",
    input: incidentInput,
    ...write(),
    routes: ["GET /api/incidents/:id", "POST /api/incidents/:id/reopen"],
    run: (context, input) => incidentWrite(context, input,
      (detail) => detail.incident.state === "closed" ? allow("Reopen the incident.") : deny("Only a closed incident can be reopened."),
      () => ({ method: "POST", route: "/api/incidents/:id/reopen" })),
  }),
  tool({
    name: "acknowledge_incident",
    title: "Acknowledge incident",
    description: "Mark an incident as acknowledged by you.",
    input: incidentInput,
    ...write(),
    routes: ["GET /api/incidents/:id", "POST /api/incidents/:id/acknowledge"],
    run: (context, input) => incidentWrite(context, input, noGate,
      () => ({ method: "POST", route: "/api/incidents/:id/acknowledge" })),
  }),
  tool({
    name: "merge_into_suggestion",
    title: "Merge into suggested duplicate",
    description: "Accept the incident's active possible-duplicate suggestion and collapse it under that incident.",
    input: incidentInput,
    ...write(),
    routes: ["GET /api/incidents/:id", "POST /api/incidents/:id/merge"],
    run: (context, input) => incidentWrite(context, input, (detail) => correction(detail, "merge"),
      (detail) => ({
        method: "POST",
        route: "/api/incidents/:id/merge",
        body: { otherIncidentId: detail.incident.duplicateSuggestion?.incidentId ?? "" },
      })),
  }),
  tool({
    name: "mark_incident_duplicate",
    title: "Mark incident duplicate",
    description: "Collapse this incident under a primary incident you choose (it resolves to that incident's cluster primary).",
    input: incidentInput.extend({ primaryIncidentId: id("The incident this one duplicates.") }).strict(),
    ...write(),
    routes: ["GET /api/incidents/:id", "POST /api/incidents/:id/mark-duplicate"],
    run: (context, input) => incidentWrite(context, input, (detail) => correction(detail, "markDuplicate"),
      () => ({ method: "POST", route: "/api/incidents/:id/mark-duplicate", body: { otherIncidentId: input.primaryIncidentId } })),
  }),
  tool({
    name: "separate_incident",
    title: "Separate incident",
    description: "Restore a collapsed incident as its own top-level incident, or detach one grouped fingerprint so its next occurrence opens a new incident.",
    input: incidentInput.extend({ fingerprint: z.string().trim().min(1).max(160).optional() }).strict(),
    ...write(),
    routes: ["GET /api/incidents/:id", "POST /api/incidents/:id/separate"],
    run: (context, input) => incidentWrite(context, input, (detail) => correction(detail, "separate"),
      () => ({ method: "POST", route: "/api/incidents/:id/separate", body: input.fingerprint ? { fingerprint: input.fingerprint } : {} })),
  }),
  tool({
    name: "dismiss_duplicate_suggestion",
    title: "Dismiss duplicate suggestion",
    description: "Dismiss the incident's active possible-duplicate suggestion.",
    input: incidentInput,
    ...write(),
    routes: ["GET /api/incidents/:id", "POST /api/incidents/:id/dismiss-suggestion"],
    run: (context, input) => incidentWrite(context, input, (detail) => correction(detail, "dismissSuggestion"),
      () => ({ method: "POST", route: "/api/incidents/:id/dismiss-suggestion" })),
  }),
  tool({
    name: "set_incident_repository",
    title: "Set incident repository",
    description: "Override which configured repository an incident belongs to, or null to clear the override.",
    input: incidentInput.extend({ repositorySlug: z.string().regex(/^[\w.-]+\/[\w.-]+$/).nullable() }).strict(),
    ...write(),
    routes: ["GET /api/incidents/:id", "PATCH /api/incidents/:id/repository"],
    run: (context, input) => incidentWrite(context, input, noGate,
      () => ({ method: "PATCH", route: "/api/incidents/:id/repository", body: { repositorySlug: input.repositorySlug } })),
  }),
  tool({
    name: "suppress_event_signature",
    title: "Suppress event signature",
    description: "Hide future events with this incident's event signature. Call get_suppression_preview first; the signature must match it. Reversible with revoke_suppression.",
    input: incidentInput.extend({
      signature: z.string().regex(/^[0-9a-f]{16}$/).describe("The signature from get_suppression_preview."),
      reason: z.string().trim().min(3).max(2_000),
      owner: z.string().trim().min(1).max(240).describe("Who owns this suppression."),
      expiresAt: z.string().datetime({ offset: true }).optional(),
    }).strict(),
    ...write({ destructive: true }),
    routes: ["GET /api/incidents/:id", "POST /api/incidents/:id/suppressions"],
    run: (context, input) => incidentWrite(context, input, noGate, () => ({
      method: "POST",
      route: "/api/incidents/:id/suppressions",
      body: {
        signature: input.signature,
        reason: input.reason,
        owner: input.owner,
        ...(input.expiresAt ? { expiresAt: input.expiresAt } : {}),
      },
    })),
  }),
  tool({
    name: "revoke_suppression",
    title: "Revoke suppression",
    description: "Lift an event signature suppression so matching events surface again.",
    input: incidentInput.extend({
      suppressionId: id("Suppression id from get_suppression_preview."),
      reason: z.string().trim().min(3).max(2_000),
    }).strict(),
    ...write(),
    routes: ["GET /api/incidents/:id", "POST /api/incidents/:id/suppressions/:suppressionId/revoke"],
    run: (context, input) => incidentWrite(context, input, noGate, () => ({
      method: "POST",
      route: "/api/incidents/:id/suppressions/:suppressionId/revoke",
      params: { suppressionId: input.suppressionId },
      body: { reason: input.reason },
    })),
  }),
  tool({
    name: "refresh_pr_status",
    title: "Check PR now",
    description: "Ask the owning station to check the incident's pull request on GitHub now. Poll the result with get_pr_check_status.",
    input: incidentInput,
    ...write({ openWorld: true }),
    routes: ["GET /api/incidents/:id", "POST /api/incidents/:id/pull-request/refresh"],
    run: (context, input) => incidentWrite(context, input,
      (detail) => detail.incident.pullRequestUrl || detail.investigation?.providerReferences.some((reference) => reference.kind === "pull-request")
        ? allow("Check the recorded pull request.")
        : deny("This incident has no recorded pull request."),
      () => ({ method: "POST", route: "/api/incidents/:id/pull-request/refresh" })),
  }),
];
