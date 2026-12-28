import {
  EmailAdapterIdSchema,
  type EmailAccountConfig,
  type EmailCursor,
} from "@faultline/contracts";
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { connect, type TLSSocket } from "node:tls";
import { imapSearchDate, newestMessagesInRange } from "./email-lookback.js";

export const GMAIL_READONLY_SCOPE = "https://www.googleapis.com/auth/gmail.readonly" as const;
export const MICROSOFT_MAIL_READ_SCOPES = ["offline_access", "Mail.Read"] as const;

export interface AdapterMessage {
  providerMessageId?: string;
  messageId?: string;
  threadId?: string;
  inReplyTo?: string;
  references?: string[];
  sender: string;
  recipients: string[];
  recipientRole?: "to" | "cc" | "bcc" | "delivery-metadata" | "unknown";
  monitoredMailbox?: string;
  subject: string;
  raw?: Uint8Array;
  body?: string;
  receivedAt?: string;
  attachments?: Array<{
    filename: string;
    mimeType?: string;
    bytes: Uint8Array;
  }>;
  labelIds?: string[];
}

export interface AdapterPage {
  messages: AdapterMessage[];
  cursor?: EmailCursor;
  hasMore: boolean;
}

export interface EmailAdapterCredential {
  accessToken?: string;
  refreshToken?: string;
  expiresAt?: number;
  username?: string;
  password?: string;
}

export interface EmailAdapter {
  readonly adapterId: EmailAccountConfig["adapterId"];
  poll(account: EmailAccountConfig, cursor: EmailCursor | undefined, credential: EmailAdapterCredential): Promise<AdapterPage>;
  lookback?(account: EmailAccountConfig, startAt: string, endAt: string, limit: number, credential: EmailAdapterCredential): Promise<AdapterMessage[]>;
  probe?(account: EmailAccountConfig, credential: EmailAdapterCredential): Promise<void>;
}

export interface ImapReadOnlyTransport {
  examine(folder: string): Promise<{ uidValidity: string; highestUid: number }>;
  searchSinceUid(folder: string, uid: number): Promise<number[]>;
  fetchPeek(folder: string, uids: readonly number[]): Promise<AdapterMessage[]>;
  fetchRecent(folder: string, limit: number): Promise<AdapterMessage[]>;
  fetchRange?(folder: string, startAt: string, endAt: string, limit: number): Promise<AdapterMessage[]>;
  close?(): Promise<void> | void;
}

/**
 * The adapter takes a deliberately narrow transport. There is no `store`,
 * `copy`, `move`, `expunge`, or writable-select method in this interface, so a
 * provider implementation cannot accidentally mutate a mailbox through the
 * intake path.
 */
export class ImapReadOnlyAdapter implements EmailAdapter {
  readonly adapterId = "imap" as const;

  constructor(private readonly transport: ImapReadOnlyTransport, private readonly resyncLimit = 500, private readonly maxPollBytes = 100 * 1024 * 1024) {}

  async probe(account: Extract<EmailAccountConfig, { adapterId: "imap" }>, _credential: EmailAdapterCredential): Promise<void> {
    if (account.tls !== true) throw new Error("IMAP intake requires TLS certificate validation.");
    try {
      await this.transport.examine(account.folder);
    } finally {
      await this.transport.close?.();
    }
  }

  async poll(
    account: Extract<EmailAccountConfig, { adapterId: "imap" }>,
    cursor: EmailCursor | undefined,
    credential: EmailAdapterCredential,
  ): Promise<AdapterPage> {
    try {
      if (account.tls !== true) throw new Error("IMAP intake requires TLS certificate validation.");
      const examined = await this.transport.examine(account.folder);
      const previous = cursor?.adapterId === "imap" ? cursor : undefined;
      if (previous && previous.uidValidity !== examined.uidValidity) {
        const messages = await this.transport.fetchRecent(account.folder, this.resyncLimit);
        const boundedMessages = messages.map((message) => ({ ...message, monitoredMailbox: credential.username }));
        if (totalMessageBytes(boundedMessages) > this.maxPollBytes) throw new Error("IMAP poll exceeds the aggregate byte bound.");
        const fetchedHighestUid = boundedMessages.reduce((highest, message) => {
          const uid = /^imap_uid_(\d+)$/u.exec(message.providerMessageId ?? "")?.[1];
          return uid ? Math.max(highest, Number(uid)) : highest;
        }, 0);
        return {
          messages: boundedMessages,
          hasMore: boundedMessages.length >= this.resyncLimit,
          // A UIDVALIDITY rollover starts a bounded resync from the oldest
          // returned page. Do not jump straight to UIDNEXT and skip the
          // remaining mailbox when the provider page is full.
          cursor: { adapterId: "imap", uidValidity: examined.uidValidity, highestUid: fetchedHighestUid ? Math.min(fetchedHighestUid, examined.highestUid) : examined.highestUid },
        };
      }
      const uids = await this.transport.searchSinceUid(account.folder, previous?.highestUid ?? 0);
      const boundedUids = uids.slice(0, this.resyncLimit);
      const messages = boundedUids.length
        ? await this.transport.fetchPeek(account.folder, boundedUids)
        : [];
      const boundedMessages = messages.map((message) => ({ ...message, monitoredMailbox: credential.username }));
      if (totalMessageBytes(boundedMessages) > this.maxPollBytes) throw new Error("IMAP poll exceeds the aggregate byte bound.");
      const highestProcessedUid = boundedUids.length
        ? Math.max(previous?.highestUid ?? 0, ...boundedUids)
        : previous?.highestUid ?? examined.highestUid;
      return {
        messages: boundedMessages,
        hasMore: uids.length > boundedUids.length,
        cursor: { adapterId: "imap", uidValidity: examined.uidValidity, highestUid: highestProcessedUid },
      };
    } finally {
      await this.transport.close?.();
    }
  }

  async lookback(
    account: Extract<EmailAccountConfig, { adapterId: "imap" }>,
    startAt: string,
    endAt: string,
    limit: number,
    credential: EmailAdapterCredential,
  ): Promise<AdapterMessage[]> {
    try {
      const messages = (await (this.transport.fetchRange?.(account.folder, startAt, endAt, limit)
        ?? this.transport.fetchRecent(account.folder, limit)))
        .map((message) => ({ ...message, monitoredMailbox: credential.username }));
      return newestMessagesInRange(messages, startAt, endAt, limit);
    } finally {
      await this.transport.close?.();
    }
  }
}

export interface TlsImapReadOnlyTransportOptions {
  host: string;
  port?: number;
  username: string;
  password?: string;
  accessToken?: string;
  /** Deployment-owned exceptions for private mail hosts; never tenant input. */
  allowedHosts?: readonly string[];
  timeoutMs?: number;
}

/**
 * Small native TLS transport for the intentionally narrow IMAP surface. It
 * only emits EXAMINE, UID SEARCH, UID FETCH BODY.PEEK, and authentication
 * commands; mutation verbs are rejected before anything reaches the socket.
 * The parser preserves bounded MIME literals as raw bytes for the existing
 * normalizer and never interprets mailbox content as a command.
 */
export class TlsImapReadOnlyTransport implements ImapReadOnlyTransport {
  private socket?: TLSSocket;
  private tag = 0;
  private readonly timeoutMs: number | undefined;
  private readonly allowedHosts: ReadonlySet<string>;

  constructor(private readonly options: TlsImapReadOnlyTransportOptions) {
    this.allowedHosts = new Set((options.allowedHosts ?? []).map(normalizeImapHost));
    assertImapHostAllowed(options.host, this.allowedHosts);
    if (!options.username.trim()) throw new Error("IMAP username is required.");
    this.timeoutMs = options.timeoutMs === undefined
      ? undefined : Math.max(1_000, Math.min(120_000, options.timeoutMs));
  }

  async examine(folder: string): Promise<{ uidValidity: string; highestUid: number }> {
    await this.examineIfNeeded(folder);
    const response = await this.command(`EXAMINE ${imapQuoted(folder)}`);
    const uidValidity = /\[UIDVALIDITY\s+(\S+)\]/iu.exec(response.toString("latin1"))?.[1];
    const uidNext = Number(/\[UIDNEXT\s+(\d+)\]/iu.exec(response.toString("latin1"))?.[1] ?? "1");
    if (!uidValidity) throw new Error("IMAP EXAMINE did not return UIDVALIDITY.");
    return { uidValidity, highestUid: Math.max(0, uidNext - 1) };
  }

  async searchSinceUid(folder: string, uid: number): Promise<number[]> {
    await this.examineIfNeeded(folder);
    const response = await this.command(`UID SEARCH UID ${Math.max(1, uid + 1)}:*`);
    return parseImapSearch(response);
  }

  async fetchPeek(folder: string, uids: readonly number[]): Promise<AdapterMessage[]> {
    await this.examineIfNeeded(folder);
    if (!uids.length) return [];
    return parseImapFetch(await this.command(`UID FETCH ${uids.join(",")} (UID BODY.PEEK[])`), uids);
  }

  async fetchRecent(folder: string, limit: number): Promise<AdapterMessage[]> {
    await this.examineIfNeeded(folder);
    const searched = parseImapSearch(await this.command("UID SEARCH ALL"));
    return this.fetchPeek(folder, searched.slice(0, Math.max(1, Math.min(500, limit))));
  }

  async fetchRange(folder: string, startAt: string, endAt: string, limit: number): Promise<AdapterMessage[]> {
    await this.examineIfNeeded(folder);
    const start = imapSearchDate(startAt);
    const end = imapSearchDate(new Date(Date.parse(endAt) + 24 * 60 * 60 * 1_000).toISOString());
    const searched = parseImapSearch(await this.command(`UID SEARCH SINCE ${start} BEFORE ${end}`));
    const messages: AdapterMessage[] = [];
    for (let endIndex = searched.length; endIndex > 0; ) {
      const startIndex = Math.max(0, endIndex - 100);
      messages.push(...await this.fetchPeek(folder, searched.slice(startIndex, endIndex)));
      if (newestMessagesInRange(messages, startAt, endAt, limit).length >= limit) break;
      endIndex = startIndex;
    }
    return messages;
  }

  private async examineIfNeeded(folder: string): Promise<void> {
    if (!this.socket) await this.connect(folder);
  }

  private async connect(folder: string): Promise<void> {
    const resolvedHost = await resolveImapHost(this.options.host, this.allowedHosts);
    const socket = connect({
      host: resolvedHost,
      port: this.options.port ?? 993,
      rejectUnauthorized: true,
      servername: this.options.host,
    });
    this.socket = socket;
    await new Promise<void>((resolve, reject) => {
      const timer = this.timeoutMs === undefined ? undefined
        : setTimeout(() => reject(new Error("IMAP TLS connection timed out.")), this.timeoutMs);
      socket.once("secureConnect", () => { clearTimeout(timer); resolve(); });
      socket.once("error", (error) => { clearTimeout(timer); reject(safeImapError(error)); });
    });
    await this.readGreeting();
    const auth = this.options.accessToken
      ? `AUTHENTICATE XOAUTH2 ${Buffer.from(`${this.options.username}\0auth=Bearer ${this.options.accessToken}\0\0`, "utf8").toString("base64")}`
      : `LOGIN ${imapQuoted(this.options.username)} ${imapQuoted(this.options.password ?? "")}`;
    await this.command(auth);
    await this.command(`EXAMINE ${imapQuoted(folder)}`);
  }

  close(): void {
    const socket = this.socket;
    this.socket = undefined;
    socket?.destroy();
  }

  private async readGreeting(): Promise<void> {
    const socket = this.socket;
    if (!socket) throw new Error("IMAP TLS socket is unavailable.");
    let buffer = Buffer.alloc(0);
    while (!buffer.includes(Buffer.from("\r\n"))) {
      buffer = Buffer.concat([buffer, await readSocketChunk(socket, this.timeoutMs)]);
      if (buffer.byteLength > 64 * 1024) throw new Error("IMAP greeting exceeds the configured bound.");
    }
    if (!/^\*\s+(?:OK|PREAUTH)\b/iu.test(buffer.toString("latin1"))) throw new Error("IMAP server greeting was not ready.");
  }

  private async command(command: string): Promise<Buffer> {
    assertImapReadOnlyCommand(command);
    const socket = this.socket;
    if (!socket) throw new Error("IMAP TLS socket is unavailable.");
    const tag = `F${++this.tag}`;
    socket.write(`${tag} ${command}\r\n`);
    let buffer = Buffer.alloc(0);
    while (true) {
      buffer = Buffer.concat([buffer, await readSocketChunk(socket, this.timeoutMs)]);
      // Keep the transport ceiling just above the contract's 50 MiB message
      // bound so valid multi-attachment messages are not truncated while a
      // peer can still force a bounded allocation.
      if (buffer.byteLength > 52 * 1024 * 1024) throw new Error("IMAP response exceeds the configured bound.");
      const completion = findImapTaggedCompletion(buffer, tag);
      if (completion) {
        if (completion !== "ok") throw new Error("IMAP read command failed.");
        return buffer;
      }
    }
  }
}

export function assertImapHostAllowed(host: string, allowedHosts: ReadonlySet<string> | readonly string[] = []): void {
  const normalized = normalizeImapHost(host);
  const allowlisted = allowedHostSet(allowedHosts).has(normalized);
  if (!normalized || normalized.length > 255 || /[\u0000-\u0020\[\]\\/\\?#]/u.test(normalized) || normalized === "metadata.google.internal" || (!allowlisted && (normalized === "localhost" || normalized === "ip6-localhost" || normalized.endsWith(".local")))) {
    throw new Error("IMAP host is not allowed by the endpoint policy.");
  }
  const ipVersion = isIP(normalized);
  if (ipVersion && isDisallowedImapAddress(normalized) && !allowlisted) throw new Error("IMAP host is not allowed by the endpoint policy.");
}

async function resolveImapHost(host: string, allowedHosts: ReadonlySet<string> | readonly string[] = []): Promise<string> {
  assertImapHostAllowed(host, allowedHosts);
  const allowlisted = allowedHostSet(allowedHosts).has(normalizeImapHost(host));
  if (isIP(host)) return host;
  let records: Array<{ address: string; family: number }>;
  try {
    records = await lookup(host, { all: true, verbatim: true });
  } catch {
    throw new Error("IMAP host could not be resolved by the endpoint policy.");
  }
  const publicAddress = records.find((record) => !isDisallowedImapAddress(record.address));
  if (!publicAddress && !allowlisted || !allowlisted && records.some((record) => isDisallowedImapAddress(record.address))) {
    throw new Error("IMAP host is not allowed by the endpoint policy.");
  }
  return (publicAddress ?? records[0]!).address;
}

function normalizeImapHost(value: string): string {
  return value.trim().toLowerCase().replace(/\.$/u, "");
}

function allowedHostSet(value: ReadonlySet<string> | readonly string[]): ReadonlySet<string> {
  if (Array.isArray(value)) return new Set((value as readonly string[]).map(normalizeImapHost));
  return value as ReadonlySet<string>;
}

function isDisallowedImapAddress(value: string): boolean {
  const normalized = value.trim().toLowerCase();
  if (isIP(normalized) === 4) {
    const octets = normalized.split(".").map(Number);
    return octets[0] === 0
      || octets[0] === 10
      || (octets[0] === 100 && octets[1]! >= 64 && octets[1]! <= 127)
      || octets[0] === 127
      || (octets[0] === 172 && octets[1]! >= 16 && octets[1]! <= 31)
      || (octets[0] === 192 && octets[1] === 168)
      || (octets[0] === 169 && octets[1] === 254)
      || (octets[0] === 192 && octets[1] === 0)
      || (octets[0] === 192 && octets[1] === 2)
      || (octets[0] === 192 && octets[1] === 88 && octets[2] === 99)
      || (octets[0] === 198 && octets[1] === 18)
      || (octets[0] === 198 && octets[1] === 19)
      || (octets[0] === 198 && octets[1] === 51)
      || (octets[0] === 203 && octets[1] === 0 && octets[2] === 113)
      || octets[0]! >= 224;
  }
  return isIP(normalized) === 6 && (normalized === "::1"
    || normalized.startsWith("fc")
    || normalized.startsWith("fd")
    || normalized.startsWith("fe80:")
    || normalized === "::"
    || normalized.startsWith("ff")
    || normalized.startsWith("2001:db8:")
    || normalized.startsWith("2001:2:")
    // IPv4-mapped IPv6 literals can otherwise bypass the IPv4 private-range
    // checks. Require an explicit deployment allowlist for all mapped forms.
    || normalized.startsWith("::ffff:"));
}

export function findImapTaggedCompletion(
  response: Uint8Array,
  tag: string,
): "ok" | "error" | undefined {
  const bytes = Buffer.from(response);
  let offset = 0;
  while (offset < bytes.length) {
    const lineEnd = bytes.indexOf(Buffer.from("\r\n"), offset);
    if (lineEnd < 0) return undefined;
    const line = bytes.subarray(offset, lineEnd).toString("latin1");
    const completion = new RegExp(`^${escapeRegExp(tag)}\\s+(OK|NO|BAD)(?:\\s|$)`, "iu").exec(line)?.[1]?.toLowerCase();
    if (completion) return completion === "ok" ? "ok" : "error";
    const literal = /\{(\d+)\+?\}$/u.exec(line);
    offset = lineEnd + 2;
    if (!literal) continue;
    const literalLength = Number(literal[1]);
    if (!Number.isSafeInteger(literalLength) || literalLength > 52 * 1024 * 1024) return undefined;
    if (offset + literalLength > bytes.length) return undefined;
    offset += literalLength;
  }
  return undefined;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

function imapQuoted(value: string): string {
  if (/[^\x20-\x7e]/u.test(value) || value.includes("\r") || value.includes("\n")) throw new Error("IMAP value contains invalid characters.");
  return `"${value.replace(/[\\"]/gu, "\\$&")}"`;
}

function readSocketChunk(socket: TLSSocket, timeoutMs: number | undefined): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const timer = timeoutMs === undefined ? undefined
      : setTimeout(() => { cleanup(); reject(new Error("IMAP read timed out.")); }, timeoutMs);
    const cleanup = () => { clearTimeout(timer); socket.off("data", onData); socket.off("error", onError); socket.off("end", onEnd); };
    const onData = (chunk: Buffer) => { cleanup(); resolve(Buffer.from(chunk)); };
    const onError = (error: Error) => { cleanup(); reject(safeImapError(error)); };
    const onEnd = () => { cleanup(); reject(new Error("IMAP server closed the TLS connection.")); };
    socket.once("data", onData);
    socket.once("error", onError);
    socket.once("end", onEnd);
  });
}

function parseImapSearch(response: Buffer): number[] {
  const line = /\*\s+SEARCH([^\r\n]*)/iu.exec(response.toString("latin1"))?.[1] ?? "";
  return line.split(/\s+/u).map(Number).filter((value) => Number.isSafeInteger(value) && value > 0);
}

function parseImapFetch(response: Buffer, uids: readonly number[]): AdapterMessage[] {
  const messages: AdapterMessage[] = [];
  const latin = response.toString("latin1");
  const literal = /\{(\d+)\}\r\n/g;
  let match: RegExpExecArray | null;
  let index = 0;
  while ((match = literal.exec(latin))) {
    const length = Number(match[1]);
    // BODY.PEEK[] is the complete RFC message, not an individual
    // attachment. Keep it aligned with the normalizer's 50 MiB message
    // ceiling; attachment-specific limits are enforced after MIME parsing.
    if (!Number.isSafeInteger(length) || length < 0 || length > 50 * 1024 * 1024) throw new Error("IMAP MIME literal exceeds the configured bound.");
    const start = Buffer.byteLength(latin.slice(0, match.index + match[0].length), "latin1");
    const bytes = response.subarray(start, start + length);
    if (bytes.byteLength !== length) throw new Error("IMAP MIME literal was truncated.");
    const uid = Number(/UID\s+(\d+)/iu.exec(latin.slice(Math.max(0, match.index - 256), match.index))?.[1] ?? uids[index] ?? 0);
    messages.push({ providerMessageId: uid ? `imap_uid_${uid}` : undefined, sender: "", recipients: [], subject: "", raw: Uint8Array.from(bytes) });
    index += 1;
    literal.lastIndex = match.index + match[0].length + length;
  }
  return messages;
}

function safeImapError(_error: unknown): Error {
  return new Error("IMAP TLS transport failed.");
}

export interface FetchLike {
  (input: string | URL, init?: RequestInit): Promise<Response>;
}

// A 20 MiB provider attachment is base64-expanded before it reaches the
// bounded MIME/ClamAV path. Keep enough headroom for that encoding and JSON
// envelope while retaining a hard response ceiling.
const PROVIDER_RESPONSE_MAX_BYTES = 40 * 1024 * 1024;

class ProviderHttpError extends Error {
  constructor(readonly status: number, message: string, readonly providerReason?: string) {
    super(message);
    this.name = "ProviderHttpError";
  }
}

async function requestProvider(
  fetchImpl: FetchLike,
  input: string | URL,
  init: RequestInit,
): Promise<Response> {
  try {
    return await fetchImpl(input, {
      ...init,
      redirect: "error",
    });
  } catch {
    throw new Error("Email provider request failed.");
  }
}

function bearer(token: string): Headers {
  if (!token.trim()) throw new Error("Mailbox access token is unavailable.");
  return new Headers({ authorization: `Bearer ${token}` });
}

async function readJson(response: Response, fallback: string): Promise<Record<string, any>> {
  const raw = await boundedResponseText(response, PROVIDER_RESPONSE_MAX_BYTES).catch(() => "");
  let value: unknown;
  try {
    value = JSON.parse(raw) as unknown;
  } catch {
    value = undefined;
  }
  if (!response.ok || typeof value !== "object" || value === null) {
    const error = value && typeof value === "object" ? (value as { error?: { errors?: Array<{ reason?: unknown }>; message?: unknown } }).error : undefined;
    const providerReason = Array.isArray(error?.errors) ? error.errors.find((entry) => typeof entry?.reason === "string")?.reason : undefined;
    const reason = typeof providerReason === "string" ? providerReason : typeof error?.message === "string" ? error.message : undefined;
    const safeReason = reason?.replace(/\s+/gu, " ").trim().slice(0, 240);
    throw new ProviderHttpError(
      response.status,
      `${fallback} (HTTP ${response.status}${safeReason ? `: ${safeReason}` : ""})`,
      safeReason,
    );
  }
  return value as Record<string, any>;
}

async function boundedResponseText(response: Response, maxBytes: number): Promise<string> {
  if (!response.body) {
    const text = await response.text();
    if (Buffer.byteLength(text, "utf8") > maxBytes) throw new Error("Email provider response exceeds the configured bound.");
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
        throw new Error("Email provider response exceeds the configured bound.");
      }
      chunks.push(next.value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks.map((chunk) => Buffer.from(chunk))).toString("utf8");
}

export class GmailReadonlyAdapter implements EmailAdapter {
  readonly adapterId = "gmail" as const;
  readonly scope = GMAIL_READONLY_SCOPE;

  constructor(private readonly fetchImpl: FetchLike = fetch, private readonly maxMessages = 500, private readonly maxPollBytes = 100 * 1024 * 1024) {}

  async probe(account: Extract<EmailAccountConfig, { adapterId: "gmail" }>, credential: EmailAdapterCredential): Promise<void> {
    const token = credential.accessToken;
    if (!token) throw new Error("Gmail OAuth credential is unavailable.");
    const base = "https://gmail.googleapis.com/gmail/v1/users/me";
    const profile = await readJson(await requestProvider(this.fetchImpl, new URL(`${base}/profile`), { headers: bearer(token) }), "Gmail profile read failed.");
    assertGmailMailbox(profile, account.mailbox);
  }

  async poll(
    account: Extract<EmailAccountConfig, { adapterId: "gmail" }>,
    cursor: EmailCursor | undefined,
    credential: EmailAdapterCredential,
  ): Promise<AdapterPage> {
    const token = credential.accessToken;
    if (!token) throw new Error("Gmail OAuth credential is unavailable.");
    const headers = bearer(token);
    const base = "https://gmail.googleapis.com/gmail/v1/users/me";
    const messages: AdapterMessage[] = [];
    let totalBytes = 0;
    let historyId = cursor?.adapterId === "gmail" ? cursor.historyId : undefined;
    let pendingHistoryId = cursor?.adapterId === "gmail" ? cursor.pendingHistoryId : undefined;
    // Older releases used "initial" to page through the entire mailbox. A
    // mailbox connection is a new-message subscription, not an implicit
    // lookback. Preserve its original history baseline, but discard the
    // obsolete messages-list paging state.
    const legacyInitial = cursor?.adapterId === "gmail" && cursor.mode === "initial";
    const pageToken = cursor?.adapterId === "gmail" && !legacyInitial ? cursor.pageToken : undefined;
    const pageOffset = cursor?.adapterId === "gmail" && !legacyInitial ? cursor.pageOffset ?? 0 : 0;
    if (!historyId) {
      const profileUrl = new URL(`${base}/profile`);
      const profile = await readJson(await requestProvider(this.fetchImpl, profileUrl, { headers }), "Gmail profile read failed.");
      assertGmailMailbox(profile, account.mailbox);
      historyId = typeof profile.historyId === "string" ? profile.historyId : undefined;
      if (!historyId) throw new Error("Gmail profile did not return a history cursor.");
      return {
        messages: [],
        hasMore: false,
        cursor: { adapterId: "gmail", historyId, mode: "history", pageOffset: 0 },
      };
    }
    const url = new URL(`${base}/history`);
    url.searchParams.set("startHistoryId", historyId);
    url.searchParams.set("historyTypes", "messageAdded");
    url.searchParams.set("labelId", account.labelId);
    url.searchParams.set("maxResults", "100");
    if (pageToken) url.searchParams.set("pageToken", pageToken);
    let payload: Record<string, any>;
    try {
      payload = await readJson(await requestProvider(this.fetchImpl, url, { headers }), "Gmail read failed.");
    } catch (error) {
      if (error instanceof ProviderHttpError && error.status === 404 && /^historyidinvalid$/iu.test(error.providerReason ?? "")) {
        return this.poll(account, undefined, credential);
      }
      throw error;
    }
    const ids = [...new Set((Array.isArray(payload.history) ? payload.history : []).flatMap((history) =>
      (Array.isArray(history?.messagesAdded) ? history.messagesAdded : [])
        .map((added: any) => typeof added?.message?.id === "string" ? added.message.id : undefined)
        .filter((id: unknown): id is string => typeof id === "string")))];
    pendingHistoryId = (typeof payload.historyId === "string" ? payload.historyId : undefined) ?? pendingHistoryId;
    const start = Math.min(pageOffset, ids.length);
    for (let index = start; index < ids.length; index += 1) {
      if (messages.length >= this.maxMessages) {
        return { messages, hasMore: true, cursor: { adapterId: "gmail", historyId, ...(pendingHistoryId ? { pendingHistoryId } : {}), mode: "history", ...(pageToken ? { pageToken } : {}), pageOffset: index } };
      }
      let message: AdapterMessage;
      try {
        message = await this.fetchMessage(base, ids[index]!, headers, account.mailbox);
      } catch (error) {
        // Gmail history can retain references to messages that were deleted or
        // moved out of the caller's visibility. One stale reference must not
        // prevent every later message from advancing the history cursor.
        if (error instanceof ProviderHttpError && (error.status === 404 || error.status === 410)) continue;
        throw error;
      }
      if (message.labelIds && !message.labelIds.includes(account.labelId)) continue;
      const messageBytes = totalMessageBytes([message]);
      if (messages.length > 0 && totalBytes + messageBytes > this.maxPollBytes) {
        return { messages, hasMore: true, cursor: { adapterId: "gmail", historyId, ...(pendingHistoryId ? { pendingHistoryId } : {}), mode: "history", ...(pageToken ? { pageToken } : {}), pageOffset: index } };
      }
      messages.push(message);
      totalBytes += messageBytes;
    }
    const nextPageToken = typeof payload.nextPageToken === "string" ? payload.nextPageToken : undefined;
    if (nextPageToken) {
      return { messages, hasMore: true, cursor: { adapterId: "gmail", historyId, ...(pendingHistoryId ? { pendingHistoryId } : {}), mode: "history", pageToken: nextPageToken, pageOffset: 0 } };
    }
    const finalHistoryId = pendingHistoryId ?? historyId;
    return {
      messages,
      hasMore: false,
      cursor: { adapterId: "gmail", historyId: finalHistoryId, mode: "history", pageOffset: 0 },
    };
  }

  async lookback(
    account: Extract<EmailAccountConfig, { adapterId: "gmail" }>,
    startAt: string,
    endAt: string,
    limit: number,
    credential: EmailAdapterCredential,
  ): Promise<AdapterMessage[]> {
    const token = credential.accessToken;
    if (!token) throw new Error("Gmail OAuth credential is unavailable.");
    const headers = bearer(token);
    const base = "https://gmail.googleapis.com/gmail/v1/users/me";
    const ids: string[] = [];
    const seenPageTokens = new Set<string>();
    let pageToken: string | undefined;
    while (ids.length < limit) {
      const url = new URL(`${base}/messages`);
      url.searchParams.set("labelIds", account.labelId);
      url.searchParams.set("maxResults", String(Math.min(500, limit - ids.length)));
      url.searchParams.set("q", `after:${Math.floor(Date.parse(startAt) / 1_000)} before:${Math.ceil(Date.parse(endAt) / 1_000)}`);
      if (pageToken) url.searchParams.set("pageToken", pageToken);
      const payload = await readJson(await requestProvider(this.fetchImpl, url, { headers }), "Gmail lookback failed.");
      ids.push(...(Array.isArray(payload.messages) ? payload.messages : [])
        .map((message) => typeof message?.id === "string" ? message.id : undefined)
        .filter((id): id is string => Boolean(id))
        .slice(0, limit - ids.length));
      const nextPageToken = typeof payload.nextPageToken === "string" ? payload.nextPageToken : undefined;
      if (!nextPageToken || seenPageTokens.has(nextPageToken)) break;
      seenPageTokens.add(nextPageToken);
      pageToken = nextPageToken;
    }
    const messages: AdapterMessage[] = [];
    for (let offset = 0; offset < ids.length; offset += 50)
      messages.push(...await Promise.all(ids.slice(offset, offset + 50).map((id) => this.fetchMessage(base, id, headers, account.mailbox))));
    return newestMessagesInRange(messages, startAt, endAt, limit);
  }

  private async fetchMessage(base: string, id: string, headers: Headers, monitoredMailbox: string): Promise<AdapterMessage> {
    const url = new URL(`${base}/messages/${encodeURIComponent(id)}`);
    url.searchParams.set("format", "full");
    const payload = await readJson(await requestProvider(this.fetchImpl, url, { headers }), "Gmail message retrieval failed.");
    const headersByName = new Map<string, string>();
    for (const header of Array.isArray(payload.payload?.headers) ? payload.payload.headers : []) {
      if (typeof header?.name === "string" && typeof header?.value === "string") headersByName.set(header.name.toLowerCase(), header.value);
    }
    const attachments: AdapterMessage["attachments"] = [];
    const bodyParts: string[] = [];
    await this.collectParts(base, id, payload.payload, headers, bodyParts, attachments, { bytes: 0, parts: 0 }, 0);
    const to = headersByName.get("to") ?? "";
    const cc = headersByName.get("cc") ?? "";
    const bcc = headersByName.get("bcc") ?? "";
    const delivery = [headersByName.get("delivered-to"), headersByName.get("x-original-to")].filter((value): value is string => Boolean(value)).join(",");
    return {
      providerMessageId: id,
      messageId: headersByName.get("message-id"),
      inReplyTo: headersByName.get("in-reply-to"),
      references: headersByName.get("references")?.split(/\s+/u).filter(Boolean),
      threadId: typeof payload.threadId === "string" ? payload.threadId : undefined,
      sender: headersByName.get("from") ?? "",
      recipients: [to, cc, bcc, delivery].filter(Boolean),
      recipientRole: recipientRoleForMailbox(monitoredMailbox, to, cc, bcc, delivery),
      monitoredMailbox,
      subject: headersByName.get("subject") ?? "",
      receivedAt: typeof payload.internalDate === "string"
        ? new Date(Number(payload.internalDate)).toISOString()
        : undefined,
      body: bodyParts.join("\n") || (typeof payload.snippet === "string" ? payload.snippet : undefined),
      attachments: attachments.length ? attachments : undefined,
      labelIds: Array.isArray(payload.labelIds) ? payload.labelIds.filter((value: unknown): value is string => typeof value === "string") : undefined,
    };
  }

  private async collectParts(
    base: string,
    messageId: string,
    part: Record<string, any> | undefined,
    headers: Headers,
    bodyParts: string[],
    attachments: NonNullable<AdapterMessage["attachments"]>,
    budget: { bytes: number; parts: number },
    depth: number,
  ): Promise<void> {
    if (!part || attachments.length >= 50) return;
    if (depth > 32 || ++budget.parts > 1_000)
      throw new Error("Gmail MIME structure exceeds the configured bound.");
    const filename = typeof part.filename === "string" ? part.filename : "";
    const mimeType = typeof part.mimeType === "string" ? part.mimeType : undefined;
    const body = typeof part.body === "object" && part.body !== null ? part.body as Record<string, any> : {};
    const bytes = typeof body.data === "string"
      ? decodeProviderBase64(body.data)
      : typeof body.attachmentId === "string"
        ? await this.fetchAttachment(base, messageId, body.attachmentId, headers)
        : undefined;
    if (filename && bytes) {
      if (bytes.byteLength > 20 * 1024 * 1024) throw new Error("Gmail attachment exceeds the configured bound.");
      budget.bytes += bytes.byteLength;
      if (budget.bytes > 50 * 1024 * 1024) throw new Error("Gmail message exceeds the aggregate MIME byte bound.");
      attachments.push({ filename, mimeType, bytes });
    } else if (bytes && (mimeType === "text/plain" || mimeType === "text/html")) {
      budget.bytes += bytes.byteLength;
      if (budget.bytes > 50 * 1024 * 1024) throw new Error("Gmail message exceeds the aggregate MIME byte bound.");
      bodyParts.push(new TextDecoder().decode(bytes));
    }
    for (const child of Array.isArray(part.parts) ? part.parts : []) {
      await this.collectParts(base, messageId, child, headers, bodyParts, attachments, budget, depth + 1);
    }
  }

  private async fetchAttachment(base: string, messageId: string, attachmentId: string, headers: Headers): Promise<Uint8Array> {
    const url = new URL(`${base}/messages/${encodeURIComponent(messageId)}/attachments/${encodeURIComponent(attachmentId)}`);
    const payload = await readJson(await requestProvider(this.fetchImpl, url, { headers }), "Gmail attachment retrieval failed.");
    return typeof payload.data === "string" ? decodeProviderBase64(payload.data) : new Uint8Array();
  }
}

function assertGmailMailbox(profile: Record<string, any>, mailbox: string): void {
  if (typeof profile.emailAddress !== "string" || profile.emailAddress.trim().toLowerCase() !== mailbox.trim().toLowerCase())
    throw new Error("Gmail profile mailbox does not match the configured account.");
}

export class MicrosoftGraphReadonlyAdapter implements EmailAdapter {
  readonly adapterId = "microsoft-365" as const;
  readonly scopes = MICROSOFT_MAIL_READ_SCOPES;

  constructor(private readonly fetchImpl: FetchLike = fetch, private readonly maxPages = 100, private readonly maxMessages = 500, private readonly maxPollBytes = 100 * 1024 * 1024) {}

  async probe(account: Extract<EmailAccountConfig, { adapterId: "microsoft-365" }>, credential: EmailAdapterCredential): Promise<void> {
    const token = credential.accessToken;
    if (!token) throw new Error("Microsoft Graph OAuth credential is unavailable.");
    const url = new URL(`https://graph.microsoft.com/v1.0/users/${encodeURIComponent(account.mailbox)}/mailFolders/${encodeURIComponent(account.folderId)}`);
    url.searchParams.set("$select", "id,displayName");
    await readJson(await requestProvider(this.fetchImpl, url, { headers: bearer(token) }), "Microsoft Graph mailbox probe failed.");
  }

  async poll(
    account: Extract<EmailAccountConfig, { adapterId: "microsoft-365" }>,
    cursor: EmailCursor | undefined,
    credential: EmailAdapterCredential,
  ): Promise<AdapterPage> {
    const token = credential.accessToken;
    if (!token) throw new Error("Microsoft Graph OAuth credential is unavailable.");
    const headers = bearer(token);
    let url: URL | undefined = cursor?.adapterId === "microsoft-365"
      ? validateGraphUrl(cursor.deltaLink)
      : new URL(`https://graph.microsoft.com/v1.0/users/${encodeURIComponent(account.mailbox)}/mailFolders/${encodeURIComponent(account.folderId)}/messages/delta`);
    if (!url.searchParams.has("$top")) url.searchParams.set("$top", "100");
    if (!url.searchParams.has("$select")) {
      url.searchParams.set("$select", "id,internetMessageId,conversationId,from,toRecipients,ccRecipients,bccRecipients,internetMessageHeaders,subject,body,receivedDateTime,hasAttachments");
    }
    const messages: AdapterMessage[] = [];
    let totalBytes = 0;
    const pageOffset = cursor?.adapterId === "microsoft-365" ? cursor.pageOffset ?? 0 : 0;
    const payload = await readJson(await requestProvider(this.fetchImpl, url, { headers }), "Microsoft Graph read failed");
    const values = Array.isArray(payload.value) ? payload.value : [];
    for (let index = Math.min(pageOffset, values.length); index < values.length; index += 1) {
      const message = values[index];
      if (typeof message?.id !== "string" || message["@removed"]) continue;
      if (messages.length >= this.maxMessages) {
        return { messages, hasMore: true, cursor: { adapterId: "microsoft-365", deltaLink: url.toString(), pageOffset: index } };
      }
      const enriched = await this.enrichGraphMessage(message, account, headers);
      const messageBytes = totalMessageBytes([enriched]);
      if (messages.length > 0 && totalBytes + messageBytes > this.maxPollBytes) {
        return { messages, hasMore: true, cursor: { adapterId: "microsoft-365", deltaLink: url.toString(), pageOffset: index } };
      }
      messages.push(enriched);
      totalBytes += messageBytes;
    }
    const next = typeof payload["@odata.nextLink"] === "string" ? validateGraphUrl(payload["@odata.nextLink"]).toString() : undefined;
    const deltaLink = typeof payload["@odata.deltaLink"] === "string" ? validateGraphUrl(payload["@odata.deltaLink"]).toString() : undefined;
    if (next) return { messages, hasMore: true, cursor: { adapterId: "microsoft-365", deltaLink: next, pageOffset: 0 } };
    if (!deltaLink) throw new Error("Microsoft Graph did not return a delta cursor.");
    return { messages, hasMore: false, cursor: { adapterId: "microsoft-365", deltaLink, pageOffset: 0 } };
  }

  async lookback(
    account: Extract<EmailAccountConfig, { adapterId: "microsoft-365" }>,
    startAt: string,
    endAt: string,
    limit: number,
    credential: EmailAdapterCredential,
  ): Promise<AdapterMessage[]> {
    const token = credential.accessToken;
    if (!token) throw new Error("Microsoft Graph OAuth credential is unavailable.");
    const headers = bearer(token);
    let url = new URL(`https://graph.microsoft.com/v1.0/users/${encodeURIComponent(account.mailbox)}/mailFolders/${encodeURIComponent(account.folderId)}/messages`);
    url.searchParams.set("$top", String(Math.min(1_000, limit)));
    url.searchParams.set("$orderby", "receivedDateTime desc");
    url.searchParams.set("$filter", `receivedDateTime ge ${startAt} and receivedDateTime le ${endAt}`);
    url.searchParams.set("$select", "id,internetMessageId,conversationId,from,toRecipients,ccRecipients,bccRecipients,internetMessageHeaders,subject,body,receivedDateTime,hasAttachments");
    const messages: AdapterMessage[] = [];
    const seenPages = new Set<string>();
    while (messages.length < limit) {
      const page = url.toString();
      if (seenPages.has(page)) break;
      seenPages.add(page);
      const payload = await readJson(await requestProvider(this.fetchImpl, url, { headers }), "Microsoft Graph lookback failed.");
      const values = (Array.isArray(payload.value) ? payload.value : [])
        .filter((message) => typeof message?.id === "string" && !message["@removed"])
        .slice(0, limit - messages.length);
      for (let offset = 0; offset < values.length; offset += 50)
        messages.push(...await Promise.all(values.slice(offset, offset + 50).map((message) => this.enrichGraphMessage(message, account, headers))));
      if (messages.length >= limit || typeof payload["@odata.nextLink"] !== "string") break;
      url = validateGraphUrl(payload["@odata.nextLink"]);
    }
    return newestMessagesInRange(messages, startAt, endAt, limit);
  }

  private async enrichGraphMessage(
    message: Record<string, any>,
    account: Extract<EmailAccountConfig, { adapterId: "microsoft-365" }>,
    headers: Headers,
  ): Promise<AdapterMessage> {
    let complete = message;
    if (!message.body?.content) {
      const detailUrl = new URL(`https://graph.microsoft.com/v1.0/users/${encodeURIComponent(account.mailbox)}/messages/${encodeURIComponent(message.id)}`);
      detailUrl.searchParams.set("$select", "id,internetMessageId,conversationId,from,toRecipients,ccRecipients,bccRecipients,internetMessageHeaders,subject,body,receivedDateTime,hasAttachments");
      complete = { ...message, ...(await readJson(await requestProvider(this.fetchImpl, detailUrl, { headers }), "Microsoft Graph message retrieval failed.")) };
    }
    const hasInlineAttachmentReference = typeof complete.body?.content === "string"
      && /\bcid:[^"'<>\s]{1,512}/iu.test(complete.body.content.slice(0, 200_000));
    const attachments = (complete.hasAttachments || hasInlineAttachmentReference)
      ? await this.fetchGraphAttachments(account.mailbox, complete.id, headers)
      : undefined;
    return this.messageFromGraph(complete, attachments, account.mailbox);
  }

  private async fetchGraphAttachments(mailbox: string, messageId: string, headers: Headers): Promise<NonNullable<AdapterMessage["attachments"]>> {
    const attachments: NonNullable<AdapterMessage["attachments"]> = [];
    let url: URL | undefined = new URL(`https://graph.microsoft.com/v1.0/users/${encodeURIComponent(mailbox)}/messages/${encodeURIComponent(messageId)}/attachments`);
    let totalBytes = 0;
    url.searchParams.set("$top", "50");
    url.searchParams.set("$select", "id,name,contentType,contentBytes,@odata.type");
    for (let page = 0; page < this.maxPages && url; page += 1) {
      const payload = await readJson(await requestProvider(this.fetchImpl, url, { headers }), "Microsoft Graph attachment retrieval failed.");
      for (const attachment of Array.isArray(payload.value) ? payload.value : []) {
        if (attachment?.odataType === "#microsoft.graph.itemAttachment" || attachment?.["@odata.type"] === "#microsoft.graph.itemAttachment") continue;
        if (typeof attachment?.name !== "string" || typeof attachment?.contentBytes !== "string") continue;
        const bytes = decodeProviderBase64(attachment.contentBytes);
        if (bytes.byteLength > 20 * 1024 * 1024) throw new Error("Microsoft Graph attachment exceeds the configured bound.");
        totalBytes += bytes.byteLength;
        if (totalBytes > 50 * 1024 * 1024) throw new Error("Microsoft Graph message attachments exceed the aggregate byte bound.");
        attachments.push({ filename: attachment.name, mimeType: typeof attachment.contentType === "string" ? attachment.contentType : undefined, bytes });
        if (attachments.length >= 50) return attachments;
      }
      const next = typeof payload["@odata.nextLink"] === "string" ? payload["@odata.nextLink"] : undefined;
      url = next ? validateGraphUrl(next) : undefined;
    }
    if (url) throw new Error("Microsoft Graph attachment page limit exceeded.");
    return attachments;
  }

  private messageFromGraph(message: Record<string, any>, attachments: NonNullable<AdapterMessage["attachments"]> | undefined, monitoredMailbox: string): AdapterMessage {
    const to = recipientAddresses(message.toRecipients);
    const cc = recipientAddresses(message.ccRecipients);
    const bcc = recipientAddresses(message.bccRecipients);
    const delivery = graphDeliveryAddresses(message.internetMessageHeaders);
    const recipients = [
      ...to,
      ...cc,
      ...bcc,
    ].map((recipient: any) => recipient?.emailAddress?.address).filter((value: unknown): value is string => typeof value === "string");
    recipients.push(...delivery);
    const recipientRole = recipientRoleForMailbox(monitoredMailbox, to.map((recipient: any) => recipient?.emailAddress?.address).filter(Boolean).join(","), cc.map((recipient: any) => recipient?.emailAddress?.address).filter(Boolean).join(","), bcc.map((recipient: any) => recipient?.emailAddress?.address).filter(Boolean).join(","), delivery.join(","));
    return {
      providerMessageId: message.id,
      messageId: typeof message.internetMessageId === "string" ? message.internetMessageId : undefined,
      threadId: typeof message.conversationId === "string" ? message.conversationId : undefined,
      sender: message.from?.emailAddress?.address ?? "",
      recipients,
      recipientRole,
      monitoredMailbox,
      subject: typeof message.subject === "string" ? message.subject : "",
      body: typeof message.body?.content === "string" ? message.body.content : undefined,
      receivedAt: typeof message.receivedDateTime === "string" ? message.receivedDateTime : undefined,
      attachments: attachments?.length ? attachments : undefined,
    };
  }
}

function validateGraphUrl(value: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error("Microsoft Graph returned an invalid delta URL.");
  }
  if (
    parsed.protocol !== "https:"
    || parsed.hostname !== "graph.microsoft.com"
    || parsed.origin !== "https://graph.microsoft.com"
    || parsed.username
    || parsed.password
    || parsed.hash
  ) {
    throw new Error("Microsoft Graph delta URL origin is not allowed.");
  }
  return parsed;
}

function decodeProviderBase64(value: string): Uint8Array {
  const normalized = value.replace(/-/gu, "+").replace(/_/gu, "/").padEnd(Math.ceil(value.length / 4) * 4, "=");
  return Uint8Array.from(Buffer.from(normalized, "base64"));
}

function recipientAddresses(value: unknown): any[] {
  return Array.isArray(value) ? value : [];
}

function graphDeliveryAddresses(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter((header): header is { name: string; value: string } => (
      typeof header?.name === "string"
      && typeof header?.value === "string"
      && /^(?:delivered-to|x-original-to)$/iu.test(header.name)
    ))
    .map((header) => header.value);
}

export function recipientRoleForMailbox(
  mailbox: string | undefined,
  to: string,
  cc: string,
  bcc: string,
  deliveryMetadata: string,
): "to" | "cc" | "bcc" | "delivery-metadata" | "unknown" {
  const target = mailbox?.trim().toLowerCase();
  if (!target) return "unknown";
  const contains = (value: string) => value.split(/[;,]/u).some((candidate) => {
    const address = /<([^>]+)>/u.exec(candidate)?.[1] ?? candidate;
    return address.trim().toLowerCase() === target;
  });
  if (contains(to)) return "to";
  if (contains(cc)) return "cc";
  if (contains(bcc)) return "bcc";
  if (contains(deliveryMetadata)) return "delivery-metadata";
  return "unknown";
}

function totalMessageBytes(messages: readonly AdapterMessage[]): number {
  return messages.reduce((total, message) => total
    + Buffer.byteLength(message.body ?? "", "utf8")
    + (message.raw?.byteLength ?? 0)
    + (message.attachments ?? []).reduce((sum, attachment) => sum + attachment.bytes.byteLength, 0), 0);
}

export function assertSupportedEmailAdapter(value: unknown): EmailAccountConfig["adapterId"] {
  return EmailAdapterIdSchema.parse(value);
}

export function assertImapReadOnlyCommand(command: string): void {
  const normalized = command.trim().toUpperCase();
  if (/\b(?:STORE|COPY|MOVE|EXPUNGE|APPEND|DELETE|RENAME|CREATE|SUBSCRIBE|UNSUBSCRIBE)\b/u.test(normalized)) {
    throw new Error(`IMAP mutation command is forbidden: ${normalized.split(/\s+/u)[0]}`);
  }
  if (/\bSELECT\b/u.test(normalized) && !/\bEXAMINE\b/u.test(normalized)) {
    throw new Error("Writable IMAP SELECT is forbidden; use EXAMINE.");
  }
}
