import { randomBytes } from "node:crypto";
import { Socket } from "node:net";
import {
  portalRolesAllow,
  type PortalPermission,
} from "@faultline/contracts";
import type { FastifyReply, FastifyRequest } from "fastify";
import type { PortalAuthenticator, PortalSession } from "../auth.js";
import type { McpScope } from "../oauth/scopes.js";

/**
 * Carries a single-use principal handle from the MCP route bridge into an
 * injected `/api` request. Apache strips it at the edge, and the broker only
 * honors it on in-process `app.inject()` requests, so an external caller can
 * neither supply nor replay one.
 */
export const MCP_PRINCIPAL_HEADER = "x-faultline-mcp-principal";

const handleLifetimeMilliseconds = 30_000;
const maximumOutstandingHandles = 10_000;

export interface McpPrincipal {
  grantId: string;
  clientId: string;
  scopes: McpScope[];
  /** The member's current portal identity with the scope's permission ceiling. */
  session: PortalSession;
}

export class McpPrincipalHandles {
  private readonly handles = new Map<
    string,
    { principal: McpPrincipal; expiresAt: number }
  >();

  issue(principal: McpPrincipal): string {
    this.prune();
    if (this.handles.size >= maximumOutstandingHandles) {
      throw new Error("Too many MCP requests are in flight.");
    }
    const handle = randomBytes(32).toString("base64url");
    this.handles.set(handle, {
      principal,
      expiresAt: Date.now() + handleLifetimeMilliseconds,
    });
    return handle;
  }

  consume(handle: string): McpPrincipal | undefined {
    const entry = this.handles.get(handle);
    this.handles.delete(handle);
    return entry && entry.expiresAt > Date.now() ? entry.principal : undefined;
  }

  discard(handle: string): void {
    this.handles.delete(handle);
  }

  private prune(): void {
    const now = Date.now();
    for (const [handle, entry] of this.handles) {
      if (entry.expiresAt <= now) this.handles.delete(handle);
    }
  }
}

/** Effective permissions are role permissions intersected with any ceiling. */
export function portalSessionAllows(
  session: Pick<PortalSession, "roles" | "permissionCeiling">,
  permissions: readonly PortalPermission[],
): boolean {
  const ceiling = session.permissionCeiling;
  const bounded = ceiling
    ? permissions.filter((permission) => ceiling.includes(permission))
    : permissions;
  return portalRolesAllow(session.roles, bounded);
}

/**
 * Light-my-request gives injected requests a mock socket; every request that
 * arrived over the network has a real `net.Socket` (TLS sockets extend it).
 */
export function injectedRequest(request: FastifyRequest): boolean {
  return !(request.raw.socket instanceof Socket);
}

/**
 * Decorates portal authentication in place so `instanceof` checks and every
 * existing caller keep working. An injected request carrying a live handle
 * authenticates as the MCP principal; everything else falls through to the
 * original browser and bearer authentication unchanged.
 */
export function decoratePortalAuthWithMcpPrincipals(
  portalAuth: PortalAuthenticator,
  handles: McpPrincipalHandles,
): PortalAuthenticator {
  const bound = new WeakMap<FastifyRequest, PortalSession>();
  const original = {
    requirePortal: portalAuth.requirePortal.bind(portalAuth),
    session: portalAuth.session.bind(portalAuth),
    authenticate: portalAuth.authenticate.bind(portalAuth),
    revalidate: portalAuth.revalidate.bind(portalAuth),
  };
  // `undefined`: no MCP principal applies. `null`: an injected request
  // presented a handle that is unknown, expired, or already used.
  const resolve = (request: FastifyRequest): PortalSession | null | undefined => {
    const existing = bound.get(request);
    if (existing) return existing;
    const raw = request.headers[MCP_PRINCIPAL_HEADER];
    if (raw === undefined || !injectedRequest(request)) return undefined;
    const principal = typeof raw === "string" ? handles.consume(raw) : undefined;
    if (!principal) return null;
    bound.set(request, principal.session);
    return principal.session;
  };
  portalAuth.requirePortal = async (request: FastifyRequest, reply: FastifyReply) => {
    const principal = resolve(request);
    if (principal) return;
    if (principal === null) {
      return reply.code(401).send({ error: "Authentication required" });
    }
    return original.requirePortal(request, reply);
  };
  portalAuth.session = (request: FastifyRequest) =>
    bound.get(request) ?? original.session(request);
  portalAuth.authenticate = async (request: FastifyRequest) => {
    const principal = resolve(request);
    if (principal !== undefined) return principal ?? undefined;
    return original.authenticate(request);
  };
  portalAuth.revalidate = async (request: FastifyRequest) =>
    bound.get(request) ?? original.revalidate(request);
  return portalAuth;
}
