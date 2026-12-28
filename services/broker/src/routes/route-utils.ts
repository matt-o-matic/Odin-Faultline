export function firstHeader(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

// A hijacked reply skips Fastify's header flush. Carry over headers set by
// preHandlers, notably the rotated cookie from a browser session refresh.
export function hijackEventStream(reply: FastifyReply): void {
  reply.hijack();
  for (const [name, value] of Object.entries(reply.getHeaders())) {
    if (value !== undefined) reply.raw.setHeader(name, value);
  }
  reply.raw.writeHead(200, {
    "Cache-Control": "no-cache, no-transform",
    Connection: "keep-alive",
    "Content-Type": "text/event-stream",
    "X-Accel-Buffering": "no",
  });
  reply.raw.flushHeaders?.();
}

export function requestCorrelation(request: {
  id: string;
  headers: IncomingHttpHeaders;
}): string {
  const supplied = firstHeader(request.headers["x-correlation-id"]);
  return supplied && /^[\w.-]{1,160}$/.test(supplied) ? supplied : `cor_${request.id}`;
}

export function delay(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

export function positiveInteger(value: string | undefined, fallback: number): number {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

export function parseDateBoundary(value: string | undefined, endOfDay: boolean): string | undefined {
  if (!value || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return undefined;
  return new Date(`${value}T${endOfDay ? "23:59:59.999" : "00:00:00.000"}Z`).toISOString();
}
import type { IncomingHttpHeaders } from "node:http";
import type { FastifyReply } from "fastify";
