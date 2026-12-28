import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import type { EmailAdapterCredential } from "./email-adapters.js";
import type { EmailAdapterId } from "@faultline/contracts";

export interface EmailOAuthAccountDraft {
  id: string;
  label: string;
  enabled: boolean;
  adapterId: Exclude<EmailAdapterId, "imap">;
  filterIds: string[];
  pollIntervalSeconds: number;
  mailbox?: string;
  labelId?: string;
  folderId?: string;
}

interface TokenResponse {
  access_token?: unknown;
  refresh_token?: unknown;
  expires_in?: unknown;
}

export interface EmailOAuthStatePayload {
  organizationId: string;
  credentialId: string;
  adapterId: Exclude<EmailAdapterId, "imap">;
  redirectUri: string;
  codeVerifier: string;
  expiresAt: number;
  accountDraft?: EmailOAuthAccountDraft;
  expectedRevisionId?: string;
  previousCredentialId?: string;
}

export function createEmailOAuthState(input: Omit<EmailOAuthStatePayload, "codeVerifier" | "expiresAt">, secret: string): { state: string; codeChallenge: string } {
  const codeVerifier = randomBytes(32).toString("base64url");
  const payload: EmailOAuthStatePayload = { ...input, codeVerifier, expiresAt: Date.now() + 10 * 60_000 };
  const plaintext = Buffer.from(JSON.stringify(payload), "utf8");
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", oauthStateKey(secret), iv);
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  return {
    state: `v1.${iv.toString("base64url")}.${ciphertext.toString("base64url")}.${cipher.getAuthTag().toString("base64url")}`,
    codeChallenge: createHash("sha256").update(codeVerifier, "utf8").digest("base64url"),
  };
}

export function readEmailOAuthState(state: string, secret: string): EmailOAuthStatePayload | undefined {
  const parts = state.split(".");
  if (parts.length !== 4 || parts[0] !== "v1" || parts.some((part) => part.length > 2_000)) return undefined;
  try {
    const decipher = createDecipheriv("aes-256-gcm", oauthStateKey(secret), Buffer.from(parts[1]!, "base64url"));
    decipher.setAuthTag(Buffer.from(parts[3]!, "base64url"));
    const payload = JSON.parse(Buffer.concat([decipher.update(Buffer.from(parts[2]!, "base64url")), decipher.final()]).toString("utf8")) as EmailOAuthStatePayload;
    if (!payload.organizationId || !payload.credentialId || !payload.redirectUri || !payload.codeVerifier || !Number.isFinite(payload.expiresAt) || payload.expiresAt < Date.now()) return undefined;
    if (payload.adapterId !== "gmail" && payload.adapterId !== "microsoft-365") return undefined;
    return payload;
  } catch {
    return undefined;
  }
}

/** Refreshes provider-native read-only OAuth tokens inside the broker worker. */
export async function refreshEmailOAuthCredential(
  adapterId: Exclude<EmailAdapterId, "imap">,
  credential: EmailAdapterCredential,
  fetchImpl: typeof fetch = fetch,
): Promise<EmailAdapterCredential | undefined> {
  if (credential.accessToken && (!credential.expiresAt || credential.expiresAt > Date.now() + 60_000)) return credential;
  if (!credential.refreshToken) return undefined;
  const clientId = adapterId === "gmail" ? process.env.FAULTLINE_GMAIL_OAUTH_CLIENT_ID?.trim() : process.env.FAULTLINE_MICROSOFT_OAUTH_CLIENT_ID?.trim();
  const clientSecret = adapterId === "gmail" ? process.env.FAULTLINE_GMAIL_OAUTH_CLIENT_SECRET?.trim() : process.env.FAULTLINE_MICROSOFT_OAUTH_CLIENT_SECRET?.trim();
  if (!clientId || !clientSecret) return undefined;
  const endpoint = adapterId === "gmail"
    ? "https://oauth2.googleapis.com/token"
    : "https://login.microsoftonline.com/common/oauth2/v2.0/token";
  const body = new URLSearchParams({
    client_id: clientId,
    client_secret: clientSecret,
    refresh_token: credential.refreshToken,
    grant_type: "refresh_token",
    ...(adapterId === "microsoft-365" ? { scope: "offline_access Mail.Read" } : {}),
  });
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 20_000);
  try {
    const response = await fetchImpl(endpoint, {
      method: "POST",
      redirect: "error",
      signal: controller.signal,
      headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
      body,
    });
    const raw = await boundedResponseText(response, 32 * 1024);
    if (!response.ok) return undefined;
    const parsed = JSON.parse(raw) as TokenResponse;
    if (typeof parsed.access_token !== "string" || typeof parsed.expires_in !== "number" || !Number.isFinite(parsed.expires_in)) return undefined;
    return {
      accessToken: parsed.access_token,
      refreshToken: typeof parsed.refresh_token === "string" ? parsed.refresh_token : credential.refreshToken,
      expiresAt: Date.now() + Math.max(30, parsed.expires_in) * 1_000,
    };
  } catch {
    return undefined;
  } finally {
    clearTimeout(timeout);
  }
}

export async function exchangeEmailOAuthCode(
  adapterId: Exclude<EmailAdapterId, "imap">,
  code: string,
  redirectUri: string,
  codeVerifier?: string,
  fetchImpl: typeof fetch = fetch,
): Promise<EmailAdapterCredential | undefined> {
  const clientId = adapterId === "gmail" ? process.env.FAULTLINE_GMAIL_OAUTH_CLIENT_ID?.trim() : process.env.FAULTLINE_MICROSOFT_OAUTH_CLIENT_ID?.trim();
  const clientSecret = adapterId === "gmail" ? process.env.FAULTLINE_GMAIL_OAUTH_CLIENT_SECRET?.trim() : process.env.FAULTLINE_MICROSOFT_OAUTH_CLIENT_SECRET?.trim();
  if (!clientId || !clientSecret || code.length > 4_096) return undefined;
  const endpoint = adapterId === "gmail" ? "https://oauth2.googleapis.com/token" : "https://login.microsoftonline.com/common/oauth2/v2.0/token";
  const body = new URLSearchParams({ client_id: clientId, client_secret: clientSecret, code, redirect_uri: redirectUri, grant_type: "authorization_code", ...(codeVerifier ? { code_verifier: codeVerifier } : {}) });
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 20_000);
  try {
    const response = await fetchImpl(endpoint, { method: "POST", redirect: "error", signal: controller.signal, headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" }, body });
    const raw = await boundedResponseText(response, 32 * 1024);
    if (!response.ok) return undefined;
    const parsed = JSON.parse(raw) as TokenResponse;
    if (typeof parsed.access_token !== "string" || typeof parsed.expires_in !== "number") return undefined;
    return { accessToken: parsed.access_token, refreshToken: typeof parsed.refresh_token === "string" ? parsed.refresh_token : undefined, expiresAt: Date.now() + Math.max(30, parsed.expires_in) * 1_000 };
  } catch {
    return undefined;
  } finally {
    clearTimeout(timeout);
  }
}

/** Reads the identity selected during a Gmail consent flow without widening
 * the mailbox scope or retaining the access token outside the credential. */
export async function resolveGmailOAuthIdentity(
  credential: EmailAdapterCredential,
  fetchImpl: typeof fetch = fetch,
): Promise<string | undefined> {
  if (!credential.accessToken) return undefined;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 20_000);
  try {
    const response = await fetchImpl(
      "https://gmail.googleapis.com/gmail/v1/users/me/profile",
      {
        method: "GET",
        redirect: "error",
        signal: controller.signal,
        headers: {
          authorization: `Bearer ${credential.accessToken}`,
          accept: "application/json",
        },
      },
    );
    const raw = await boundedResponseText(response, 32 * 1024);
    if (!response.ok) return undefined;
    const profile = JSON.parse(raw) as { emailAddress?: unknown };
    if (typeof profile.emailAddress !== "string") return undefined;
    const identity = profile.emailAddress.trim().toLowerCase();
    return /^[^\s@]+@[^\s@]+\.[^\s@]+$/u.test(identity) && identity.length <= 320
      ? identity
      : undefined;
  } catch {
    return undefined;
  } finally {
    clearTimeout(timeout);
  }
}

export function oauthAuthorizationUrl(adapterId: Exclude<EmailAdapterId, "imap">, state: string, redirectUri: string, codeChallenge?: string): string {
  const clientId = adapterId === "gmail" ? process.env.FAULTLINE_GMAIL_OAUTH_CLIENT_ID?.trim() : process.env.FAULTLINE_MICROSOFT_OAUTH_CLIENT_ID?.trim();
  if (!clientId) throw new Error("OAuth client is not configured.");
  const url = new URL(adapterId === "gmail" ? "https://accounts.google.com/o/oauth2/v2/auth" : "https://login.microsoftonline.com/common/oauth2/v2.0/authorize");
  url.searchParams.set("client_id", clientId);
  url.searchParams.set("redirect_uri", redirectUri);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("state", state);
  url.searchParams.set("access_type", "offline");
  url.searchParams.set("prompt", "consent");
  url.searchParams.set("scope", adapterId === "gmail" ? "https://www.googleapis.com/auth/gmail.readonly" : "offline_access Mail.Read");
  if (codeChallenge) {
    url.searchParams.set("code_challenge", codeChallenge);
    url.searchParams.set("code_challenge_method", "S256");
  }
  return url.toString();
}

function oauthStateKey(secret: string): Buffer {
  return /^[a-f0-9]{64}$/iu.test(secret)
    ? Buffer.from(secret, "hex")
    : createHash("sha256").update(secret, "utf8").digest();
}

async function boundedResponseText(response: Response, maxBytes: number): Promise<string> {
  if (!response.body) {
    const text = await response.text();
    if (Buffer.byteLength(text, "utf8") > maxBytes) throw new Error("Email OAuth response exceeds the configured bound.");
    return text;
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const next = await reader.read();
      if (next.done) break;
      total += next.value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        throw new Error("Email OAuth response exceeds the configured bound.");
      }
      chunks.push(next.value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks.map((chunk) => Buffer.from(chunk))).toString("utf8");
}
