import type { PortalRole } from "@faultline/contracts";
import type { McpScope } from "./scopes.js";

/**
 * MCP OAuth persistence. Every secret (request, code, access token, refresh
 * token) is opaque and stored only as its SHA-256 hash in `lookupHash`.
 * Records change through optimistic compare-and-set on `version`, so the
 * single-use and rotation rules hold across broker processes.
 */
export type McpOAuthRecordKind = "client" | "request" | "code" | "grant" | "token";

export interface McpClientDocument {
  clientId: string;
  clientName?: string;
  clientUri?: string;
  redirectUris: string[];
  fetchedAt: string;
}

export interface McpApprovedMember {
  userId: string;
  membershipId?: string;
  organizationId: string;
  displayName: string;
  roles: PortalRole[];
}

export interface McpRequestDocument {
  clientId: string;
  clientName?: string;
  redirectUri: string;
  state?: string;
  codeChallenge: string;
  scopes: McpScope[];
  resource: string;
  status: "pending" | "approved" | "completed" | "denied";
  createdAt: string;
  approvedBy?: McpApprovedMember;
}

export interface McpCodeDocument {
  grantId: string;
  clientId: string;
  redirectUri: string;
  codeChallenge: string;
  resource: string;
  scopes: McpScope[];
  consumedAt?: string;
}

export type McpGrantRevocationReason =
  | "user"
  | "administrator"
  | "code-replayed"
  | "refresh-replayed"
  | "membership-disabled"
  | "membership-changed"
  | "upstream-revoked";

export interface McpGrantDocument {
  grantId: string;
  organizationId: string;
  userId: string;
  membershipId?: string;
  displayName: string;
  clientId: string;
  clientName?: string;
  redirectUri: string;
  resource: string;
  scopes: McpScope[];
  /** Sorted roles at approval; any later role change revokes the grant. */
  rolesAtGrant: PortalRole[];
  createdAt: string;
  /** Fixed at approval; refreshing never extends it. */
  expiresAt: string;
  lastUsedAt?: string;
  lastRefreshedAt?: string;
  /** Sealed upstream (Keycloak) refresh token owned by this grant alone. */
  protectedUpstreamToken?: string;
  revokedAt?: string;
  revokedBy?: string;
  revocationReason?: McpGrantRevocationReason;
}

export interface McpTokenDocument {
  tokenKind: "access" | "refresh";
  grantId: string;
  clientId: string;
  scopes: McpScope[];
  issuedAt: string;
  /** Refresh: rotated. Access: revoked by the client. */
  consumedAt?: string;
}

export interface McpOAuthDocuments {
  client: McpClientDocument;
  request: McpRequestDocument;
  code: McpCodeDocument;
  grant: McpGrantDocument;
  token: McpTokenDocument;
}

export interface McpOAuthRecord<K extends McpOAuthRecordKind = McpOAuthRecordKind> {
  kind: K;
  id: string;
  organizationId: string;
  lookupHash?: string;
  version: number;
  expiresAt: string;
  document: McpOAuthDocuments[K];
}

export interface McpOAuthStore {
  initialize(): Promise<void>;
  /** Inserts a new record; rejects a duplicate id or lookup hash. */
  insert<K extends McpOAuthRecordKind>(record: McpOAuthRecord<K>): Promise<void>;
  /** Upserts by id regardless of version (client metadata snapshots only). */
  put<K extends McpOAuthRecordKind>(record: McpOAuthRecord<K>): Promise<void>;
  get<K extends McpOAuthRecordKind>(kind: K, id: string): Promise<McpOAuthRecord<K> | undefined>;
  findByHash<K extends McpOAuthRecordKind>(kind: K, lookupHash: string): Promise<McpOAuthRecord<K> | undefined>;
  /** Replaces a record only if its stored version still equals `record.version - 1`. */
  replace<K extends McpOAuthRecordKind>(record: McpOAuthRecord<K>): Promise<boolean>;
  list<K extends McpOAuthRecordKind>(kind: K, organizationId: string): Promise<Array<McpOAuthRecord<K>>>;
  /** Deletes records whose expiry passed before `cutoff`. */
  prune(cutoff: Date): Promise<number>;
  close(): Promise<void>;
}

/** In-memory store for local compatibility mode and tests. */
export class MemoryMcpOAuthStore implements McpOAuthStore {
  private readonly records = new Map<string, McpOAuthRecord>();
  private readonly hashes = new Map<string, string>();

  async initialize(): Promise<void> {}

  async insert<K extends McpOAuthRecordKind>(record: McpOAuthRecord<K>): Promise<void> {
    const key = recordKey(record.kind, record.id);
    if (this.records.has(key)
      || (record.lookupHash && this.hashes.has(recordKey(record.kind, record.lookupHash)))) {
      throw new Error("MCP OAuth record identity collision.");
    }
    this.store(record);
  }

  async put<K extends McpOAuthRecordKind>(record: McpOAuthRecord<K>): Promise<void> {
    this.store(record);
  }

  async get<K extends McpOAuthRecordKind>(kind: K, id: string): Promise<McpOAuthRecord<K> | undefined> {
    return copy(this.records.get(recordKey(kind, id)) as McpOAuthRecord<K> | undefined);
  }

  async findByHash<K extends McpOAuthRecordKind>(kind: K, lookupHash: string): Promise<McpOAuthRecord<K> | undefined> {
    const id = this.hashes.get(recordKey(kind, lookupHash));
    return id ? this.get(kind, id) : undefined;
  }

  async replace<K extends McpOAuthRecordKind>(record: McpOAuthRecord<K>): Promise<boolean> {
    const current = this.records.get(recordKey(record.kind, record.id));
    if (!current || current.version !== record.version - 1) return false;
    this.store(record);
    return true;
  }

  async list<K extends McpOAuthRecordKind>(kind: K, organizationId: string): Promise<Array<McpOAuthRecord<K>>> {
    return [...this.records.values()]
      .filter((record) => record.kind === kind && record.organizationId === organizationId)
      .map((record) => copy(record) as McpOAuthRecord<K>);
  }

  async prune(cutoff: Date): Promise<number> {
    let removed = 0;
    for (const [key, record] of this.records) {
      if (Date.parse(record.expiresAt) >= cutoff.getTime()) continue;
      this.records.delete(key);
      if (record.lookupHash) this.hashes.delete(recordKey(record.kind, record.lookupHash));
      removed += 1;
    }
    return removed;
  }

  async close(): Promise<void> {}

  private store(record: McpOAuthRecord): void {
    this.records.set(recordKey(record.kind, record.id), copy(record)!);
    if (record.lookupHash) {
      this.hashes.set(recordKey(record.kind, record.lookupHash), record.id);
    }
  }
}

function recordKey(kind: string, value: string): string {
  return `${kind}\u0000${value}`;
}

function copy<T>(value: T): T {
  return value === undefined ? value : structuredClone(value);
}
