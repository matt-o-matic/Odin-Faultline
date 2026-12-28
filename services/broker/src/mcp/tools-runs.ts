import { z } from "zod";
import {
  ADDRESS_REVIEWS_PROMPT,
  InvestigationEngineRouteOverrideSchema,
  verificationRepairFollowUp,
  type ApprovalDetail,
  type IncidentDetail,
  type RunActionAvailability,
  type RunDetail,
} from "@faultline/contracts";
import type { BridgeMethod, BridgeRequest } from "./bridge.js";
import { composedRunGates, runAction, RUN_TOOL_ACTIONS, type ActionRunTool } from "./run-tool-gates.js";
import {
  allow,
  deny,
  errorResult,
  expectedUpdatedAt,
  fromResponse,
  gatedWrite,
  id,
  idempotencyKey,
  incidentUpdatedAt,
  internalMutationKey,
  jsonResult,
  tool,
  write,
  type McpToolContext,
  type McpToolDefinition,
  type McpToolResult,
} from "./tool-kit.js";

const message = z.string().trim().min(1).max(4_000);
const writeBase = { idempotencyKey, expectedUpdatedAt };
const runInput = z.object({ runId: id("Run id, e.g. job_…"), ...writeBase }).strict();

const launchOptions = {
  combinedIncidentIds: z.array(z.string().trim().min(1).max(160)).max(9).optional()
    .describe("Other incidents to investigate in the same run (email siblings or related incidents)."),
  autoBabysitPr: z.boolean().optional().describe("Babysit the PR automatically when the run opens one; the console default is true."),
  preSteeringInstructions: z.string().trim().max(4_000).optional().describe("Guidance given to the engine before it starts."),
  repositorySlug: z.string().regex(/^[\w.-]+\/[\w.-]+$/).optional().describe("owner/name; required when the incident's repository is unmapped."),
  engineRoute: InvestigationEngineRouteOverrideSchema.nullable().optional()
    .describe("Engine route from get_launch_options (adapterId, modelId, reasoningEffort). null uses the default route."),
};

function launchBody(input: {
  combinedIncidentIds?: string[];
  autoBabysitPr?: boolean;
  preSteeringInstructions?: string;
  repositorySlug?: string;
  engineRoute?: { adapterId: string; modelId: string; reasoningEffort?: string } | null;
}) {
  return {
    ...(input.combinedIncidentIds?.length ? { combinedIncidentIds: input.combinedIncidentIds } : {}),
    ...(input.autoBabysitPr !== undefined ? { autoBabysitPr: input.autoBabysitPr } : {}),
    ...(input.preSteeringInstructions ? { preSteeringInstructions: input.preSteeringInstructions } : {}),
    ...(input.repositorySlug ? { repositorySlug: input.repositorySlug } : {}),
    ...(input.engineRoute !== undefined ? { engineRouteOverride: input.engineRoute } : {}),
  };
}

/** Reads the run, applies the gate, then calls the run route. */
function runWrite(
  context: McpToolContext,
  input: { runId: string; idempotencyKey: string; expectedUpdatedAt?: string },
  gate: (detail: RunDetail) => RunActionAvailability,
  request: (detail: RunDetail) => Omit<BridgeRequest, "params"> & { params?: Record<string, string> },
  project?: (body: any) => unknown,
): Promise<McpToolResult> {
  return gatedWrite<RunDetail>(context, input, {
    read: { method: "GET", route: "/api/jobs/:id", params: { id: input.runId } },
    updatedAt: (detail) => detail.job.updatedAt,
    gate,
    request: (detail) => ({ params: { id: input.runId }, ...request(detail) }),
    project,
  });
}

/** One run tool per projected action: same route, gate, and reason as the run banner. */
function actionTool(
  name: ActionRunTool,
  options: {
    title: string;
    description: string;
    method: BridgeMethod;
    route: string;
    body?: unknown;
    destructive?: boolean;
    openWorld?: boolean;
  },
): McpToolDefinition {
  return tool({
    name,
    title: options.title,
    description: options.description,
    input: runInput,
    ...write({ destructive: options.destructive, openWorld: options.openWorld }),
    routes: ["GET /api/jobs/:id", `${options.method} ${options.route}`],
    run: (context, input) => runWrite(
      context,
      input,
      (detail) => runAction(detail, RUN_TOOL_ACTIONS[name]),
      () => ({ method: options.method, route: options.route, ...(options.body !== undefined ? { body: options.body } : {}) }),
    ),
  });
}

/** Model changes are station commands; wait briefly for the station's answer. */
async function awaitCommand(context: McpToolContext, response: Awaited<ReturnType<McpToolContext["call"]>>): Promise<McpToolResult> {
  if (response.status !== 202) return fromResponse(response);
  const commandId = response.json<{ commandId?: string }>()?.commandId;
  if (!commandId) return fromResponse(response);
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    const command = await context.call({ method: "GET", route: "/api/commands/:id", params: { id: commandId } });
    const record = command.json<{ state?: string; result?: unknown; message?: string }>();
    if (command.status !== 200 || !record) return fromResponse(command);
    if (record.state === "succeeded") return jsonResult({ commandId, state: record.state, result: record.result });
    if (["failed", "rejected", "expired", "dead-letter", "cancelled"].includes(record.state ?? "")) {
      return errorResult(record.message ?? "The station could not complete the request.", { commandId, state: record.state });
    }
    await new Promise((resolve) => setTimeout(resolve, 750));
  }
  return jsonResult({ commandId, state: "pending", note: "The station has not answered yet; check it with get_command_status." });
}

export const runTools: McpToolDefinition[] = [
  tool({
    name: "launch_investigation",
    title: "Launch investigation",
    description: "Start an investigation of an incident, optionally grouping other incidents into the run, choosing the repository and the engine model/route (see get_launch_options), pre-steering the engine, and setting PR babysitting. Refused when the incident's manualStart is not allowed. GitHub writes follow the Hub's write mode.",
    input: z.object({ incidentId: id("Incident id."), ...writeBase, ...launchOptions }).strict(),
    ...write({ openWorld: true }),
    routes: ["GET /api/incidents/:id", "POST /api/incidents/:id/jobs"],
    run: (context, input) => gatedWrite<IncidentDetail>(context, input, {
      read: { method: "GET", route: "/api/incidents/:id", params: { id: input.incidentId } },
      updatedAt: (detail) => incidentUpdatedAt(detail.incident),
      gate: (detail) => detail.manualStart.allowed
        || (detail.manualStart.code === "repository-unmapped" && input.repositorySlug)
        ? allow(detail.manualStart.reason)
        : deny(detail.manualStart.reason),
      request: () => ({
        method: "POST",
        route: "/api/incidents/:id/jobs",
        params: { id: input.incidentId },
        body: launchBody(input),
      }),
    }),
  }),
  tool({
    name: "restart_investigation",
    title: "Restart investigation",
    description: "Requeue a blocked, cancelled, duplicate, or failed run. This repeats the duplicate search and engine work. Accepts the same launch options, including the engine model/route.",
    input: runInput.extend(launchOptions).strict(),
    ...write({ openWorld: true }),
    routes: ["GET /api/jobs/:id", "POST /api/jobs/:id/retry"],
    run: (context, input) => runWrite(
      context,
      input,
      (detail) => runAction(detail, "retry"),
      () => ({ method: "POST", route: "/api/jobs/:id/retry", body: launchBody(input) }),
    ),
  }),
  tool({
    name: "steer_run",
    title: "Steer running engine turn",
    description: "Fold guidance into the engine turn that is running now.",
    input: runInput.extend({ message }).strict(),
    ...write(),
    routes: ["GET /api/jobs/:id", "POST /api/jobs/:id/steer"],
    run: (context, input) => runWrite(context, input, (detail) => runAction(detail, "steer"),
      () => ({ method: "POST", route: "/api/jobs/:id/steer", body: { message: input.message } })),
  }),
  tool({
    name: "queue_follow_up",
    title: "Queue follow-up",
    description: "Send a follow-up prompt into the run's retained engine session when no turn is running.",
    input: runInput.extend({ message }).strict(),
    ...write(),
    routes: ["GET /api/jobs/:id", "POST /api/jobs/:id/follow-up"],
    run: (context, input) => runWrite(context, input, (detail) => runAction(detail, "followUp"),
      () => ({ method: "POST", route: "/api/jobs/:id/follow-up", body: { message: input.message } })),
  }),
  tool({
    name: "request_verification_repair",
    title: "Ask the engine to fix failed verification",
    description: "On a failed run, queue the same repair follow-up the console's \"Ask … to fix\" button sends, built from the latest failed verification evidence.",
    input: runInput,
    ...write(),
    routes: ["GET /api/jobs/:id", "POST /api/jobs/:id/follow-up"],
    run: (context, input) => runWrite(context, input, composedRunGates.request_verification_repair,
      (detail) => ({ method: "POST", route: "/api/jobs/:id/follow-up", body: { message: verificationRepairFollowUp(detail.job) } })),
  }),
  tool({
    name: "address_pr_reviews",
    title: "Address PR reviews",
    description: "Ask the engine to merge the source branch and address automated PR review comments, exactly like the console's Address Reviews button.",
    input: runInput,
    ...write({ openWorld: true }),
    routes: ["GET /api/jobs/:id", "POST /api/jobs/:id/follow-up"],
    run: (context, input) => runWrite(context, input, composedRunGates.address_pr_reviews,
      () => ({ method: "POST", route: "/api/jobs/:id/follow-up", body: { message: ADDRESS_REVIEWS_PROMPT } })),
  }),
  tool({
    name: "set_pr_babysitting",
    title: "Set PR babysitting",
    description: "Turn automatic PR babysitting on or off. Enabling needs one open GitHub PR and a retained session; switching off lets an active repair finish.",
    input: runInput.extend({ enabled: z.boolean() }).strict(),
    ...write({ openWorld: true }),
    routes: ["GET /api/jobs/:id", "PATCH /api/jobs/:id/pr-babysitting"],
    run: (context, input) => runWrite(context, input,
      (detail) => input.enabled ? composedRunGates.set_pr_babysitting(detail) : allow("Switching babysitting off is always available."),
      () => ({ method: "PATCH", route: "/api/jobs/:id/pr-babysitting", body: { enabled: input.enabled } })),
  }),
  actionTool("pause_after_turn", {
    title: "Pause after turn",
    description: "Let the current engine turn finish, then park the run under operator control.",
    method: "POST",
    route: "/api/jobs/:id/pause-after-turn",
  }),
  actionTool("stop_now", {
    title: "Stop now",
    description: "Interrupt the engine immediately. Final: nothing queued restarts the engine afterwards; the run parks under operator control.",
    method: "POST",
    route: "/api/jobs/:id/stop-now",
    destructive: true,
  }),
  actionTool("resume_automation", {
    title: "Resume automation",
    description: "Return an operator-controlled run to automatic progress.",
    method: "POST",
    route: "/api/jobs/:id/resume-automation",
  }),
  actionTool("submit_current_work", {
    title: "Submit current work",
    description: "Verify the retained workspace as it stands and continue toward publication.",
    method: "POST",
    route: "/api/jobs/:id/submit-current-work",
    openWorld: true,
  }),
  actionTool("accept_current_work", {
    title: "Accept current work",
    description: "Mark a run with a recorded PR complete as it stands; it then only waits for the PR to merge.",
    method: "POST",
    route: "/api/jobs/:id/accept",
  }),
  actionTool("run_verification", {
    title: "Run verification",
    description: "Run the trusted verification commands against the retained workspace (or resume the pipeline after a pass).",
    method: "POST",
    route: "/api/jobs/:id/revalidate",
    body: { mode: "run" },
  }),
  actionTool("accept_failed_verification", {
    title: "Accept failed verification",
    description: "The failed-test override: accept the retained verification evidence and continue despite failed checks. Offered only at a recoverable verification failure. This is not a publication approval.",
    method: "POST",
    route: "/api/jobs/:id/revalidate",
    body: { mode: "accept" },
    destructive: true,
  }),
  actionTool("cancel_run", {
    title: "Cancel run",
    description: "Ask the assigned station to stop this investigation safely and cancel it.",
    method: "POST",
    route: "/api/jobs/:id/cancel",
    destructive: true,
  }),
  actionTool("archive_run", {
    title: "Archive run",
    description: "Archive a finished run.",
    method: "PATCH",
    route: "/api/jobs/:id/archive",
    body: { archived: true },
  }),
  actionTool("restore_run", {
    title: "Restore run",
    description: "Restore an archived run.",
    method: "PATCH",
    route: "/api/jobs/:id/archive",
    body: { archived: false },
  }),
  tool({
    name: "set_run_priority",
    title: "Set run priority",
    description: "Set the manual queue priority (1–100) of a queued run, or null to clear it.",
    input: runInput.extend({ priority: z.number().int().min(1).max(100).nullable() }).strict(),
    ...write(),
    routes: ["GET /api/jobs/:id", "PATCH /api/jobs/:id/priority"],
    run: (context, input) => runWrite(context, input, (detail) => runAction(detail, "setPriority"),
      () => ({ method: "PATCH", route: "/api/jobs/:id/priority", body: { priority: input.priority } })),
  }),
  tool({
    name: "decide_publication_approval",
    title: "Decide publication approval",
    description: "Approve or reject a pending publication (issue or pull request). Requires the approval permission for its type. Separate from accept_failed_verification; neither implies the other.",
    input: z.object({
      approvalId: id("Approval id, e.g. apr_…"),
      decision: z.enum(["approved", "rejected"]),
      reason: z.string().trim().max(2_000).optional(),
      deleteWorkspaceAfterPublication: z.boolean().optional(),
      ...writeBase,
    }).strict(),
    ...write({ openWorld: true }),
    routes: ["GET /api/approvals/:id", "PATCH /api/approvals/:id"],
    run: (context, input) => gatedWrite<ApprovalDetail>(context, input, {
      read: { method: "GET", route: "/api/approvals/:id", params: { id: input.approvalId } },
      updatedAt: (detail) => detail.job.updatedAt,
      gate: (detail) => input.decision === "approved" ? detail.actions.approve : detail.actions.reject,
      request: () => ({
        method: "PATCH",
        route: "/api/approvals/:id",
        params: { id: input.approvalId },
        body: {
          decision: input.decision,
          ...(input.reason ? { reason: input.reason } : {}),
          ...(input.deleteWorkspaceAfterPublication !== undefined
            ? { deleteWorkspaceAfterPublication: input.deleteWorkspaceAfterPublication }
            : {}),
        },
      }),
    }),
  }),
  tool({
    name: "resolve_duplicate_or_recurrence",
    title: "Resolve duplicate or recurrence",
    description: "Decide a held run: for a recurrence of a closed tracker item, reopen it or create a new issue; for a possible duplicate, mark it a duplicate of a candidate (referenceUrl), reopen, create a new issue, or declare it novel.",
    input: runInput.extend({
      decision: z.enum(["duplicate", "reopen", "new-issue", "novel"]),
      referenceUrl: z.string().url().max(2_048).optional()
        .describe("The candidate tracker item URL for a possible duplicate. Recurrences use their matched item."),
    }).strict(),
    ...write({ openWorld: true }),
    routes: ["GET /api/jobs/:id", "POST /api/jobs/:id/duplicate-resolution"],
    run: (context, input) => runWrite(
      context,
      input,
      (detail) => {
        if (detail.mode === "decision-recurrence") {
          if (input.decision === "reopen") return runAction(detail, "recurrenceReopen");
          if (input.decision === "new-issue") return runAction(detail, "recurrenceCreateNew");
          return deny("A recurrence is resolved by reopening or creating a new issue.");
        }
        return composedRunGates.resolve_duplicate_or_recurrence(detail);
      },
      (detail) => {
        const reference = detail.mode === "decision-recurrence"
          ? detail.recurrence?.reference
          : detail.job.duplicateCandidates.find((candidate) => candidate.url === input.referenceUrl);
        return {
          method: "POST",
          route: "/api/jobs/:id/duplicate-resolution",
          body: input.decision === "novel"
            ? { decision: "novel" }
            : { decision: input.decision, selectedReference: reference },
        };
      },
    ),
  }),
  tool({
    name: "get_run_model_options",
    title: "Get run model options",
    description: "Ask the owning station which models and reasoning efforts the run's T3 thread can switch to, and which it uses now.",
    input: z.object({ runId: id("Run id.") }).strict(),
    ...write(),
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    routes: ["GET /api/jobs/:id", "POST /api/jobs/:id/model", "GET /api/commands/:id"],
    async run(context, input) {
      const current = await context.call({ method: "GET", route: "/api/jobs/:id", params: { id: input.runId } });
      if (current.status !== 200) return fromResponse(current);
      const gate = composedRunGates.change_run_model(current.json<RunDetail>()!);
      if (!gate.allowed) return errorResult(gate.reason, { refused: true });
      return awaitCommand(context, await context.call({
        method: "POST",
        route: "/api/jobs/:id/model",
        params: { id: input.runId },
        body: {},
        idempotencyKey: internalMutationKey(),
      }));
    },
  }),
  tool({
    name: "change_run_model",
    title: "Change run model",
    description: "Switch the run's T3 thread to another model (and optional reasoning effort) for its next turn. Use get_run_model_options first.",
    input: runInput.extend({
      modelId: z.string().trim().min(1).max(160),
      reasoningEffort: z.string().trim().min(1).max(160).optional(),
    }).strict(),
    ...write(),
    routes: ["GET /api/jobs/:id", "POST /api/jobs/:id/model", "GET /api/commands/:id"],
    async run(context, input) {
      const result = await runWrite(context, input, composedRunGates.change_run_model, () => ({
        method: "POST",
        route: "/api/jobs/:id/model",
        body: { modelId: input.modelId, ...(input.reasoningEffort ? { reasoningEffort: input.reasoningEffort } : {}) },
      }));
      const commandId = result.isError ? undefined : (JSON.parse((result.content[0] as { text: string }).text) as { commandId?: string }).commandId;
      if (!commandId) return result;
      return awaitCommand(context, {
        status: 202,
        body: Buffer.alloc(0),
        json: <T>() => ({ commandId }) as T,
      });
    },
  }),
];
