import { z } from "zod";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { McpOAuthService } from "../oauth/oauth-service.js";
import { MCP_SCOPES, scopeSatisfies } from "../oauth/scopes.js";
import type { BrokerStore } from "../store.js";
import type { BridgeMethod, McpRouteBridge } from "./bridge.js";
import type { McpPrincipal } from "./principal.js";
import {
  errorResult,
  namespacedKey,
  type McpToolContext,
  type McpToolDefinition,
  type McpToolResult,
} from "./tool-kit.js";

/**
 * A small stateless Streamable HTTP MCP server. It is hand-written because
 * the SDK's high-level server drops the per-tool `securitySchemes` field that
 * OpenAI clients read; here each tool carries it both at the top level and in
 * `_meta.securitySchemes`. Responses are plain JSON; there are no sessions,
 * server-initiated streams, resources, or prompts.
 */
export const MCP_PROTOCOL_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26"] as const;

const instructions = [
  "Faultline acts as the signed-in member; every action is audited as them and limited by their current role and the granted scopes.",
  "Every write tool requires an idempotencyKey: reuse it to retry the same write safely, use a new one for a new action.",
  "Pass the updatedAt you read (get_run / get_incident) as expectedUpdatedAt to refuse writes on changed objects.",
  "get_run lists which run tools are available now (mcpTools) with the server's reason; write tools refuse with that same reason.",
  "Deleting runs or workspaces and clearing the queue are console-only.",
].join(" ");

interface JsonRpcMessage {
  jsonrpc?: unknown;
  id?: unknown;
  method?: unknown;
  params?: unknown;
}

export class McpToolRegistry {
  private available?: McpToolDefinition[];
  private readonly byName: Map<string, McpToolDefinition>;

  constructor(
    private readonly tools: readonly McpToolDefinition[],
    private readonly bridge: Pick<McpRouteBridge, "available">,
    private readonly resourceMetadataUrl: string,
  ) {
    this.byName = new Map(tools.map((definition) => [definition.name, definition]));
    if (this.byName.size !== tools.length) throw new Error("MCP tool names must be unique.");
  }

  /** Tools whose routes this broker build registers; computed once routes are final. */
  listed(): McpToolDefinition[] {
    this.available ??= this.tools.filter((definition) => definition.routes.every((route) => {
      const [method, path] = route.split(" ") as [BridgeMethod, string];
      return this.bridge.available(method, path);
    }));
    return this.available;
  }

  find(name: string): McpToolDefinition | undefined {
    const definition = this.byName.get(name);
    return definition && this.listed().includes(definition) ? definition : undefined;
  }

  wire(definition: McpToolDefinition) {
    const securitySchemes = [{ type: "oauth2", scopes: [definition.scope] }];
    const inputSchema = z.toJSONSchema(definition.input, { io: "input", unrepresentable: "any" }) as Record<string, unknown>;
    delete inputSchema.$schema;
    return {
      name: definition.name,
      title: definition.title,
      description: definition.description,
      inputSchema,
      annotations: { title: definition.title, ...definition.annotations },
      securitySchemes,
      _meta: { securitySchemes },
    };
  }

  insufficientScope(definition: McpToolDefinition): McpToolResult & { _meta: Record<string, unknown> } {
    return {
      ...errorResult(`This tool needs the ${definition.scope} scope. Reconnect and approve it to continue.`),
      _meta: {
        "mcp/www_authenticate": [
          `Bearer error="insufficient_scope", scope="${MCP_SCOPES.join(" ")}", resource_metadata="${this.resourceMetadataUrl}"`,
        ],
      },
    };
  }
}

export function registerMcpRoute(
  app: FastifyInstance,
  input: {
    service: McpOAuthService;
    registry: McpToolRegistry;
    bridge: McpRouteBridge;
    store: Pick<BrokerStore, "listMutationReceipts">;
    resourceMetadataUrl: string;
  },
): void {
  const { service, registry, bridge, store, resourceMetadataUrl } = input;
  const challenge = (reply: FastifyReply, error?: "invalid_token") => reply
    .code(401)
    .header("www-authenticate", `Bearer resource_metadata="${resourceMetadataUrl}"${error ? `, error="${error}"` : ""}`)
    .send({ error: error ? "The access token is invalid, expired, or revoked." : "Authentication required" });

  const notAllowed = async (_request: FastifyRequest, reply: FastifyReply) =>
    reply.code(405).header("allow", "POST").send({ error: "This MCP server is stateless; use POST." });
  app.get("/mcp", notAllowed);
  app.delete("/mcp", notAllowed);

  app.post("/mcp", { bodyLimit: 30 * 1024 * 1024 }, async (request, reply) => {
    const token = /^Bearer\s+(\S+)$/i.exec(request.headers.authorization ?? "")?.[1];
    if (!token) return challenge(reply);
    const principal = await service.authenticate(token);
    if (!principal) return challenge(reply, "invalid_token");
    const version = request.headers["mcp-protocol-version"];
    if (typeof version === "string" && !(MCP_PROTOCOL_VERSIONS as readonly string[]).includes(version)) {
      return reply.code(400).send(rpcError(null, -32600, "Unsupported MCP protocol version."));
    }
    const body = request.body;
    const messages = Array.isArray(body) ? body as JsonRpcMessage[] : [body as JsonRpcMessage];
    if (!messages.length || messages.some((message) => !message || typeof message !== "object")) {
      return reply.code(400).send(rpcError(null, -32600, "Invalid JSON-RPC request."));
    }
    const context = toolContext(principal, bridge, store);
    const responses = [];
    for (const message of messages) {
      if (message.id === undefined || message.id === null) continue;
      responses.push(await handle(message, principal, context));
    }
    if (!responses.length) return reply.code(202).send();
    reply.header("cache-control", "no-store");
    return Array.isArray(body) ? responses : responses[0];
  });

  async function handle(message: JsonRpcMessage, principal: McpPrincipal, context: McpToolContext) {
    const id = typeof message.id === "string" || typeof message.id === "number" ? message.id : null;
    if (message.jsonrpc !== "2.0" || typeof message.method !== "string") {
      return rpcError(id, -32600, "Invalid JSON-RPC request.");
    }
    const params = (message.params ?? {}) as Record<string, unknown>;
    switch (message.method) {
      case "initialize": {
        const requested = typeof params.protocolVersion === "string" ? params.protocolVersion : undefined;
        return rpcResult(id, {
          protocolVersion: requested && (MCP_PROTOCOL_VERSIONS as readonly string[]).includes(requested)
            ? requested
            : MCP_PROTOCOL_VERSIONS[0],
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: "faultline", title: "Faultline", version: "1.0.0" },
          instructions,
        });
      }
      case "ping":
        return rpcResult(id, {});
      case "tools/list":
        return rpcResult(id, { tools: registry.listed().map((definition) => registry.wire(definition)) });
      case "tools/call":
        return rpcResult(id, await callTool(params, principal, context));
      default:
        return rpcError(id, -32601, "Method not found.");
    }
  }

  async function callTool(params: Record<string, unknown>, principal: McpPrincipal, context: McpToolContext) {
    const definition = typeof params.name === "string" ? registry.find(params.name) : undefined;
    if (!definition) return errorResult("Unknown tool.");
    if (!scopeSatisfies(principal.scopes, definition.scope)) return registry.insufficientScope(definition);
    const parsed = definition.input.safeParse(params.arguments ?? {});
    if (!parsed.success) {
      return errorResult("Invalid tool arguments.", {
        issues: parsed.error.issues.map((issue) => ({ path: issue.path.join("."), message: issue.message })),
      });
    }
    const startedAt = Date.now();
    try {
      const result = await definition.run(context, parsed.data as Record<string, unknown>);
      app.log.info({
        tool: definition.name,
        grantId: principal.grantId,
        isError: Boolean(result.isError),
        durationMs: Date.now() - startedAt,
      }, "MCP tool call");
      return result;
    } catch (error) {
      app.log.warn({
        tool: definition.name,
        grantId: principal.grantId,
        errorType: error instanceof Error ? error.name : typeof error,
      }, "MCP tool call failed");
      return errorResult("The tool could not complete. Try again or check the run in the Faultline console.");
    }
  }
}

export function toolContext(
  principal: McpPrincipal,
  bridge: Pick<McpRouteBridge, "call">,
  store: Pick<BrokerStore, "listMutationReceipts">,
): McpToolContext {
  const mutationKey = (key: string) => namespacedKey(principal.grantId, key);
  return {
    principal,
    call: (request) => bridge.call(principal, request),
    mutationKey,
    async receiptExists(key) {
      const namespaced = mutationKey(key);
      return (await store.listMutationReceipts(principal.session.organizationId))
        .some((receipt) => receipt.key === namespaced);
    },
  };
}

function rpcResult(id: string | number | null, result: unknown) {
  return { jsonrpc: "2.0", id, result };
}

function rpcError(id: string | number | null, code: number, message: string) {
  return { jsonrpc: "2.0", id, error: { code, message } };
}
