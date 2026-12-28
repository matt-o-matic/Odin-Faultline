import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Fastify, { type FastifyInstance } from "fastify";
import {
  afterAll,
  beforeAll,
  describe,
  expect,
  it,
} from "vitest";
import { OidcPortalAuth } from "./oidc-auth.js";
import {
  OidcTestProvider,
  type IdentityOverrides,
} from "./oidc-test-provider.js";
import { BrokerStore } from "./store.js";

const provider = new OidcTestProvider();
const mobileAudience = "faultline-test-mobile-api";

describe("native mobile bearer authentication", () => {
  beforeAll(async () => provider.start());
  afterAll(async () => provider.stop());

  it("accepts signed tenant identity and provider key rotation", async () => {
    const harness = await createHarness();
    try {
      expect(harness.auth.mobileConfiguration()).toEqual({
        issuer: provider.issuer,
        clientId: "faultline-test-mobile",
        scopes: ["openid", "profile", "email", "offline_access"],
        audience: mobileAudience,
      });
      const initial = await provider.signAccessToken(mobileAudience);
      expect((await authorize(harness.app, initial)).json())
        .toMatchObject({
          userId: expect.stringMatching(/^oidc:mem_/),
          organizationId: "org_acme",
          roles: expect.arrayContaining([
            "tenant-admin",
            "operator",
          ]),
          authMethod: "oidc",
        });

      await provider.rotateSigningKey();
      const rotated = await provider.signAccessToken(mobileAudience);
      expect((await authorize(harness.app, rotated)).statusCode)
        .toBe(200);
    } finally {
      await harness.close();
    }
  });

  it("rejects invalid JWT identity without a fallback", async () => {
    const harness = await createHarness();
    try {
      const cases: Array<{
        label: string;
        identity: IdentityOverrides;
      }> = [
        {
          label: "issuer",
          identity: { issuer: "https://evil.example" },
        },
        {
          label: "audience",
          identity: { audience: "another-api" },
        },
        { label: "subject", identity: { subject: null } },
        {
          label: "expiry",
          identity: {
            expiresAt: Math.floor(Date.now() / 1_000) - 1,
          },
        },
        {
          label: "missing expiry",
          identity: { expiresAt: null },
        },
        {
          label: "missing tenant",
          identity: { organizationId: null },
        },
        {
          label: "malformed tenant",
          identity: { organizationId: "acme/other" },
        },
        {
          label: "reserved tenant",
          identity: {
            organizationId: "org_faultline_authentication",
          },
        },
      ];
      for (const candidate of cases) {
        const token = await provider.signAccessToken(
          mobileAudience,
          candidate.identity,
        );
        expect(
          (await authorize(harness.app, token)).statusCode,
          candidate.label,
        ).toBe(401);
      }
      expect((await harness.app.inject({
        method: "GET",
        url: "/protected",
      })).statusCode).toBe(401);
      expect((await harness.app.inject({
        method: "GET",
        url: "/protected",
        headers: {
          authorization: "Bearer malformed.token.value",
        },
      })).statusCode).toBe(401);
    } finally {
      await harness.close();
    }
  });

  it("authenticates opaque tokens through bounded confidential introspection", async () => {
    const harness = await createHarness();
    try {
      const before = provider.introspectionRequests;
      const token = provider.registerOpaqueToken(mobileAudience);
      const response = await authorize(harness.app, token);
      expect(response.statusCode).toBe(200);
      expect(response.json()).toMatchObject({
        organizationId: "org_acme",
        authMethod: "oidc",
      });
      expect(provider.introspectionRequests).toBe(before + 1);
      expect((await authorize(
        harness.app,
        "unknown-opaque-token",
      )).statusCode).toBe(401);

      const unauthenticated = await createHarness({
        introspectionClientSecret: "",
      });
      try {
        expect((await authorize(
          unauthenticated.app,
          provider.registerOpaqueToken(mobileAudience),
        )).statusCode).toBe(401);
      } finally {
        await unauthenticated.close();
      }
    } finally {
      await harness.close();
    }
  });

  it("shares durable role overrides and disablement with browser sessions", async () => {
    const harness = await createHarness();
    try {
      const initial = await provider.signAccessToken(mobileAudience);
      expect((await authorize(harness.app, initial)).statusCode).toBe(200);
      const [membership] = await harness.store.listTenantMemberships(
        "org_acme",
      );
      expect(membership).toBeDefined();
      await harness.store.establishTenantMembership({
        organizationId: "org_acme",
        issuer: provider.issuer,
        subject: "backup-admin",
        displayName: "Backup Admin",
        providerRoles: ["tenant-admin"],
      });

      await harness.store.setTenantMembershipRoles(
        "org_acme",
        membership!.membershipId,
        ["viewer"],
        "oidc:tenant-admin",
      );
      const overridden = await authorize(
        harness.app,
        await provider.signAccessToken(mobileAudience),
      );
      expect(overridden.statusCode).toBe(200);
      expect(overridden.json().roles).toEqual(["viewer"]);

      await harness.store.disableTenantMembership(
        "org_acme",
        membership!.membershipId,
        "oidc:tenant-admin",
      );
      expect((await authorize(
        harness.app,
        await provider.signAccessToken(mobileAudience),
      )).statusCode).toBe(401);
    } finally {
      await harness.close();
    }
  });

  it("fails closed on unverifiable rotation during outage and recovers", async () => {
    const harness = await createHarness();
    try {
      const initial = await provider.signAccessToken(mobileAudience);
      provider.setAvailable(false);
      expect((await authorize(harness.app, initial)).statusCode)
        .toBe(401);
      provider.setAvailable(true);
      expect((await authorize(harness.app, initial)).statusCode)
        .toBe(200);
      await provider.rotateSigningKey();
      const rotated = await provider.signAccessToken(mobileAudience);
      provider.setAvailable(false);
      const unavailable = await authorize(harness.app, rotated);
      expect(unavailable.statusCode).toBe(401);
      expect(unavailable.json()).toEqual({
        error: "OIDC access token is invalid or expired",
      });
      expect(unavailable.body).not.toContain(provider.issuer);

      provider.setAvailable(true);
      expect((await authorize(harness.app, rotated)).statusCode)
        .toBe(200);
    } finally {
      provider.setAvailable(true);
      await harness.close();
    }
  });
});

interface Harness {
  app: FastifyInstance;
  auth: OidcPortalAuth;
  store: BrokerStore;
  close(): Promise<void>;
}

async function createHarness(
  overrides: {
    introspectionClientSecret?: string;
  } = {},
): Promise<Harness> {
  const directory = await mkdtemp(
    join(tmpdir(), "faultline-oidc-mobile-"),
  );
  const store = new BrokerStore(join(directory, "broker.json"));
  await store.initialize();
  const auth = new OidcPortalAuth(store, {
    issuer: provider.issuer,
    clientId: provider.clientId,
    clientSecret: provider.clientSecret,
    mobileClientId: "faultline-test-mobile",
    audience: mobileAudience,
    introspectionClientId: provider.clientId,
    introspectionClientSecret:
      overrides.introspectionClientSecret
      ?? provider.clientSecret,
    redirectUri:
      "http://127.0.0.1:9680/api/auth/oidc/callback",
    sessionSecret:
      "faultline-mobile-test-session-secret-is-long",
    jwksCooldownMilliseconds: 0,
  });
  const app = Fastify({ logger: false });
  app.get(
    "/protected",
    { preHandler: auth.requirePortal },
    (request) => auth.session(request),
  );
  return {
    app,
    auth,
    store,
    async close() {
      await app.close();
      await rm(directory, { recursive: true, force: true });
    },
  };
}

function authorize(app: FastifyInstance, token: string) {
  return app.inject({
    method: "GET",
    url: "/protected",
    headers: { authorization: `Bearer ${token}` },
  });
}
