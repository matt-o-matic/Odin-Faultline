import type { PortalPermission } from "@faultline/contracts";

export const MCP_READ_SCOPE = "faultline.read";
export const MCP_WRITE_SCOPE = "faultline.write";
export const MCP_SCOPES = [MCP_READ_SCOPE, MCP_WRITE_SCOPE] as const;
export type McpScope = typeof MCP_SCOPES[number];

export const MCP_SCOPE_DESCRIPTIONS: Readonly<Record<McpScope, string>> = {
  "faultline.read":
    "Read incidents, runs, transcripts, approvals, devices, and evidence you can already see, including attachment downloads.",
  "faultline.write":
    "Act in Faultline as you: start and steer runs, change incidents, decide approvals, and update intake filters your role allows.",
};

/**
 * The read ceiling is every view permission plus attachment download and
 * operational observation. A scope is only a ceiling: the member's current
 * role still decides what is actually allowed.
 */
const readCeiling: readonly PortalPermission[] = [
  "incidents:view",
  "investigations:view",
  "approvals:view",
  "agents:view",
  "devices:view",
  "configuration:view",
  "commands:view",
  "audit:view",
  "artifacts:view",
  "artifacts:download",
  "releases:view",
  "operations:observe",
];

/**
 * Write adds what the allowlisted MCP routes need. Membership, device,
 * release, queue-cleanup, and generic command permissions stay console-only.
 */
const writeCeiling: readonly PortalPermission[] = [
  ...readCeiling,
  "incidents:acknowledge",
  "incidents:suppress",
  "investigations:manage",
  "approvals:issue-publication",
  "approvals:change-request-publication",
  "email-intake:manage",
  "monitor-configuration:manage",
];

export function permissionCeiling(
  scopes: readonly McpScope[],
): PortalPermission[] {
  return [...new Set(scopes.includes(MCP_WRITE_SCOPE) ? writeCeiling : readCeiling)];
}

/** Write implies read so one consent can cover a whole conversation. */
export function scopeSatisfies(
  granted: readonly McpScope[],
  required: McpScope,
): boolean {
  return granted.includes(required)
    || (required === MCP_READ_SCOPE && granted.includes(MCP_WRITE_SCOPE));
}

/**
 * Parses an OAuth `scope` parameter. Unknown scopes are rejected rather than
 * dropped so a client never believes it holds a permission it does not.
 */
export function parseScopes(value: string | undefined): McpScope[] | undefined {
  if (value === undefined || !value.trim()) return [MCP_READ_SCOPE];
  const requested = [...new Set(value.trim().split(/\s+/))];
  if (requested.length > MCP_SCOPES.length) return undefined;
  if (!requested.every((scope): scope is McpScope =>
    (MCP_SCOPES as readonly string[]).includes(scope))) {
    return undefined;
  }
  return MCP_SCOPES.filter((scope) => requested.includes(scope));
}
