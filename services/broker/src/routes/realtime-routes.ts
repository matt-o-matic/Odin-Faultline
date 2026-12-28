import {
  RealtimeConnectionSchema,
  RealtimeEventIdSchema,
  portalRolesAllow,
  type PortalPermission,
  type RealtimeEventEnvelope,
} from "@faultline/contracts";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { PortalAuthenticator } from "../auth.js";
import {
  RealtimeHub,
  durableReplay,
  type RealtimeSubscription,
} from "../realtime-hub.js";
import type { StateBackend } from "../state-backend.js";
import type { BrokerAdmissionController } from "../admission-control.js";
import { firstHeader, hijackEventStream } from "./route-utils.js";
import type { IncidentAttentionSummary } from "../incident-attention-summary.js";

export function registerRealtimeRoutes(input: {
  app: FastifyInstance;
  portalAuth: PortalAuthenticator;
  backend: StateBackend;
  hub: RealtimeHub;
  admission: BrokerAdmissionController;
  requirePortalPermission(
    ...allowed: PortalPermission[]
  ): (
    request: FastifyRequest,
    reply: FastifyReply,
  ) => Promise<unknown>;
  heartbeatMilliseconds?: number;
  attentionSummary?: IncidentAttentionSummary;
}): void {
  input.app.get(
    "/api/stream",
    { preHandler: input.requirePortalPermission("realtime:subscribe") },
    async (request, reply) => {
      const session = input.portalAuth.session(request)!;
      const candidate = firstHeader(request.headers["last-event-id"])
        ?? queryCursor(request);
      const parsedCursor = candidate
        ? RealtimeEventIdSchema.safeParse(candidate)
        : undefined;
      if (parsedCursor && !parsedCursor.success) {
        return reply.code(400).send({
          error: "Last-Event-ID is not a valid Faultline event cursor",
        });
      }
      const connectionLease = input.admission.acquireConnection(
        "realtime",
        session.organizationId,
      );
      if (!connectionLease) {
        return reply
          .header("retry-after", "5")
          .code(503)
          .send({
            error: "Broker real-time connection capacity is temporarily saturated",
            code: "FAULTLINE_BROKER_SATURATED",
          });
      }
      hijackEventStream(reply);
      let subscription: RealtimeSubscription | undefined;
      let closeAttention: (() => void) | undefined;
      let roles = session.roles;
      let heartbeatRunning = false;
      let closed = false;
      const close = () => {
        if (closed) return;
        closed = true;
        clearInterval(heartbeat);
        subscription?.close();
        closeAttention?.();
        connectionLease.release();
        input.admission.completeRequest(request);
        if (!reply.raw.destroyed && !reply.raw.writableEnded) reply.raw.end();
      };
      const heartbeat = setInterval(() => {
        if (heartbeatRunning || closed) return;
        heartbeatRunning = true;
        void input.portalAuth.revalidate(request)
          .then((current) => {
            if (!current
              || current.organizationId !== session.organizationId
              || !portalRolesAllow(
                current.roles,
                ["realtime:subscribe"],
              )) {
              close();
              return;
            }
            subscription?.updateRoles(current.roles);
            roles = current.roles;
            if (!reply.raw.write(`: keepalive ${new Date().toISOString()}\n\n`)) {
              close();
            }
          })
          .catch(close)
          .finally(() => {
            heartbeatRunning = false;
          });
      }, input.heartbeatMilliseconds ?? 15_000);
      heartbeat.unref();
      request.raw.once("close", close);
      try {
        const eventId = parsedCursor?.success
          ? parsedCursor.data
          : undefined;
        subscription = await input.hub.subscribe({
          organizationId: session.organizationId,
          roles: session.roles,
          ...(eventId ? { lastEventId: eventId } : {}),
          ...(eventId?.startsWith("evt_pg_")
            && input.backend.readOutboxEvents
            ? {
                loadReplay: async (afterSequence: number, limit: number) =>
                  durableReplay(await input.backend.readOutboxEvents!(
                    session.organizationId,
                    afterSequence,
                    limit,
                  )),
              }
            : {}),
          ready: (replay) => reply.raw.write(formatControl(
            "stream.connected",
            RealtimeConnectionSchema.parse({
              connectedAt: new Date().toISOString(),
              replayed: replay.available,
              resetRequired: replay.resetRequired,
              ...(replay.latestEventId
                ? { latestEventId: replay.latestEventId }
                : {}),
            }),
          )),
          send: (event) => reply.raw.write(formatEvent(event)),
          close,
        });
        if (closed) subscription.close();
        else if (portalRolesAllow(roles, ["incidents:view"])) {
          closeAttention = input.attentionSummary?.subscribe(session.organizationId, (summary) => {
            if (closed || !portalRolesAllow(roles, ["incidents:view"])) return;
            if (!reply.raw.write(formatControl("attention.updated", summary))) close();
          }, close);
        }
      } catch (error) {
        input.app.log.warn({
          organizationId: session.organizationId,
          error: error instanceof Error ? error.message : "stream failed",
        }, "Realtime subscription failed");
        close();
      }
    },
  );
}

function queryCursor(request: FastifyRequest): string | undefined {
  const value = (request.query as { lastEventId?: unknown }).lastEventId;
  return typeof value === "string" ? value : undefined;
}

function formatEvent(event: RealtimeEventEnvelope): string {
  return `id: ${event.id}\nevent: ${event.event}\ndata: ${JSON.stringify(event)}\n\n`;
}

function formatControl(
  event: string,
  payload: Record<string, unknown>,
): string {
  return `event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`;
}
