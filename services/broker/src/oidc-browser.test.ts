import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Fastify, {
  type FastifyInstance,
} from "fastify";
import {
  afterAll,
  beforeAll,
  describe,
  expect,
  it,
} from "vitest";
import {
  admissionLimits,
  BrokerAdmissionController,
} from "./admission-control.js";
import { PortalAuth } from "./auth.js";
import {
  OidcPortalAuth,
  type OidcPortalAuthOptions,
} from "./oidc-auth.js";
import { OidcTestProvider } from "./oidc-test-provider.js";
import { RealtimeHub } from "./realtime-hub.js";
import { registerAuthRoutes } from "./routes/auth-routes.js";
import { registerRealtimeRoutes } from "./routes/realtime-routes.js";
import type { StateBackend } from "./state-backend.js";
import { BrokerStore } from "./store.js";

const provider = new OidcTestProvider();
const sessionSecret =
  "faultline-test-session-secret-is-long-enough";

describe("browser OIDC integration", () => {
  beforeAll(async () => provider.start());
  afterAll(async () => provider.stop());

  it("persists no raw authorization/session secret and survives restart", async () => {
    const harness = await createHarness();
    try {
      const start = await harness.app.inject({
        method: "GET",
        url: "/api/auth/oidc/start?returnTo=%2Fruns%3Fstate%3Dactive",
      });
      expect(start.statusCode, start.body).toBe(302);
      expect((await harness.app.inject({
        method: "POST",
        url: "/api/auth/setup",
      })).statusCode).toBe(404);
      expect((await harness.app.inject({
        method: "POST",
        url: "/api/auth/login",
      })).statusCode).toBe(404);
      const authorizationUrl = requiredHeader(start, "location");
      const authorization = new URL(authorizationUrl);
      const state = authorization.searchParams.get("state")!;
      const nonce = authorization.searchParams.get("nonce")!;
      const persistedAuthorization = await readFile(
        harness.dataFile,
        "utf8",
      );
      expect(persistedAuthorization).not.toContain(state);
      expect(persistedAuthorization).not.toContain(nonce);
      expect(persistedAuthorization).not.toContain("codeVerifier");

      const tokenRequestsBefore = provider.tokenRequests;
      const callback = provider.issueAuthorization(authorizationUrl);
      const completed = await harness.app.inject({
        method: "GET",
        url: callbackUrl(callback),
      });
      expect(completed.statusCode).toBe(302);
      expect(completed.headers.location)
        .toBe("/runs?state=active");
      expect(provider.tokenRequests).toBe(tokenRequestsBefore + 1);
      const cookie = sessionCookie(completed);
      const rawToken = cookie.split("=")[1]!;
      expect(rawToken).toMatch(/^fps_[A-Za-z0-9_-]{43}$/);
      expect(requiredHeader(completed, "set-cookie"))
        .toMatch(/HttpOnly; SameSite=Strict; Path=\/; Max-Age=/);

      const persistedSession = await readFile(
        harness.dataFile,
        "utf8",
      );
      expect(persistedSession).not.toContain(rawToken);
      expect(persistedSession).not.toContain("refresh_");
      expect(persistedSession).toContain("protectedRefreshToken");
      expect(persistedSession)
        .toContain('"organizationId": "org_acme"');

      const replay = await harness.app.inject({
        method: "GET",
        url: callbackUrl(callback),
      });
      expect(replay.statusCode).toBe(401);
      expect(provider.tokenRequests).toBe(tokenRequestsBefore + 1);

      const restarted = await createHarness({
        dataFile: harness.dataFile,
      });
      try {
        const session = await restarted.app.inject({
          method: "GET",
          url: "/api/auth/session",
          headers: { cookie },
        });
        expect(session.json()).toMatchObject({
          state: "authenticated",
          method: "oidc",
          user: {
            displayName: "Faultline Test Admin",
            organizationId: "org_acme",
            roles: expect.arrayContaining([
              "tenant-admin",
              "operator",
            ]),
          },
        });

        const second = await signIn(restarted);
        expect(await restarted.store.listPortalSessions("org_acme"))
          .toHaveLength(2);
        const logout = await restarted.app.inject({
          method: "POST",
          url: "/api/auth/logout",
          headers: { cookie },
        });
        expect(logout.statusCode).toBe(204);
        expect(requiredHeader(logout, "set-cookie"))
          .toContain("Max-Age=0");
        expect((await restarted.app.inject({
          method: "GET",
          url: "/api/auth/session",
          headers: { cookie },
        })).json()).toMatchObject({ state: "login" });
        expect((await restarted.app.inject({
          method: "GET",
          url: "/api/auth/session",
          headers: { cookie: second.cookie },
        })).json()).toMatchObject({ state: "authenticated" });
      } finally {
        await restarted.close(false);
      }
    } finally {
      await harness.close();
    }
  });

  it("fails closed on provider and tenant claim errors", async () => {
    const harness = await createHarness();
    try {
      const cases: Array<{
        label: string;
        identity: Parameters<
          OidcTestProvider["issueAuthorization"]
        >[1];
      }> = [
        { label: "nonce", identity: { nonce: "wrong-nonce" } },
        { label: "issuer", identity: { issuer: "https://evil.example" } },
        { label: "audience", identity: { audience: "another-client" } },
        { label: "subject", identity: { subject: null } },
        {
          label: "expiry",
          identity: {
            expiresAt: Math.floor(Date.now() / 1_000) - 1,
          },
        },
        {
          label: "missing tenant",
          identity: { organizationId: null },
        },
        {
          label: "reserved tenant",
          identity: {
            organizationId: "org_faultline_authentication",
          },
        },
        {
          label: "malformed tenant",
          identity: { organizationId: "acme/other" },
        },
      ];
      for (const candidate of cases) {
        const start = await startAuthorization(
          harness,
          "//evil.example/escape",
        );
        const callback = provider.issueAuthorization(
          start,
          candidate.identity,
        );
        const response = await harness.app.inject({
          method: "GET",
          url: callbackUrl(callback),
        });
        expect(
          response.statusCode,
          candidate.label,
        ).toBe(401);
      }

      const providerErrorStart = await startAuthorization(harness);
      const state = new URL(providerErrorStart)
        .searchParams.get("state")!;
      const tokenRequestsBefore = provider.tokenRequests;
      const errorUrl = callbackUrl({
        state,
        error: "access_denied",
        error_description: "provider-secret-must-not-be-returned",
      });
      expect((await harness.app.inject({
        method: "GET",
        url: errorUrl,
      })).statusCode).toBe(401);
      expect((await harness.app.inject({
        method: "GET",
        url: errorUrl,
      })).statusCode).toBe(401);
      expect(provider.tokenRequests).toBe(tokenRequestsBefore);
      expect((await harness.app.inject({
        method: "GET",
        url: "/api/auth/oidc/callback?state=invalid&code=secret",
      })).statusCode).toBe(401);

      const safe = await signIn(harness, "//evil.example/escape");
      expect(safe.location).toBe("/incidents");
    } finally {
      await harness.close();
    }
  });

  it("keeps active cookies stable and coalesces expired session renewal", async () => {
    let now = new Date();
    const harness = await createHarness({
      now: () => now,
      sessionIdleTimeoutSeconds: 120,
      sessionAbsoluteLifetimeSeconds: 300,
    });
    try {
      const initial = await signIn(harness);
      now = addSeconds(now, 61);
      const active = await harness.app.inject({
        method: "GET",
        url: "/api/test/protected",
        headers: { cookie: initial.cookie },
      });
      expect(active.statusCode).toBe(200);
      expect(active.headers["set-cookie"]).toBeUndefined();
      expect((await harness.app.inject({
        method: "GET",
        url: "/api/auth/session",
        headers: { cookie: initial.cookie },
      })).json()).toMatchObject({ state: "authenticated" });

      now = addSeconds(now, 121);
      const refreshesBefore = provider.refreshRequests;
      const [idleRenewed, concurrentRenewal] = await Promise.all([
        harness.app.inject({
          method: "GET",
          url: "/api/auth/session",
          headers: { cookie: initial.cookie },
        }),
        harness.app.inject({
          method: "GET",
          url: "/api/auth/session",
          headers: { cookie: initial.cookie },
        }),
      ]);
      expect(idleRenewed.json()).toMatchObject({
        state: "authenticated",
      });
      expect(concurrentRenewal.json()).toMatchObject({
        state: "authenticated",
      });
      expect(provider.refreshRequests).toBe(refreshesBefore + 1);
      expect(sessionCookie(idleRenewed)).not.toBe(initial.cookie);
      expect(sessionCookie(concurrentRenewal))
        .toBe(sessionCookie(idleRenewed));
      const delayedRenewal = await harness.app.inject({
        method: "GET",
        url: "/api/auth/session",
        headers: { cookie: initial.cookie },
      });
      expect(delayedRenewal.json()).toMatchObject({
        state: "authenticated",
      });
      expect(sessionCookie(delayedRenewal)).toBe(sessionCookie(idleRenewed));
      expect(provider.refreshRequests).toBe(refreshesBefore + 1);

      const absolute = await signIn(harness);
      for (let index = 0; index < 5; index += 1) {
        now = addSeconds(now, 50);
        expect((await harness.app.inject({
          method: "GET",
          url: "/api/auth/session",
          headers: { cookie: absolute.cookie },
        })).json()).toMatchObject({ state: "authenticated" });
      }
      now = addSeconds(now, 51);
      const absoluteRenewed = await harness.app.inject({
        method: "GET",
        url: "/api/auth/session",
        headers: { cookie: absolute.cookie },
      });
      expect(absoluteRenewed.json()).toMatchObject({
        state: "authenticated",
      });
      expect(sessionCookie(absoluteRenewed)).not.toBe(absolute.cookie);
    } finally {
      await harness.close();
    }
  });

  it("delivers the renewed cookie when a real-time stream refreshes the session", async () => {
    let now = new Date();
    const harness = await createHarness({
      now: () => now,
      sessionIdleTimeoutSeconds: 120,
      sessionAbsoluteLifetimeSeconds: 300,
    });
    registerRealtimeRoutes({
      app: harness.app,
      portalAuth: harness.auth,
      backend: {} as StateBackend,
      hub: new RealtimeHub(),
      admission: new BrokerAdmissionController(admissionLimits({})),
      requirePortalPermission: () => harness.auth.requirePortal,
      heartbeatMilliseconds: 20,
    });
    try {
      const initial = await signIn(harness);
      const origin = await harness.app.listen({ host: "127.0.0.1", port: 0 });
      now = addSeconds(now, 121);
      const stream = await fetch(`${origin}/api/stream`, {
        headers: { cookie: initial.cookie },
      });
      expect(stream.status).toBe(200);
      const renewed = stream.headers.get("set-cookie")?.split(";")[0];
      expect(renewed).toMatch(/^faultline_session=/);
      expect(renewed).not.toBe(initial.cookie);

      const reader = stream.body!.getReader();
      const decoder = new TextDecoder();
      let received = "";
      while ((received.match(/: keepalive/g) ?? []).length < 3) {
        const chunk = await reader.read();
        expect(chunk.done, "stream closed after session renewal").toBe(false);
        received += decoder.decode(chunk.value, { stream: true });
      }
      await reader.cancel();

      const followUp = await harness.app.inject({
        method: "GET",
        url: "/api/test/protected",
        headers: { cookie: renewed! },
      });
      expect(followUp.statusCode).toBe(200);
      expect(followUp.headers["set-cookie"]).toBeUndefined();
    } finally {
      await harness.close();
    }
  });

  it("marks production HTTPS browser cookies secure", async () => {
    const harness = await createHarness();
    const app = Fastify({ logger: false });
    try {
      const secureAuth = new OidcPortalAuth(harness.store, {
        issuer: "https://identity.example",
        clientId: provider.clientId,
        clientSecret: provider.clientSecret,
        redirectUri:
          "https://faultline.example/api/auth/oidc/callback",
        sessionSecret,
      });
      app.get("/cookie", (_request, reply) => {
        secureAuth.setCookie(
          reply,
          `fps_${"a".repeat(43)}`,
          120,
        );
        return { ok: true };
      });
      const response = await app.inject({
        method: "GET",
        url: "/cookie",
      });
      expect(requiredHeader(response, "set-cookie"))
        .toContain("; Secure");
    } finally {
      await app.close();
      await harness.close();
    }
  });

  it("keeps durable sessions available through a provider outage and recovers without restart", async () => {
    const harness = await createHarness();
    let restarted: Harness | undefined;
    try {
      const signedIn = await signIn(harness);
      provider.setAvailable(false);
      restarted = await createHarness({
        dataFile: harness.dataFile,
      });

      const existing = await restarted.app.inject({
        method: "GET",
        url: "/api/auth/session",
        headers: { cookie: signedIn.cookie },
      });
      expect(existing.statusCode).toBe(200);
      expect(existing.json()).toMatchObject({
        state: "authenticated",
        method: "oidc",
      });
      expect((await restarted.app.inject({
        method: "GET",
        url: "/api/auth/session",
      })).json()).toMatchObject({
        state: "login",
        method: "oidc",
      });

      const unavailable = await restarted.app.inject({
        method: "GET",
        url: "/api/auth/oidc/start",
      });
      expect(unavailable.statusCode).toBe(503);
      expect(unavailable.json()).toEqual({
        error: "Identity provider is unavailable",
      });
      expect(unavailable.body).not.toContain(provider.issuer);

      provider.setAvailable(true);
      expect((await restarted.app.inject({
        method: "GET",
        url: "/api/auth/oidc/start",
      })).statusCode).toBe(302);
    } finally {
      provider.setAvailable(true);
      await restarted?.close(false);
      await harness.close();
    }
  });

  it("keeps an expired browser session recoverable through a temporary provider outage", async () => {
    let now = new Date();
    const harness = await createHarness({
      now: () => now,
      sessionIdleTimeoutSeconds: 60,
      sessionAbsoluteLifetimeSeconds: 300,
    });
    try {
      const signedIn = await signIn(harness);
      now = addSeconds(now, 61);
      provider.setAvailable(false);
      expect((await harness.app.inject({
        method: "GET",
        url: "/api/auth/session",
        headers: { cookie: signedIn.cookie },
      })).json()).toMatchObject({ state: "login" });

      provider.setAvailable(true);
      const recovered = await harness.app.inject({
        method: "GET",
        url: "/api/auth/session",
        headers: { cookie: signedIn.cookie },
      });
      expect(recovered.json()).toMatchObject({
        state: "authenticated",
      });
      expect(sessionCookie(recovered)).not.toBe(signedIn.cookie);
    } finally {
      provider.setAvailable(true);
      await harness.close();
    }
  });

  it("refreshes browser signing keys after provider rotation", async () => {
    const harness = await createHarness();
    try {
      await signIn(harness);
      const authorization = await startAuthorization(harness);
      const callback = provider.issueAuthorization(authorization);
      await provider.rotateSigningKey();
      const rotated = await harness.app.inject({
        method: "GET",
        url: callbackUrl(callback),
      });
      expect(rotated.statusCode).toBe(302);
      expect(sessionCookie(rotated)).toMatch(
        /^faultline_session=fps_/,
      );
    } finally {
      await harness.close();
    }
  });
});

interface Harness {
  app: FastifyInstance;
  auth: OidcPortalAuth;
  store: BrokerStore;
  dataFile: string;
  close(removeDirectory?: boolean): Promise<void>;
}

async function createHarness(
  overrides: Partial<OidcPortalAuthOptions> & {
    dataFile?: string;
  } = {},
): Promise<Harness> {
  const directory = overrides.dataFile
    ? undefined
    : await mkdtemp(join(tmpdir(), "faultline-oidc-browser-"));
  const dataFile = overrides.dataFile
    ?? join(directory!, "broker.json");
  const store = new BrokerStore(dataFile);
  await store.initialize();
  const auth = new OidcPortalAuth(store, {
    issuer: provider.issuer,
    clientId: provider.clientId,
    clientSecret: provider.clientSecret,
    redirectUri:
      "http://127.0.0.1:9680/api/auth/oidc/callback",
    sessionSecret,
    ...overrides,
  });
  const app = Fastify({ logger: false });
  registerAuthRoutes({
    app,
    store,
    portalAuth: auth,
    localPortalAuth: new PortalAuth(
      join(directory ?? tmpdir(), "unused-local-auth.json"),
    ),
  });
  app.get(
    "/api/test/protected",
    { preHandler: auth.requirePortal },
    (request) => ({
      user: auth.session(request)?.userId,
    }),
  );
  return {
    app,
    auth,
    store,
    dataFile,
    async close(removeDirectory = true) {
      await app.close();
      if (directory && removeDirectory) {
        await rm(directory, { recursive: true, force: true });
      }
    },
  };
}

async function startAuthorization(
  harness: Harness,
  returnTo = "/incidents",
): Promise<string> {
  const response = await harness.app.inject({
    method: "GET",
    url: `/api/auth/oidc/start?returnTo=${encodeURIComponent(returnTo)}`,
  });
  expect(response.statusCode, response.body).toBe(302);
  return requiredHeader(response, "location");
}

async function signIn(
  harness: Harness,
  returnTo = "/incidents",
): Promise<{ cookie: string; location: string }> {
  const authorization = await startAuthorization(harness, returnTo);
  const response = await harness.app.inject({
    method: "GET",
    url: callbackUrl(provider.issueAuthorization(authorization)),
  });
  expect(response.statusCode).toBe(302);
  return {
    cookie: sessionCookie(response),
    location: requiredHeader(response, "location"),
  };
}

function callbackUrl(parameters: Record<string, string>): string {
  return `/api/auth/oidc/callback?${new URLSearchParams(
    parameters,
  ).toString()}`;
}

function requiredHeader(
  response: { headers: Record<string, unknown> },
  name: string,
): string {
  const value = response.headers[name];
  if (typeof value !== "string") {
    throw new Error(`Response did not include ${name}.`);
  }
  return value;
}

function sessionCookie(
  response: { headers: Record<string, unknown> },
): string {
  return requiredHeader(response, "set-cookie").split(";")[0]!;
}

function addSeconds(value: Date, seconds: number): Date {
  return new Date(value.getTime() + seconds * 1_000);
}
