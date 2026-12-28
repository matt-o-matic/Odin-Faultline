import { randomBytes, timingSafeEqual } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { FastifyReply, FastifyRequest } from "fastify";

export interface InternalCapabilityClaims {
  actor: string;
  organizationIds: string[];
  scopes: string[];
  issuedAt: string;
  expiresAt: string;
}

const requestCapabilityClaims = new WeakMap<object, InternalCapabilityClaims>();

export class InternalAuth {
  private constructor(
    readonly token: string,
    private readonly capabilityClaims?: InternalCapabilityClaims,
  ) {}

  static async create(filePath: string): Promise<InternalAuth> {
    let token: string;
    try {
      token = (await readFile(filePath, "utf8")).trim();
    } catch {
      token = randomBytes(32).toString("base64url");
      await mkdir(dirname(filePath), { recursive: true });
      await writeFile(filePath, `${token}\n`, { encoding: "utf8", mode: 0o600 });
    }
    return new InternalAuth(token);
  }

  static async createCapability(filePath: string): Promise<InternalAuth> {
    try {
      const parsed = JSON.parse(await readFile(filePath, "utf8")) as Record<string, unknown>;
      const token = typeof parsed.token === "string" ? parsed.token.trim() : "";
      const claims = parseCapabilityClaims(parsed.claims);
      if (token && claims) return new InternalAuth(token, claims);
    } catch {
      // A missing or malformed capability file is replaced with a deny-by-
      // default record. The operator must explicitly configure the claims.
    }
    const token = randomBytes(32).toString("base64url");
    const claims: InternalCapabilityClaims = {
      actor: "unconfigured",
      organizationIds: [],
      scopes: [],
      issuedAt: new Date().toISOString(),
      expiresAt: new Date(0).toISOString(),
    };
    await mkdir(dirname(filePath), { recursive: true });
    await writeFile(filePath, JSON.stringify({ token, claims }, null, 2) + "\n", {
      encoding: "utf8",
      mode: 0o600,
    });
    return new InternalAuth(token, claims);
  }

  requireInternal = async (request: FastifyRequest, reply: FastifyReply) => {
    if (!this.matches(request)) {
      return reply.code(401).send({ error: "Internal service authentication required" });
    }
  };

  requireCapability = async (request: FastifyRequest, reply: FastifyReply) => {
    if (!this.capabilityClaims || !this.matches(request)) {
      return reply.code(401).send({ error: "Internal capability authentication required" });
    }
    if (Date.parse(this.capabilityClaims.expiresAt) <= Date.now()) {
      return reply.code(403).send({ error: "Internal capability has expired" });
    }
    requestCapabilityClaims.set(request, this.capabilityClaims);
  };

  private matches(request: FastifyRequest): boolean {
    const supplied = request.headers.authorization?.replace(/^Bearer\s+/i, "") ?? "";
    const expectedBuffer = Buffer.from(this.token);
    const suppliedBuffer = Buffer.from(supplied);
    return expectedBuffer.length === suppliedBuffer.length
      && timingSafeEqual(expectedBuffer, suppliedBuffer);
  }
}

export function capabilityClaimsForRequest(
  request: FastifyRequest,
): InternalCapabilityClaims | undefined {
  return requestCapabilityClaims.get(request);
}

export function attachCapabilityClaimsForTest(
  request: FastifyRequest,
  claims: InternalCapabilityClaims,
): void {
  requestCapabilityClaims.set(request, claims);
}

function parseCapabilityClaims(value: unknown): InternalCapabilityClaims | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const input = value as Record<string, unknown>;
  const actor = typeof input.actor === "string" ? input.actor.trim() : "";
  const organizationIds = Array.isArray(input.organizationIds)
    ? input.organizationIds.filter((item): item is string => typeof item === "string" && item.trim().length > 0).map((item) => item.trim())
    : [];
  const scopes = Array.isArray(input.scopes)
    ? input.scopes.filter((item): item is string => typeof item === "string" && item.trim().length > 0).map((item) => item.trim())
    : [];
  const issuedAt = typeof input.issuedAt === "string" ? input.issuedAt : "";
  const expiresAt = typeof input.expiresAt === "string" ? input.expiresAt : "";
  if (!actor || actor.length > 240 || organizationIds.length > 100
    || scopes.length > 50 || !Number.isFinite(Date.parse(issuedAt))
    || !Number.isFinite(Date.parse(expiresAt))) return undefined;
  return { actor, organizationIds, scopes, issuedAt, expiresAt };
}
