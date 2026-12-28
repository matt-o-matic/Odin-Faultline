import { describe, expect, it } from "vitest";
import { oauthAuthorizationUrl, refreshEmailOAuthCredential } from "./email-oauth.js";

describe("email OAuth lifecycle", () => {
  it("does not treat an OAuth placeholder as a usable credential", async () => {
    let providerCalls = 0;
    const result = await refreshEmailOAuthCredential(
      "gmail",
      {},
      async () => {
        providerCalls += 1;
        return new Response("{}", { status: 200 });
      },
    );
    expect(result).toBeUndefined();
    expect(providerCalls).toBe(0);
  });

  it("requests provider-native read-only scopes and refreshes expired tokens", async () => {
    const previousId = process.env.FAULTLINE_MICROSOFT_OAUTH_CLIENT_ID;
    const previousSecret = process.env.FAULTLINE_MICROSOFT_OAUTH_CLIENT_SECRET;
    process.env.FAULTLINE_MICROSOFT_OAUTH_CLIENT_ID = "client-id";
    process.env.FAULTLINE_MICROSOFT_OAUTH_CLIENT_SECRET = "client-secret";
    const calls: RequestInit[] = [];
    try {
      const refreshed = await refreshEmailOAuthCredential("microsoft-365", { refreshToken: "refresh-token", expiresAt: Date.now() - 1_000 }, async (_input, init) => {
        calls.push(init ?? {});
        return new Response(JSON.stringify({ access_token: "access-token", refresh_token: "new-refresh-token", expires_in: 3_600 }), { status: 200 });
      });
      expect(refreshed?.accessToken).toBe("access-token");
      expect(String(calls[0]?.body)).toContain("scope=offline_access+Mail.Read");
    } finally {
      if (previousId === undefined) delete process.env.FAULTLINE_MICROSOFT_OAUTH_CLIENT_ID;
      else process.env.FAULTLINE_MICROSOFT_OAUTH_CLIENT_ID = previousId;
      if (previousSecret === undefined) delete process.env.FAULTLINE_MICROSOFT_OAUTH_CLIENT_SECRET;
      else process.env.FAULTLINE_MICROSOFT_OAUTH_CLIENT_SECRET = previousSecret;
    }
  });

  it("builds read-only Gmail authorization URLs", () => {
    const previous = process.env.FAULTLINE_GMAIL_OAUTH_CLIENT_ID;
    process.env.FAULTLINE_GMAIL_OAUTH_CLIENT_ID = "client-id";
    try {
      const url = new URL(oauthAuthorizationUrl("gmail", "state", "https://faultline.example/settings"));
      expect(url.searchParams.get("scope")).toBe("https://www.googleapis.com/auth/gmail.readonly");
      expect(url.searchParams.get("state")).toBe("state");
    } finally {
      if (previous === undefined) delete process.env.FAULTLINE_GMAIL_OAUTH_CLIENT_ID;
      else process.env.FAULTLINE_GMAIL_OAUTH_CLIENT_ID = previous;
    }
  });

  it("fails closed when a provider revokes a refresh token", async () => {
    const previousId = process.env.FAULTLINE_GMAIL_OAUTH_CLIENT_ID;
    const previousSecret = process.env.FAULTLINE_GMAIL_OAUTH_CLIENT_SECRET;
    process.env.FAULTLINE_GMAIL_OAUTH_CLIENT_ID = "client-id";
    process.env.FAULTLINE_GMAIL_OAUTH_CLIENT_SECRET = "client-secret";
    try {
      const result = await refreshEmailOAuthCredential("gmail", { refreshToken: "revoked", expiresAt: Date.now() - 1_000 }, async () => new Response("{}", { status: 400 }));
      expect(result).toBeUndefined();
    } finally {
      if (previousId === undefined) delete process.env.FAULTLINE_GMAIL_OAUTH_CLIENT_ID;
      else process.env.FAULTLINE_GMAIL_OAUTH_CLIENT_ID = previousId;
      if (previousSecret === undefined) delete process.env.FAULTLINE_GMAIL_OAUTH_CLIENT_SECRET;
      else process.env.FAULTLINE_GMAIL_OAUTH_CLIENT_SECRET = previousSecret;
    }
  });
});
