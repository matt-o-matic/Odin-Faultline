import Fastify, {
  type FastifyInstance,
  type FastifyReply,
  type FastifyRequest,
} from "fastify";
import { afterEach, describe, expect, it, vi } from "vitest";
import { IncidentAttentionSummary } from "../incident-attention-summary.js";
import type { BrokerStore } from "../store.js";
import type {
  PortalAuthenticator,
  PortalSession,
} from "../auth.js";
import {
  admissionLimits,
  BrokerAdmissionController,
} from "../admission-control.js";
import { RealtimeHub } from "../realtime-hub.js";
import type { StateBackend } from "../state-backend.js";
import { registerRealtimeRoutes } from "./realtime-routes.js";

const applications: FastifyInstance[] = [];

afterEach(async () => {
  await Promise.all(applications.splice(0).map((app) => app.close()));
});

describe("realtime routes", () => {
  it("streams identified events and closes after session revocation", async () => {
    const app = Fastify({ logger: false });
    applications.push(app);
    const auth = new FakePortalAuth();
    const hub = new RealtimeHub();
    const listIncidents = vi.fn().mockResolvedValue({ total: 2 });
    const attentionSummary = new IncidentAttentionSummary({ listIncidents } as unknown as BrokerStore);
    app.addHook("onClose", async () => attentionSummary.close());
    registerRealtimeRoutes({
      app,
      portalAuth: auth,
      backend: {} as StateBackend,
      hub,
      attentionSummary,
      admission: testAdmission(),
      requirePortalPermission: () => async () => undefined,
      heartbeatMilliseconds: 20,
    });
    const origin = await app.listen({ host: "127.0.0.1", port: 0 });
    const response = await fetch(`${origin}/api/stream`);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("text/event-stream");
    const reader = response.body!.getReader();
    const connected = await readUntil(reader, "event: attention.updated");
    expect(connected).toContain('"resetRequired":false');
    expect(connected).toContain('data: {"total":2,"operatorHolds":2}');
    expect(listIncidents).toHaveBeenCalledTimes(2);

    hub.publish({
      id: "evt_pg_123",
      organizationId: "org_alpha",
      event: "incident.updated",
      entityId: "inc_test",
      occurredAt: "2026-07-24T12:00:00.000Z",
      payload: { organizationId: "org_alpha", entityId: "inc_test" },
    });
    const event = await readUntil(reader, "id: evt_pg_123");
    expect(event).toContain("event: incident.updated");
    expect(event).toContain('"entityId":"inc_test"');

    auth.active = false;
    await expect(readUntilDone(reader)).resolves.toBe(true);
    expect(hub.subscriberCount).toBe(0);
  });

  it("rejects malformed cursors before opening a stream", async () => {
    const app = Fastify({ logger: false });
    applications.push(app);
    registerRealtimeRoutes({
      app,
      portalAuth: new FakePortalAuth(),
      backend: {} as StateBackend,
      hub: new RealtimeHub(),
      admission: testAdmission(),
      requirePortalPermission: () => async () => undefined,
    });

    const response = await app.inject({
      method: "GET",
      url: "/api/stream?lastEventId=foreign-cursor",
    });
    expect(response.statusCode).toBe(400);
    expect(response.json()).toMatchObject({
      error: expect.stringMatching(/Last-Event-ID/i),
    });
  });

  it("rejects a real-time stream above the per-tenant connection cap", async () => {
    const app = Fastify({ logger: false });
    applications.push(app);
    const admission = testAdmission(1);
    registerRealtimeRoutes({
      app,
      portalAuth: new FakePortalAuth(),
      backend: {} as StateBackend,
      hub: new RealtimeHub(),
      admission,
      requirePortalPermission: () => async () => undefined,
    });
    const origin = await app.listen({ host: "127.0.0.1", port: 0 });
    const first = await fetch(`${origin}/api/stream`);
    expect(first.status).toBe(200);
    const rejected = await fetch(`${origin}/api/stream`);
    expect(rejected.status).toBe(503);
    expect(rejected.headers.get("retry-after")).toBe("5");
    await first.body?.cancel();
  });
});

function testAdmission(
  maximumRealtimeConnectionsPerTenant = 64,
): BrokerAdmissionController {
  return new BrokerAdmissionController({
    ...admissionLimits({}),
    maximumRealtimeConnectionsPerTenant,
  });
}

class FakePortalAuth implements PortalAuthenticator {
  readonly mode = "oidc" as const;
  active = true;
  private readonly current: PortalSession = {
    sessionId: "ses_test",
    userId: "oidc:test",
    displayName: "Test User",
    organizationId: "org_alpha",
    roles: ["viewer"],
    authMethod: "oidc",
    expiresAt: Date.now() + 60_000,
  };

  async configured(): Promise<boolean> {
    return true;
  }

  async authenticate(): Promise<PortalSession | undefined> {
    return this.active ? this.current : undefined;
  }

  async revalidate(): Promise<PortalSession | undefined> {
    return this.active ? this.current : undefined;
  }

  session(): PortalSession | undefined {
    return this.active ? this.current : undefined;
  }

  async logout(): Promise<void> {
    this.active = false;
  }

  setCookie(_reply: FastifyReply, _token: string): void {}
  clearCookie(_reply: FastifyReply): void {}
  async requirePortal(
    _request: FastifyRequest,
    _reply: FastifyReply,
  ): Promise<unknown> {
    return undefined;
  }
}

async function readUntil(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  pattern: string,
): Promise<string> {
  const decoder = new TextDecoder();
  let value = "";
  for (let reads = 0; reads < 20; reads += 1) {
    const result = await reader.read();
    if (result.done) throw new Error(`Stream ended before ${pattern}.`);
    value += decoder.decode(result.value, { stream: true });
    if (value.includes(pattern)) return value;
  }
  throw new Error(`Timed out waiting for ${pattern}.`);
}

async function readUntilDone(
  reader: ReadableStreamDefaultReader<Uint8Array>,
): Promise<boolean> {
  for (let reads = 0; reads < 20; reads += 1) {
    const result = await reader.read();
    if (result?.done) return true;
  }
  throw new Error("Timed out waiting for revoked stream to close.");
}
