import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import { MCP_READ_SCOPE, MCP_WRITE_SCOPE, type McpScope } from "../oauth/scopes.js";
import type { BridgeMethod, BridgeRequest, BridgeResponse } from "./bridge.js";
import type { McpPrincipal } from "./principal.js";

export type McpContent =
  | { type: "text"; text: string }
  | { type: "image"; data: string; mimeType: string };

export interface McpToolResult {
  content: McpContent[];
  isError?: boolean;
}

export interface McpToolContext {
  principal: McpPrincipal;
  call(request: BridgeRequest): Promise<BridgeResponse>;
  /** Whether this client already used the idempotency key in this tenant. */
  receiptExists(idempotencyKey: string): Promise<boolean>;
  /** Namespaces a client-supplied key so clients cannot collide. */
  mutationKey(idempotencyKey: string): string;
}

export interface McpToolAnnotations {
  readOnlyHint: boolean;
  destructiveHint: boolean;
  openWorldHint: boolean;
  idempotentHint?: boolean;
}

export interface McpToolDefinition {
  name: string;
  title: string;
  description: string;
  input: z.ZodObject;
  /** The scope a token must hold; write implies read. */
  scope: McpScope;
  annotations: McpToolAnnotations;
  /** Routes the tool calls; it is listed only when all are registered. */
  routes: ReadonlyArray<`${BridgeMethod} ${string}`>;
  run(context: McpToolContext, input: Record<string, unknown>): Promise<McpToolResult>;
}

/** Declares a tool with a strict input schema; `run` receives parsed input. */
export function tool<S extends z.ZodObject>(definition: Omit<McpToolDefinition, "input" | "run"> & {
  input: S;
  run(context: McpToolContext, input: z.infer<S>): Promise<McpToolResult>;
}): McpToolDefinition {
  return definition as unknown as McpToolDefinition;
}

export const READ = {
  scope: MCP_READ_SCOPE,
  annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
} as const;

export function write(options: { destructive?: boolean; openWorld?: boolean } = {}) {
  return {
    scope: MCP_WRITE_SCOPE,
    annotations: {
      readOnlyHint: false,
      destructiveHint: options.destructive ?? false,
      openWorldHint: options.openWorld ?? false,
    },
  } as const;
}

export const id = (label: string) => z.string().trim().min(1).max(160).describe(label);

export const idempotencyKey = z.string()
  .regex(/^[A-Za-z0-9._:-]{8,120}$/)
  .describe("Client-chosen key, 8–120 characters of letters, digits, '.', '_', ':' or '-'. Reuse it to retry this exact write safely; a different request with the same key is refused.");

export const expectedUpdatedAt = z.string().datetime({ offset: true }).optional()
  .describe("Optional updatedAt you last read. The write is refused if the object changed since.");

export function jsonResult(value: unknown): McpToolResult {
  return { content: [{ type: "text", text: JSON.stringify(value) }] };
}

export function errorResult(message: string, details?: Record<string, unknown>): McpToolResult {
  return {
    isError: true,
    content: [{ type: "text", text: JSON.stringify({ error: message, ...details }) }],
  };
}

/** Maps a route response to a tool result, passing the server's reason through. */
export function fromResponse(response: BridgeResponse, project?: (body: any) => unknown): McpToolResult {
  const body = response.json<Record<string, unknown>>();
  if (response.status >= 200 && response.status < 300) {
    return jsonResult(project ? project(body ?? {}) : body ?? { status: response.status });
  }
  const reason = typeof body?.error === "string" ? body.error : `Faultline returned HTTP ${response.status}.`;
  return errorResult(reason, {
    status: response.status,
    ...(body?.code ? { code: body.code } : {}),
    ...(body?.issues ? { issues: body.issues } : {}),
    ...(body?.currentRevisionId ? { currentRevisionId: body.currentRevisionId } : {}),
  });
}

export function internalMutationKey(): string {
  return `mcp-internal:${randomUUID()}`;
}

/** Scopes a client's idempotency key to one grant, so members sharing a connector never replay each other's writes. */
export function namespacedKey(grantId: string, key: string): string {
  return `mcp:${createHash("sha256").update(grantId).digest("base64url").slice(0, 12)}:${key}`;
}

/** A refusal from a precheck, carrying the server's own reason. */
export function refused(reason: string, details?: Record<string, unknown>): McpToolResult {
  return errorResult(reason, { refused: true, ...details });
}

/**
 * The common write shape: read the subject, refuse when the server says the
 * action is unavailable or the subject changed since `expectedUpdatedAt`, then
 * call the route, which enforces its own checks again. A retry of a write
 * that already has a receipt skips the precheck so it replays the original
 * response instead of being refused by the state that write produced.
 */
export async function gatedWrite<T>(
  context: McpToolContext,
  input: { idempotencyKey: string; expectedUpdatedAt?: string },
  options: {
    read: BridgeRequest;
    updatedAt(subject: T): string | undefined;
    gate(subject: T): { allowed: boolean; reason: string };
    request(subject: T): BridgeRequest;
    project?: (body: any) => unknown;
  },
): Promise<McpToolResult> {
  const current = await context.call(options.read);
  if (current.status !== 200) return fromResponse(current);
  const subject = current.json<T>()!;
  const updatedAt = options.updatedAt(subject);
  const stale = input.expectedUpdatedAt !== undefined && updatedAt !== input.expectedUpdatedAt;
  const gate = options.gate(subject);
  if ((stale || !gate.allowed) && !await context.receiptExists(input.idempotencyKey)) {
    return stale
      ? refused("The object changed since you read it. Read it again before deciding.", { updatedAt })
      : refused(gate.reason);
  }
  const response = await context.call({
    ...options.request(subject),
    idempotencyKey: context.mutationKey(input.idempotencyKey),
  });
  return fromResponse(response, options.project);
}

export const allow = (reason: string) => ({ allowed: true, reason });
export const deny = (reason: string) => ({ allowed: false, reason });

/**
 * Incidents carry no single updatedAt, so the stale-data stamp is the latest
 * time any tracked change touched the incident. get_incident returns it.
 */
export function incidentUpdatedAt(incident: Record<string, any>): string {
  const stamps: unknown[] = [
    incident.lastSeenAt,
    incident.acknowledgedAt,
    incident.closure?.closedAt,
    incident.repositoryOverride?.updatedAt,
    incident.duplicateSuggestion?.createdAt,
    incident.duplicateSuggestion?.dismissedAt,
    incident.combinedInvestigation?.combinedAt,
    ...(incident.timeline ?? []).map((event: { at?: unknown }) => event.at),
    ...(incident.corrections ?? []).map((correction: { at?: unknown; createdAt?: unknown }) =>
      correction.at ?? correction.createdAt),
  ];
  return stamps
    .filter((stamp): stamp is string => typeof stamp === "string" && !Number.isNaN(Date.parse(stamp)))
    .reduce((latest, stamp) => Date.parse(stamp) > Date.parse(latest) ? stamp : latest, "1970-01-01T00:00:00.000Z");
}
