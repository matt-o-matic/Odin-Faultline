import { createHash } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { MCP_PRINCIPAL_HEADER, type McpPrincipal, type McpPrincipalHandles } from "./principal.js";

export type BridgeMethod = "GET" | "POST" | "PUT" | "PATCH";

/**
 * Every `/api` route an MCP tool may reach. Tools run through the existing
 * routes so permission checks, idempotency receipts, rate limits, audits, and
 * broadcasts all apply unchanged. Realtime, mobile, authentication, device
 * management, membership, release, and destructive console-only routes
 * (permanent run deletion, workspace deletion, queue cleanup) are absent.
 */
export const MCP_ROUTE_ALLOWLIST: readonly string[] = [
  "GET /api/incidents",
  "POST /api/incidents",
  "GET /api/incidents/:id",
  "GET /api/incidents/:id/duplicates",
  "GET /api/incidents/:id/combined",
  "GET /api/incidents/:id/email-siblings",
  "GET /api/incidents/:id/activity",
  "GET /api/incidents/:id/investigation-launch-options",
  "GET /api/incidents/:id/suppression-preview",
  "GET /api/incidents/:id/odin-reports",
  "GET /api/incidents/:id/attachments",
  "GET /api/incidents/:id/attachments/:attachmentId/content",
  "POST /api/incidents/:id/attachments",
  "GET /api/incidents/:id/pull-request/refresh/:commandId",
  "POST /api/incidents/:id/pull-request/refresh",
  "POST /api/incidents/:id/close",
  "POST /api/incidents/:id/reopen",
  "POST /api/incidents/:id/acknowledge",
  "POST /api/incidents/:id/merge",
  "POST /api/incidents/:id/mark-duplicate",
  "POST /api/incidents/:id/separate",
  "POST /api/incidents/:id/dismiss-suggestion",
  "PATCH /api/incidents/:id/repository",
  "POST /api/incidents/:id/suppressions",
  "POST /api/incidents/:id/suppressions/:suppressionId/revoke",
  "POST /api/incidents/:id/jobs",
  "GET /api/email-ingestion/incidents/:incidentId/email",
  "GET /api/odin-reports",
  "GET /api/jobs",
  "GET /api/jobs/:id",
  "GET /api/jobs/:id/activity",
  "GET /api/jobs/:id/t3-sessions",
  "GET /api/jobs/:id/blockers",
  "POST /api/jobs/:id/retry",
  "POST /api/jobs/:id/steer",
  "POST /api/jobs/:id/follow-up",
  "POST /api/jobs/:id/pause-after-turn",
  "POST /api/jobs/:id/stop-now",
  "POST /api/jobs/:id/resume-automation",
  "POST /api/jobs/:id/submit-current-work",
  "POST /api/jobs/:id/accept",
  "POST /api/jobs/:id/revalidate",
  "POST /api/jobs/:id/model",
  "POST /api/jobs/:id/cancel",
  "POST /api/jobs/:id/duplicate-resolution",
  "PATCH /api/jobs/:id/archive",
  "PATCH /api/jobs/:id/priority",
  "PATCH /api/jobs/:id/pr-babysitting",
  "GET /api/approvals",
  "GET /api/approvals/:id",
  "PATCH /api/approvals/:id",
  "GET /api/commands/:id",
  "GET /api/devices",
  "GET /api/devices/:id",
  "GET /api/devices/:id/lifecycle",
  "GET /api/agents",
  "GET /api/system/health",
  "GET /api/system/metrics",
  "GET /api/system/repositories",
  "GET /api/configuration",
  "PUT /api/configuration/sources",
  "GET /api/email-ingestion",
  "PUT /api/email-ingestion/configuration",
  "GET /api/email-ingestion/intakes",
  "GET /api/email-ingestion/intakes/:id",
  "POST /api/email-ingestion/filters/test",
  "POST /api/email-ingestion/filters/dry-run",
];

export interface BridgeRequest {
  method: BridgeMethod;
  /** Route pattern from the allowlist, e.g. `GET /api/jobs/:id` uses `/api/jobs/:id`. */
  route: string;
  params?: Record<string, string>;
  query?: Record<string, string | number | boolean | undefined>;
  body?: unknown;
  idempotencyKey?: string;
  ifMatch?: string;
}

export interface BridgeResponse {
  status: number;
  contentType?: string;
  body: Buffer;
  json<T = unknown>(): T | undefined;
}

export class McpRouteBridge {
  private readonly origin: URL;

  constructor(
    private readonly app: FastifyInstance,
    private readonly handles: McpPrincipalHandles,
    publicOrigin: string,
  ) {
    this.origin = new URL(publicOrigin);
  }

  /** Whether an allowlisted route is registered in this broker build. */
  available(method: BridgeMethod, route: string): boolean {
    return MCP_ROUTE_ALLOWLIST.includes(`${method} ${route}`)
      && this.app.hasRoute({ method, url: route });
  }

  async call(principal: McpPrincipal, request: BridgeRequest): Promise<BridgeResponse> {
    if (!MCP_ROUTE_ALLOWLIST.includes(`${request.method} ${request.route}`)) {
      throw new Error(`MCP tools may not call ${request.method} ${request.route}.`);
    }
    const handle = this.handles.issue(principal);
    try {
      const response = await this.app.inject({
        method: request.method,
        url: concreteUrl(request),
        headers: {
          [MCP_PRINCIPAL_HEADER]: handle,
          // A per-grant credential label keeps MCP traffic in its own rate
          // limit bucket; it is not a credential and is never verified.
          authorization: `FaultlineMcp ${createHash("sha256").update(principal.grantId).digest("base64url").slice(0, 32)}`,
          origin: this.origin.origin,
          host: this.origin.host,
          "x-forwarded-proto": this.origin.protocol.replace(":", ""),
          "user-agent": "faultline-mcp-bridge",
          ...(request.idempotencyKey ? { "idempotency-key": request.idempotencyKey } : {}),
          ...(request.ifMatch ? { "if-match": `"${request.ifMatch}"` } : {}),
          ...(request.body !== undefined ? { "content-type": "application/json" } : {}),
        },
        ...(request.body !== undefined ? { payload: JSON.stringify(request.body) } : {}),
      });
      const body = response.rawPayload;
      const contentType = response.headers["content-type"]?.toString();
      return {
        status: response.statusCode,
        contentType,
        body,
        json<T>() {
          if (!contentType?.includes("json") || !body.byteLength) return undefined;
          try {
            return JSON.parse(body.toString("utf8")) as T;
          } catch {
            return undefined;
          }
        },
      };
    } finally {
      this.handles.discard(handle);
    }
  }
}

function concreteUrl(request: BridgeRequest): string {
  const path = request.route.replace(/:([A-Za-z]+)/g, (_match, name: string) => {
    const value = request.params?.[name];
    if (!value) throw new Error(`Missing route parameter ${name}.`);
    // Dot segments would be collapsed by the injector and reach a route other than the allowlisted one.
    if (value === "." || value === "..") throw new Error(`Invalid route parameter ${name}.`);
    return encodeURIComponent(value);
  });
  const search = new URLSearchParams();
  for (const [name, value] of Object.entries(request.query ?? {})) {
    if (value !== undefined) search.set(name, String(value));
  }
  const query = search.toString();
  return query ? `${path}?${query}` : path;
}
