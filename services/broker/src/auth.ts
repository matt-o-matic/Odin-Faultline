import { randomBytes, scrypt, timingSafeEqual } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { promisify } from "node:util";
import type { PortalPermission } from "@faultline/contracts";
import type { FastifyReply, FastifyRequest } from "fastify";
import { openToken, sealToken } from "./sealed-token.js";

const scryptAsync = promisify(scrypt);
const sessionCookie = "faultline_session";

interface AuthFile {
  displayName: string;
  passwordHash: string;
  salt: string;
  createdAt: string;
}

export interface PortalSession {
  sessionId?: string;
  issuedAt?: number;
  absoluteExpiresAt?: number;
  userId: string;
  displayName: string;
  organizationId: string;
  roles: string[];
  authMethod: "local" | "oidc";
  expiresAt: number;
  /**
   * Upper bound on this session's permissions. Present only for delegated
   * MCP principals; their effective permissions are role permissions
   * intersected with this ceiling, so a scope never grants a role.
   */
  permissionCeiling?: readonly PortalPermission[];
}

export interface PortalLoginResult { token: string; displayName: string; session: PortalSession }

export interface PortalAuthenticator {
  readonly mode: "local" | "oidc";
  configured(): Promise<boolean>;
  authenticate(request: FastifyRequest): Promise<PortalSession | undefined>;
  revalidate(request: FastifyRequest): Promise<PortalSession | undefined>;
  session(request: FastifyRequest): PortalSession | undefined;
  logout(request: FastifyRequest): Promise<void>;
  setCookie(
    reply: FastifyReply,
    token: string,
    maxAgeSeconds?: number,
  ): void;
  clearCookie(reply: FastifyReply): void;
  requirePortal(request: FastifyRequest, reply: FastifyReply): Promise<unknown>;
}

export class PortalAuth {
  readonly mode = "local" as const;
  private cachedAuth?: AuthFile;

  constructor(private readonly filePath: string) {}

  async configured(): Promise<boolean> {
    return Boolean(await this.readAuthFile());
  }

  async setup(displayName: string, password: string): Promise<PortalLoginResult> {
    if (await this.configured()) throw new Error("Portal authentication is already configured");
    validateCredentials(displayName, password);
    const salt = randomBytes(24).toString("base64url");
    const passwordHash = await hashPassword(password, salt);
    const authFile = { displayName: displayName.trim(), passwordHash, salt, createdAt: new Date().toISOString() } satisfies AuthFile;
    await mkdir(dirname(this.filePath), { recursive: true });
    await writeFile(
      this.filePath,
      `${JSON.stringify(authFile, null, 2)}\n`,
      { encoding: "utf8", mode: 0o600 },
    );
    this.cachedAuth = authFile;
    return this.createSession(displayName.trim());
  }

  async login(password: string): Promise<PortalLoginResult | undefined> {
    const auth = await this.readAuthFile();
    if (!auth) return undefined;
    const candidate = Buffer.from(await hashPassword(password, auth.salt), "base64url");
    const expected = Buffer.from(auth.passwordHash, "base64url");
    if (candidate.length !== expected.length || !timingSafeEqual(candidate, expected)) return undefined;
    return this.createSession(auth.displayName);
  }

  session(request: FastifyRequest): PortalSession | undefined {
    const token = parseCookie(request.headers.cookie)[sessionCookie];
    if (!token || !this.cachedAuth) return undefined;
    const value = openToken<{ kind: "session"; session: PortalSession }>(token, this.cachedAuth.passwordHash);
    return value?.kind === "session" && value.session.expiresAt > Date.now() ? value.session : undefined;
  }

  async authenticate(
    request: FastifyRequest,
  ): Promise<PortalSession | undefined> {
    return this.session(request);
  }

  async revalidate(
    request: FastifyRequest,
  ): Promise<PortalSession | undefined> {
    return this.session(request);
  }

  async logout(_request: FastifyRequest): Promise<void> {
    // Local compatibility sessions are self-contained. Clearing the browser
    // cookie signs out this client; production OIDC sessions are revocable.
  }

  setCookie(
    reply: FastifyReply,
    token: string,
    maxAgeSeconds = 12 * 60 * 60,
  ): void {
    reply.header(
      "set-cookie",
      `${sessionCookie}=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${maxAgeSeconds}`,
    );
  }

  clearCookie(reply: FastifyReply): void {
    reply.header("set-cookie", `${sessionCookie}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0`);
  }

  requirePortal = async (request: FastifyRequest, reply: FastifyReply) => {
    if (!this.session(request)) return reply.code(401).send({ error: "Authentication required" });
  };

  private createSession(displayName: string): PortalLoginResult {
    if (!this.cachedAuth) throw new Error("Local authentication state is unavailable.");
    const session: PortalSession = {
      userId: `local:${displayName}`,
      displayName,
      organizationId: process.env.FAULTLINE_DEFAULT_ORGANIZATION_ID ?? "org_local",
      roles: ["tenant-admin"],
      authMethod: "local",
      expiresAt: Date.now() + 12 * 60 * 60 * 1000,
    };
    const token = sealToken({ kind: "session", session }, this.cachedAuth.passwordHash);
    return { token, displayName, session };
  }

  private async readAuthFile(): Promise<AuthFile | undefined> {
    try {
      this.cachedAuth = JSON.parse(await readFile(this.filePath, "utf8")) as AuthFile;
      return this.cachedAuth;
    } catch {
      return undefined;
    }
  }
}

async function hashPassword(password: string, salt: string): Promise<string> {
  return Buffer.from((await scryptAsync(password, salt, 64)) as ArrayBuffer).toString("base64url");
}

function validateCredentials(displayName: string, password: string): void {
  if (displayName.trim().length < 2 || displayName.trim().length > 80) throw new Error("Display name must be 2–80 characters");
  if (password.length < 10) throw new Error("Password must contain at least 10 characters");
}

function parseCookie(value: string | undefined): Record<string, string> {
  return Object.fromEntries(
    (value ?? "").split(";").flatMap((part) => {
      const index = part.indexOf("=");
      return index > 0 ? [[part.slice(0, index).trim(), part.slice(index + 1).trim()]] : [];
    }),
  );
}
