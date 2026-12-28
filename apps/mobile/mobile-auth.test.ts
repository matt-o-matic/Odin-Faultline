import {
  describe,
  expect,
  it,
} from "vitest";
import {
  MobileCredentialStore,
  completeMobileAuthorization,
  mobileTokenFromResponse,
  mobileTokenNeedsRefresh,
  normalizeBrokerUrl,
  parseMobileAuthConfig,
  parseStoredMobileToken,
  refreshMobileAuthorization,
  type SecureKeyValueStore,
} from "./mobile-auth.js";

const config = {
  issuer: "https://identity.example",
  clientId: "faultline-mobile",
  audience: "faultline-api",
  scopes: ["openid", "profile", "email"],
};

describe("mobile OIDC credential boundary", () => {
  it("validates provider-neutral configuration and broker origins", () => {
    expect(parseMobileAuthConfig(config)).toEqual(config);
    expect(normalizeBrokerUrl("https://faultline.example/"))
      .toBe("https://faultline.example");
    expect(normalizeBrokerUrl("http://127.0.0.1:9680"))
      .toBe("http://127.0.0.1:9680");
    expect(() => normalizeBrokerUrl("http://faultline.example"))
      .toThrow(/https/i);
    expect(() => normalizeBrokerUrl("https://user:secret@example.test"))
      .toThrow(/credentials or a path/i);
    expect(() => parseMobileAuthConfig({
      ...config,
      issuer: "http://identity.example",
    })).toThrow(/secure origin/i);
    expect(() => parseMobileAuthConfig({
      ...config,
      scopes: ["profile"],
    })).toThrow(/invalid/i);
  });

  it("requires an explicit expiring bearer response", () => {
    const now = Date.now();
    const issuedAt = Math.floor(now / 1_000);
    const token = mobileTokenFromResponse({
      accessToken: "access-one",
      refreshToken: "refresh-one",
      idToken: "identity-one",
      tokenType: "Bearer",
      scope: "openid profile",
      issuedAt,
      expiresIn: 3_600,
    }, config, undefined, now);
    expect(token).toMatchObject({
      schemaVersion: 1,
      issuer: config.issuer,
      clientId: config.clientId,
      accessToken: "access-one",
      refreshToken: "refresh-one",
      idToken: "identity-one",
      tokenType: "bearer",
      issuedAt: issuedAt * 1_000,
      expiresAt: (issuedAt + 3_600) * 1_000,
    });
    expect(mobileTokenNeedsRefresh(token, now)).toBe(false);
    expect(mobileTokenNeedsRefresh(
      token,
      token.expiresAt - 30_000,
    )).toBe(true);
    for (const invalid of [
      {},
      { accessToken: "access", issuedAt, expiresIn: undefined },
      { accessToken: "access", issuedAt, expiresIn: -1 },
      {
        accessToken: "access",
        tokenType: "mac",
        issuedAt,
        expiresIn: 60,
      },
      {
        accessToken: "access value",
        issuedAt,
        expiresIn: 60,
      },
    ]) {
      expect(() => mobileTokenFromResponse(
        invalid,
        config,
        undefined,
        now,
      )).toThrow();
    }
  });

  it("rotates refresh credentials without crossing identities", () => {
    const now = Date.now();
    const issuedAt = Math.floor(now / 1_000);
    const original = mobileTokenFromResponse({
      accessToken: "access-one",
      refreshToken: "refresh-one",
      idToken: "identity-one",
      issuedAt,
      expiresIn: 60,
    }, config, undefined, now);
    const retained = mobileTokenFromResponse({
      accessToken: "access-two",
      issuedAt: issuedAt + 30,
      expiresIn: 60,
    }, config, original, now + 30_000);
    expect(retained.refreshToken).toBe("refresh-one");
    expect(retained.idToken).toBe("identity-one");
    const rotated = mobileTokenFromResponse({
      accessToken: "access-three",
      refreshToken: "refresh-three",
      idToken: "identity-three",
      issuedAt: issuedAt + 40,
      expiresIn: 60,
    }, config, retained, now + 40_000);
    expect(rotated.refreshToken).toBe("refresh-three");
    expect(rotated.idToken).toBe("identity-three");
    expect(mobileTokenFromResponse({
      accessToken: "other-access",
      issuedAt: issuedAt + 50,
      expiresIn: 60,
    }, { ...config, clientId: "another-client" }, rotated, now + 50_000)
      .refreshToken).toBeUndefined();
  });

  it("exchanges only a matching single native callback", async () => {
    const now = Date.now();
    const calls: unknown[] = [];
    const exchange = async (input: unknown) => {
      calls.push(input);
      return {
        accessToken: "access",
        refreshToken: "refresh",
        issuedAt: Math.floor(now / 1_000),
        expiresIn: 3_600,
      };
    };
    const context = {
      state: "expected-state",
      codeVerifier: "pkce-verifier",
      redirectUri: "faultline:/auth",
    };
    const token = await completeMobileAuthorization({
      type: "success",
      code: "authorization-code",
      state: "expected-state",
    }, context, config, exchange, now);
    expect(token?.accessToken).toBe("access");
    expect(calls).toEqual([{
      clientId: config.clientId,
      code: "authorization-code",
      codeVerifier: "pkce-verifier",
      redirectUri: "faultline:/auth",
    }]);

    await expect(completeMobileAuthorization({
      type: "success",
      code: "authorization-code",
      state: "attacker-state",
    }, context, config, exchange, now)).rejects.toThrow(/invalid callback/i);
    expect(await completeMobileAuthorization({
      type: "cancel",
    }, context, config, exchange, now)).toBeUndefined();
    expect(calls).toHaveLength(1);
  });

  it("refreshes the same identity and honors refresh-token rotation", async () => {
    const now = Date.now();
    const issuedAt = Math.floor(now / 1_000);
    const current = mobileTokenFromResponse({
      accessToken: "old-access",
      refreshToken: "old-refresh",
      issuedAt,
      expiresIn: 60,
    }, config, undefined, now);
    const next = await refreshMobileAuthorization(
      current,
      config,
      async (input) => {
        expect(input).toEqual({
          clientId: config.clientId,
          refreshToken: "old-refresh",
        });
        return {
          accessToken: "new-access",
          refreshToken: "new-refresh",
          issuedAt: issuedAt + 30,
          expiresIn: 3_600,
        };
      },
      now + 30_000,
    );
    expect(next).toMatchObject({
      accessToken: "new-access",
      refreshToken: "new-refresh",
    });
    await expect(refreshMobileAuthorization(
      current,
      { ...config, issuer: "https://other.example" },
      async () => ({}),
      now,
    )).rejects.toThrow(/configuration changed/i);
  });

  it("uses only the supplied secure store and erases corrupt state", async () => {
    const memory = new Map<string, string>();
    const operations: string[] = [];
    const adapter: SecureKeyValueStore = {
      async getItemAsync(key) {
        operations.push(`get:${key}`);
        return memory.get(key) ?? null;
      },
      async setItemAsync(key, value) {
        operations.push(`set:${key}`);
        memory.set(key, value);
      },
      async deleteItemAsync(key) {
        operations.push(`delete:${key}`);
        memory.delete(key);
      },
    };
    const store = new MobileCredentialStore(adapter, "identity");
    memory.set("identity", '{"accessToken":"partial"}');
    expect(await store.load()).toBeUndefined();
    expect(memory.has("identity")).toBe(false);

    const now = Date.now();
    const token = mobileTokenFromResponse({
      accessToken: "access",
      refreshToken: "refresh",
      issuedAt: Math.floor(now / 1_000),
      expiresIn: 3_600,
    }, config, undefined, now);
    await store.save(token);
    expect(await store.load()).toEqual(token);
    expect(parseStoredMobileToken(memory.get("identity")!))
      .toEqual(token);
    await store.clear();
    expect(memory.has("identity")).toBe(false);
    expect(operations).toEqual([
      "get:identity",
      "delete:identity",
      "set:identity",
      "get:identity",
      "delete:identity",
    ]);
  });
});
