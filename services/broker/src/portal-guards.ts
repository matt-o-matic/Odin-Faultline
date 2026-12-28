import { createHash } from "node:crypto";
import type { PortalPermission } from "@faultline/contracts";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { PortalAuthenticator } from "./auth.js";
import { portalSessionAllows } from "./mcp/principal.js";
import { mutationOriginAllowed } from "./request-security.js";
import { firstHeader } from "./routes/route-utils.js";
import type { BrokerStore } from "./store.js";

export interface PortalGuardContext {
  portalAuth: PortalAuthenticator;
  store: Pick<BrokerStore, "reserveMutation">;
  /** Requests whose response completes a reserved mutation receipt. */
  mutationContexts: WeakMap<FastifyRequest, { organizationId: string; key: string }>;
  portalAuthor(request: FastifyRequest): string;
  portalOrganization(request: FastifyRequest): string;
}

/**
 * Portal route guards. Permission checks apply a session's permission
 * ceiling, so a delegated MCP principal can never exceed its granted scope
 * even when the member's role would allow more.
 */
export function createPortalGuards(context: PortalGuardContext) {
  const { portalAuth, store, mutationContexts, portalAuthor, portalOrganization } = context;

  function requirePortalPermission(...allowed: PortalPermission[]) {
    return async (request: FastifyRequest, reply: FastifyReply) => {
      await portalAuth.requirePortal(request, reply);
      if (reply.sent) return;
      const session = portalAuth.session(request);
      if (!session) return reply.code(401).send({ error: "Authentication required" });
      if (!portalSessionAllows(session, allowed)) {
        return reply.code(403).send({
          error: "Your tenant permissions do not allow this action",
        });
      }
    };
  }

  function requirePortalMutation(...allowed: PortalPermission[]) {
    const authorize = requirePortalPermission(...allowed);
    return async (request: FastifyRequest, reply: FastifyReply) => {
      await authorize(request, reply);
      if (reply.sent) return;
      if (!mutationOriginAllowed({
        authorization: firstHeader(request.headers.authorization),
        origin: firstHeader(request.headers.origin),
        host: firstHeader(request.headers.host),
        forwardedHost: firstHeader(request.headers["x-forwarded-host"]),
        forwardedProtocol: firstHeader(request.headers["x-forwarded-proto"]),
        publicUrl: process.env.FAULTLINE_PUBLIC_URL,
      })) return reply.code(403).send({ error: "Mutation origin is not allowed" });
      const idempotencyKey = firstHeader(request.headers["idempotency-key"]);
      if (!idempotencyKey || idempotencyKey.length < 8) {
        return reply.code(400).send({ error: "Idempotency-Key header is required for mutations" });
      }
      const organizationId = portalOrganization(request);
      const operation = `${request.method}:${request.routeOptions.url}`;
      const requestHash = createHash("sha256").update(JSON.stringify(request.body ?? null)).digest("base64url");
      const reservation = await store.reserveMutation({ organizationId, key: idempotencyKey, operation, requestHash, actor: portalAuthor(request) });
      if (reservation.state === "conflict") return reply.code(409).send({ error: "Idempotency key was already used for a different mutation" });
      if (reservation.state === "in-progress") return reply.code(409).send({ error: "An earlier mutation with this idempotency key is still in progress or ended ambiguously" });
      if (reservation.state === "complete") {
        if (reservation.contentType) reply.type(reservation.contentType);
        return reply.code(reservation.statusCode).send(reservation.payload || undefined);
      }
      mutationContexts.set(request, { organizationId, key: idempotencyKey });
    };
  }

  return { requirePortalPermission, requirePortalMutation };
}

/**
 * Completes the mutation receipt reserved by `requirePortalMutation` with the
 * response actually sent, so a retry with the same key replays it.
 */
export function installMutationReceiptCompletion(
  app: FastifyInstance,
  store: Pick<BrokerStore, "completeMutation">,
  mutationContexts: WeakMap<FastifyRequest, { organizationId: string; key: string }>,
): void {
  app.addHook("onSend", async (request, reply, payload) => {
    const context = mutationContexts.get(request);
    if (!context || reply.statusCode >= 500) return payload;
    const serialized = payload === null || payload === undefined ? "" : Buffer.isBuffer(payload) ? payload.toString("utf8") : typeof payload === "string" ? payload : JSON.stringify(payload);
    let storedPayload = serialized;
    if (request.routeOptions.url?.startsWith("/api/odin-ingestion/sources") && serialized) {
      const result = JSON.parse(serialized) as Record<string, unknown>;
      delete result.token;
      storedPayload = JSON.stringify(result);
    }
    await store.completeMutation(context.organizationId, context.key, {
      statusCode: reply.statusCode,
      contentType: reply.getHeader("content-type")?.toString(),
      payload: storedPayload,
    });
    return payload;
  });
}
