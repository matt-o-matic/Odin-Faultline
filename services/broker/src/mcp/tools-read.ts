import { z } from "zod";
import {
  IncidentStateSchema,
  IncidentStatusSchema,
  JobStateSchema,
  PortalPermissionSchema,
  RunModeSchema,
  type RunDetail,
} from "@faultline/contracts";
import { portalSessionAllows } from "./principal.js";
import { prepareImage, sniffMediaType } from "./image-content.js";
import { runToolAvailability } from "./run-tool-gates.js";
import {
  READ,
  errorResult,
  fromResponse,
  id,
  incidentUpdatedAt,
  jsonResult,
  tool,
  type McpToolDefinition,
} from "./tool-kit.js";

const page = z.number().int().min(1).max(10_000).default(1).describe("1-based page number.");
const pageSize = (maximum: number, fallback: number) =>
  z.number().int().min(1).max(maximum).default(fallback).describe(`Items per page, at most ${maximum}.`);
const incidentSorts = ["newest", "oldest", "occurrences", "priority", "attention", "title", "service", "agent", "status", "state", "lastSeen", "cost"] as const;
const runSorts = ["newest", "oldest", "priority", "investigation", "repository", "state", "station", "activity", "cost"] as const;
const textLimit = 200_000;

/** Compact run row: list responses omit transcripts and verification output. */
function runSummary(run: Record<string, any>) {
  return {
    id: run.id,
    incidentId: run.incidentId,
    incident: run.incident,
    state: run.state,
    mode: run.mode,
    control: run.control,
    message: run.message,
    repositorySlug: run.repositorySlug,
    priority: run.manualPriority ?? run.priority,
    createdAt: run.createdAt,
    updatedAt: run.updatedAt,
    archivedAt: run.archivedAt,
    pullRequests: (run.providerReferences ?? []).filter((reference: any) =>
      reference.kind === "pull-request" || reference.kind === "merge-request"),
    prBabysitting: run.prBabysitting
      ? { enabled: run.prBabysitting.enabled, phase: run.prBabysitting.phase, message: run.prBabysitting.message }
      : undefined,
    attention: run.attention,
    workspaceOwner: run.workspaceOwner,
  };
}

const listRuns = z.object({
  query: z.string().trim().max(200).optional().describe("Free-text search over run and incident text."),
  states: z.array(JobStateSchema).max(20).optional(),
  modes: z.array(RunModeSchema).max(10).optional().describe("Banner modes such as failed or decision-approval."),
  incidentId: id("Only runs of this incident.").optional(),
  repositoryId: z.string().trim().min(1).max(240).optional(),
  archived: z.enum(["exclude", "include", "only"]).default("exclude"),
  includeUnstarted: z.boolean().default(false).describe("Include queued investigations that have no engine session yet."),
  sort: z.enum(runSorts).optional(),
  direction: z.enum(["asc", "desc"]).optional(),
  page,
  pageSize: pageSize(100, 20),
}).strict();

function runListQuery(input: z.infer<typeof listRuns>) {
  return {
    q: input.query,
    state: input.states?.join(","),
    mode: input.modes?.join(","),
    incidentId: input.incidentId,
    repositoryId: input.repositoryId,
    archived: input.archived,
    unstarted: input.includeUnstarted ? "include" : undefined,
    sort: input.sort,
    direction: input.direction,
    page: input.page,
    pageSize: input.pageSize,
  };
}

export const readTools: McpToolDefinition[] = [
  tool({
    name: "whoami",
    title: "Who am I",
    description: "Your Faultline identity for this connection: member, tenant, current roles, granted scopes, and the effective permissions (role permissions limited by the granted scopes).",
    input: z.object({}).strict(),
    ...READ,
    routes: [],
    async run(context) {
      const { session, scopes, clientId } = context.principal;
      return jsonResult({
        userId: session.userId,
        displayName: session.displayName,
        organizationId: session.organizationId,
        roles: session.roles,
        scopes,
        clientId,
        effectivePermissions: PortalPermissionSchema.options.filter((permission) =>
          portalSessionAllows(session, [permission])),
      });
    },
  }),
  tool({
    name: "search_incidents",
    title: "Search incidents",
    description: "Search and filter incidents with paging. Use attention=true for incidents that need an operator.",
    input: z.object({
      query: z.string().trim().max(200).optional(),
      states: z.array(IncidentStateSchema).max(4).optional(),
      statuses: z.array(IncidentStatusSchema).max(8).optional(),
      attention: z.boolean().optional(),
      repositoryId: z.string().trim().min(1).max(240).optional(),
      sourceId: z.string().trim().min(1).max(160).optional(),
      from: z.string().date().optional().describe("First-seen on or after this date (YYYY-MM-DD)."),
      to: z.string().date().optional().describe("First-seen on or before this date (YYYY-MM-DD)."),
      sort: z.enum(incidentSorts).optional(),
      direction: z.enum(["asc", "desc"]).optional(),
      page,
      pageSize: pageSize(100, 25),
    }).strict(),
    ...READ,
    routes: ["GET /api/incidents"],
    async run(context, input) {
      return fromResponse(await context.call({
        method: "GET",
        route: "/api/incidents",
        query: {
          q: input.query,
          state: input.states?.join(","),
          status: input.statuses?.join(","),
          attention: input.attention ? "true" : undefined,
          repositoryId: input.repositoryId,
          sourceId: input.sourceId,
          from: input.from,
          to: input.to,
          sort: input.sort,
          direction: input.direction,
          page: input.page,
          pageSize: input.pageSize,
        },
      }));
    },
  }),
  tool({
    name: "get_incident",
    title: "Get incident",
    description: "Full incident detail with updatedAt (pass it as expectedUpdatedAt on writes): the incident, its latest run, whether a manual investigation may start (manualStart), station readiness, attention reasons, and allowed incident corrections (actions).",
    input: z.object({ incidentId: id("Incident id, e.g. inc_…") }).strict(),
    ...READ,
    routes: ["GET /api/incidents/:id"],
    async run(context, input) {
      return fromResponse(
        await context.call({ method: "GET", route: "/api/incidents/:id", params: { id: input.incidentId } }),
        (detail) => ({ updatedAt: incidentUpdatedAt(detail.incident ?? {}), ...detail }),
      );
    },
  }),
  tool({
    name: "list_incident_related",
    title: "List related incidents",
    description: "Incidents linked to this one: its duplicates, the incidents combined into its run, or sibling incidents split from the same email.",
    input: z.object({
      incidentId: id("Incident id."),
      relation: z.enum(["duplicates", "combined", "email-siblings"]),
      page,
      pageSize: pageSize(50, 25),
    }).strict(),
    ...READ,
    routes: ["GET /api/incidents/:id/duplicates", "GET /api/incidents/:id/combined", "GET /api/incidents/:id/email-siblings"],
    async run(context, input) {
      return fromResponse(await context.call({
        method: "GET",
        route: `/api/incidents/:id/${input.relation}`,
        params: { id: input.incidentId },
        query: input.relation === "email-siblings" ? {} : { page: input.page, pageSize: input.pageSize },
      }));
    },
  }),
  tool({
    name: "get_incident_activity",
    title: "Get incident activity",
    description: "The audited activity log of one incident, newest first, with paging.",
    input: z.object({
      incidentId: id("Incident id."),
      outcome: z.enum(["attempted", "succeeded", "partial", "failed", "rejected"]).optional(),
      actionPrefix: z.string().trim().min(1).max(120).optional(),
      page,
      pageSize: pageSize(100, 50),
    }).strict(),
    ...READ,
    routes: ["GET /api/incidents/:id/activity"],
    async run(context, input) {
      return fromResponse(await context.call({
        method: "GET",
        route: "/api/incidents/:id/activity",
        params: { id: input.incidentId },
        query: { outcome: input.outcome, actionPrefix: input.actionPrefix, page: input.page, pageSize: input.pageSize },
      }));
    },
  }),
  tool({
    name: "list_runs",
    title: "List runs",
    description: "Investigation runs with compact summaries (state, banner mode, PRs, babysitting). Use get_run for one run's full detail and allowed actions.",
    input: listRuns,
    ...READ,
    routes: ["GET /api/jobs"],
    async run(context, input) {
      return fromResponse(
        await context.call({ method: "GET", route: "/api/jobs", query: runListQuery(input) }),
        (body) => ({ ...body, items: (body.items ?? []).map(runSummary) }),
      );
    },
  }),
  tool({
    name: "get_run",
    title: "Get run",
    description: "Full run detail with updatedAt (pass it as expectedUpdatedAt on writes), the server's allowed actions and reasons, plus mcpTools: which MCP run tools are available right now and why not otherwise.",
    input: z.object({ runId: id("Run id, e.g. job_…") }).strict(),
    ...READ,
    routes: ["GET /api/jobs/:id"],
    async run(context, input) {
      return fromResponse(
        await context.call({ method: "GET", route: "/api/jobs/:id", params: { id: input.runId } }),
        (detail: RunDetail) => ({ updatedAt: detail.job.updatedAt, ...detail, mcpTools: runToolAvailability(detail) }),
      );
    },
  }),
  tool({
    name: "get_run_blockers",
    title: "Get run blockers",
    description: "What a run is waiting on: a summary, each blocker, the next action, available and unavailable actions with reasons, queue position, station, and PR babysitting state.",
    input: z.object({ runId: id("Run id.") }).strict(),
    ...READ,
    routes: ["GET /api/jobs/:id/blockers"],
    async run(context, input) {
      return fromResponse(await context.call({ method: "GET", route: "/api/jobs/:id/blockers", params: { id: input.runId } }));
    },
  }),
  tool({
    name: "get_run_activity",
    title: "Get run transcript",
    description: "A page of the run's engine transcript. Page backwards with the returned cursor in `before`. By default this also asks the owning station for one transcript sync, reported in t3Sync; call again shortly for newer events.",
    input: z.object({
      runId: id("Run id."),
      threadId: z.string().trim().min(1).max(240).optional(),
      before: z.string().max(2_000).optional().describe("Cursor for older events."),
      after: z.string().max(2_000).optional().describe("Cursor for newer events."),
      limit: z.number().int().min(1).max(100).default(50),
      sync: z.boolean().default(true).describe("Request a one-time transcript sync from the station."),
    }).strict(),
    ...READ,
    routes: ["GET /api/jobs/:id/activity"],
    async run(context, input) {
      return fromResponse(await context.call({
        method: "GET",
        route: "/api/jobs/:id/activity",
        params: { id: input.runId },
        query: {
          threadId: input.threadId,
          before: input.before,
          after: input.after,
          limit: input.limit,
          sync: input.sync ? "1" : undefined,
        },
      }));
    },
  }),
  tool({
    name: "list_run_sessions",
    title: "List run sessions",
    description: "The engine (T3) threads and sessions of a run, with cursor paging.",
    input: z.object({
      runId: id("Run id."),
      cursor: z.string().max(2_000).optional(),
      limit: z.number().int().min(1).max(100).default(25),
    }).strict(),
    ...READ,
    routes: ["GET /api/jobs/:id/t3-sessions"],
    async run(context, input) {
      return fromResponse(await context.call({
        method: "GET",
        route: "/api/jobs/:id/t3-sessions",
        params: { id: input.runId },
        query: { cursor: input.cursor, limit: input.limit },
      }));
    },
  }),
  tool({
    name: "get_launch_options",
    title: "Get investigation launch options",
    description: "Repositories, engine models and reasoning efforts, the default route, babysitting default, and unavailable stations for launching or restarting an investigation of an incident.",
    input: z.object({
      incidentId: id("Incident id."),
      runId: id("Run being restarted, if any.").optional(),
    }).strict(),
    ...READ,
    routes: ["GET /api/incidents/:id/investigation-launch-options"],
    async run(context, input) {
      return fromResponse(await context.call({
        method: "GET",
        route: "/api/incidents/:id/investigation-launch-options",
        params: { id: input.incidentId },
        query: { jobId: input.runId },
      }));
    },
  }),
  tool({
    name: "list_pull_requests",
    title: "List pull requests",
    description: "Pull and merge requests recorded on runs, newest runs first, with their run and incident.",
    input: listRuns.omit({ includeUnstarted: true }).extend({
      openOnly: z.boolean().default(false),
    }).strict(),
    ...READ,
    routes: ["GET /api/jobs"],
    async run(context, input) {
      return fromResponse(
        await context.call({ method: "GET", route: "/api/jobs", query: runListQuery({ ...input, includeUnstarted: false }) }),
        (body) => ({
          page: body.page,
          pageSize: body.pageSize,
          totalRuns: body.total,
          items: (body.items ?? []).map(runSummary).flatMap((run: ReturnType<typeof runSummary>) =>
            run.pullRequests
              .filter((reference: any) => !input.openOnly || String(reference.status).toUpperCase() === "OPEN")
              .map((reference: any) => ({
                url: reference.url,
                number: reference.externalId,
                status: reference.status,
                title: reference.title,
                runId: run.id,
                runState: run.state,
                incidentId: run.incidentId,
                incident: run.incident,
                prBabysitting: run.prBabysitting,
              }))),
        }),
      );
    },
  }),
  tool({
    name: "get_pr_check_status",
    title: "Get PR check status",
    description: "The state of a manual pull request check started with refresh_pr_status.",
    input: z.object({ incidentId: id("Incident id."), commandId: id("commandId returned by refresh_pr_status.") }).strict(),
    ...READ,
    routes: ["GET /api/incidents/:id/pull-request/refresh/:commandId"],
    async run(context, input) {
      return fromResponse(await context.call({
        method: "GET",
        route: "/api/incidents/:id/pull-request/refresh/:commandId",
        params: { id: input.incidentId, commandId: input.commandId },
      }));
    },
  }),
  tool({
    name: "list_approvals",
    title: "List approvals",
    description: "Publication approvals, optionally filtered by status.",
    input: z.object({ status: z.enum(["pending", "approved", "rejected", "cancelled", "consumed"]).optional() }).strict(),
    ...READ,
    routes: ["GET /api/approvals"],
    async run(context, input) {
      return fromResponse(await context.call({ method: "GET", route: "/api/approvals", query: { status: input.status } }));
    },
  }),
  tool({
    name: "get_approval",
    title: "Get approval",
    description: "One approval with its run, incident, provider references, and whether you may approve or reject it.",
    input: z.object({ approvalId: id("Approval id, e.g. apr_…") }).strict(),
    ...READ,
    routes: ["GET /api/approvals/:id"],
    async run(context, input) {
      return fromResponse(await context.call({ method: "GET", route: "/api/approvals/:id", params: { id: input.approvalId } }));
    },
  }),
  tool({
    name: "list_incident_attachments",
    title: "List incident attachments",
    description: "Every attachment on an incident: operator uploads, email attachments, Bug Reporter (Odin) files, and run artifacts. Use get_incident_attachment with an id from this list.",
    input: z.object({ incidentId: id("Incident id.") }).strict(),
    ...READ,
    routes: ["GET /api/incidents/:id/attachments"],
    async run(context, input) {
      return fromResponse(await context.call({ method: "GET", route: "/api/incidents/:id/attachments", params: { id: input.incidentId } }));
    },
  }),
  tool({
    name: "get_incident_attachment",
    title: "Get incident attachment",
    description: "Returns one attachment. Images come back as image content (downscaled only when too large, never below 1920×1080); UTF-8 text (logs, patches, JSON manifests) comes back as text with its media type. Unscanned or infected email attachments are never served.",
    input: z.object({
      incidentId: id("Incident id."),
      attachmentId: z.string().trim().min(3).max(400).describe("Attachment id from list_incident_attachments, e.g. operator:…, email:…, odin:…:0, or run:…"),
    }).strict(),
    ...READ,
    routes: ["GET /api/incidents/:id/attachments/:attachmentId/content"],
    async run(context, input) {
      const response = await context.call({
        method: "GET",
        route: "/api/incidents/:id/attachments/:attachmentId/content",
        params: { id: input.incidentId, attachmentId: input.attachmentId },
      });
      if (response.status !== 200) return fromResponse(response);
      const sniffed = sniffMediaType(response.body);
      const declared = response.contentType?.split(";")[0]?.trim().toLowerCase();
      if (sniffed && sniffed !== "application/pdf") {
        const image = prepareImage(response.body);
        if (!image.ok) return errorResult(image.reason, { size: response.body.byteLength, mediaType: sniffed });
        return {
          content: [
            { type: "image", data: image.data, mimeType: image.mimeType },
            {
              type: "text",
              text: JSON.stringify({
                attachmentId: input.attachmentId,
                originalBytes: response.body.byteLength,
                mediaType: image.mimeType,
                ...(image.reencoded ? { reencoded: true, resized: image.resized, width: image.width, height: image.height } : {}),
              }),
            },
          ],
        };
      }
      if (!sniffed && declared && /^(?:text\/|application\/(?:json|x-ndjson|xml))/.test(declared)) {
        const text = response.body.toString("utf8");
        const truncated = text.length > textLimit;
        return {
          content: [
            { type: "text", text: truncated ? `${text.slice(0, textLimit)}\n[truncated]` : text },
            {
              type: "text",
              text: JSON.stringify({
                attachmentId: input.attachmentId,
                originalBytes: response.body.byteLength,
                mediaType: declared,
                ...(truncated ? { truncated: true, returnedCharacters: textLimit } : {}),
              }),
            },
          ],
        };
      }
      return jsonResult({
        attachmentId: input.attachmentId,
        mediaType: sniffed ?? declared ?? "application/octet-stream",
        size: response.body.byteLength,
        note: "This binary attachment cannot be shown inline. Open it in the Faultline console.",
      });
    },
  }),
  tool({
    name: "get_incident_email_source",
    title: "Get incident email source",
    description: "The email an email-sourced incident came from (sender, subject, received time, and source links); no mailbox credentials.",
    input: z.object({ incidentId: id("Incident id.") }).strict(),
    ...READ,
    routes: ["GET /api/email-ingestion/incidents/:incidentId/email"],
    async run(context, input) {
      return fromResponse(await context.call({
        method: "GET",
        route: "/api/email-ingestion/incidents/:incidentId/email",
        params: { incidentId: input.incidentId },
      }));
    },
  }),
  tool({
    name: "list_odin_reports",
    title: "List Bug Reporter submissions",
    description: "Bug Reporter (Odin) submissions: across the whole tenant with paging, or only those on one incident.",
    input: z.object({
      incidentId: id("Only reports on this incident.").optional(),
      page,
      pageSize: pageSize(100, 25),
    }).strict(),
    ...READ,
    routes: ["GET /api/odin-reports", "GET /api/incidents/:id/odin-reports"],
    async run(context, input) {
      return fromResponse(await (input.incidentId
        ? context.call({ method: "GET", route: "/api/incidents/:id/odin-reports", params: { id: input.incidentId } })
        : context.call({ method: "GET", route: "/api/odin-reports", query: { page: input.page, pageSize: input.pageSize } })));
    },
  }),
  tool({
    name: "get_suppression_preview",
    title: "Preview signature suppression",
    description: "The event signature that suppress_event_signature would hide for this incident, with what it matches and any active suppressions.",
    input: z.object({ incidentId: id("Incident id.") }).strict(),
    ...READ,
    routes: ["GET /api/incidents/:id/suppression-preview"],
    async run(context, input) {
      return fromResponse(await context.call({ method: "GET", route: "/api/incidents/:id/suppression-preview", params: { id: input.incidentId } }));
    },
  }),
  tool({
    name: "list_log_sources",
    title: "List log sources",
    description: "Configured monitor log sources and the configuration revisionId that save_log_source needs.",
    input: z.object({}).strict(),
    ...READ,
    routes: ["GET /api/configuration"],
    async run(context) {
      return fromResponse(
        await context.call({ method: "GET", route: "/api/configuration" }),
        (state) => ({ revisionId: state.revisionId, monitorSources: state.configuration?.monitorSources ?? [] }),
      );
    },
  }),
  ...([
    ["list_devices", "List devices", "Enrolled devices with lifecycle, health, and readiness.", "/api/devices"],
    ["list_stations", "List stations", "Developer and intake stations (agents) with status and capabilities.", "/api/agents"],
    ["get_system_health", "Get system health", "Overall Hub and station health, connected devices, and engine accounts.", "/api/system/health"],
    ["get_system_metrics", "Get system metrics", "Operational metrics for this tenant: queues, runs, and throughput.", "/api/system/metrics"],
    ["list_repositories", "List repositories", "Configured repositories with checkout and station coverage.", "/api/system/repositories"],
  ] as const).map(([name, title, description, route]) => tool({
    name,
    title,
    description,
    input: z.object({}).strict(),
    ...READ,
    routes: [`GET ${route}`],
    async run(context) {
      return fromResponse(await context.call({ method: "GET", route }));
    },
  })),
  ...([
    ["get_device", "Get device", "One device's detail.", "/api/devices/:id", "Device id."],
    ["get_device_lifecycle", "Get device lifecycle", "One device's lifecycle history and pending transitions.", "/api/devices/:id/lifecycle", "Device id."],
    ["get_command_status", "Get command status", "The state and result of a station command, such as the one returned by get_run_model_options or change_run_model.", "/api/commands/:id", "Command id, e.g. cmd_…"],
  ] as const).map(([name, title, description, route, label]) => tool({
    name,
    title,
    description,
    input: z.object({ id: id(label) }).strict(),
    ...READ,
    routes: [`GET ${route}`],
    async run(context, input) {
      return fromResponse(await context.call({ method: "GET", route, params: { id: input.id } }));
    },
  })),
];
