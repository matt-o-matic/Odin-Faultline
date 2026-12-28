import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import WebSocket from "ws";
import type {
  T3CommandReceipt,
  T3EnvironmentCapabilities,
  T3EnvironmentPlatform,
  T3EnvironmentReference,
} from "@faultline/contracts";
import {
  T3AuthError,
  T3CommandRejectedError,
  T3ContractError,
  T3DependencyError,
  T3HttpError,
  T3RouteUnavailableError,
  T3StreamEndedError,
  T3TransportError,
} from "./t3-client-errors.js";
import {
  t3Projection,
  type T3DomainEvent,
  type T3ModelSelection,
  type T3ThreadProjection,
} from "./t3-projection.js";

export {
  T3AuthError,
  T3CommandRejectedError,
  T3ContractError,
  T3DependencyError,
  T3HttpError,
  isT3SettlementConflict,
  T3ProviderError,
  T3RouteUnavailableError,
  T3StreamEndedError,
  T3TransportError,
} from "./t3-client-errors.js";
export type {
  T3DomainEvent,
  T3ModelOption,
  T3ModelSelection,
  T3ThreadProjection,
} from "./t3-projection.js";

/** The only T3 orchestration protocol Faultline speaks. */
export const T3_ORCHESTRATION_PROTOCOL = 2;

export interface T3EnvironmentDescriptor {
  environmentId: string;
  label?: string;
  platform?: T3EnvironmentPlatform;
  serverVersion?: string;
  orchestrationProtocolVersion?: number;
  capabilities?: T3EnvironmentCapabilities;
}

export interface T3ProviderModelOptionDescriptor {
  id: string;
  type: string;
  currentValue?: string | boolean;
  options: Array<{
    id: string;
    isDefault?: boolean;
  }>;
}

export interface T3ProviderModelDescriptor {
  slug: string;
  name?: string;
  isDefault?: boolean;
  isLegacy?: boolean;
  optionDescriptors: T3ProviderModelOptionDescriptor[];
}

export interface T3ProviderDescriptor {
  instanceId: string;
  driver?: string;
  enabled: boolean;
  installed: boolean;
  status: string;
  authenticationStatus?: string;
  usageLimits?: unknown;
  models: T3ProviderModelDescriptor[];
  requiresNewThreadForModelChange?: boolean;
}

export interface T3ServerConfig {
  providers: T3ProviderDescriptor[];
}

export interface T3Project {
  id: string;
  title?: string;
  workspaceRoot: string;
  defaultModelSelection?: T3ModelSelection | null;
}

export interface T3ThreadSnapshot {
  snapshotSequence: number;
  projection: T3ThreadProjection;
}

/** An image Faultline sends with a prompt, before T3 stores it. */
export interface T3UploadImage {
  type: "image";
  name: string;
  mimeType: string;
  sizeBytes: number;
  dataUrl: string;
}

export type T3ThreadStreamItem =
  | { kind: "synchronized" }
  | { kind: "snapshot"; snapshotSequence: number; projection: T3ThreadProjection }
  | { kind: "event"; sequence: number; event: T3DomainEvent };

export interface T3Transport {
  readonly endpoint: string;
  invalidateAuthentication?(): void;
  getEnvironment(): Promise<T3EnvironmentDescriptor>;
  getServerConfig(): Promise<T3ServerConfig>;
  listProjects(): Promise<T3Project[]>;
  createProject(input: {
    projectId: string;
    title: string;
    workspaceRoot: string;
    defaultModelSelection: T3ModelSelection;
  }): Promise<void>;
  getThread(threadId: string, signal?: AbortSignal): Promise<T3ThreadSnapshot>;
  dispatch(command: Record<string, unknown>): Promise<T3CommandReceipt>;
  /** Stores images for a message and returns the attachments to dispatch. */
  persistAttachments(input: {
    threadId: string;
    messageId: string;
    attachments: T3UploadImage[];
  }): Promise<unknown[]>;
  /**
   * Streams a thread. Without a cursor T3 starts with a snapshot; with one it
   * replays later events, or sends a snapshot when the gap is too large.
   */
  subscribeThread(
    threadId: string,
    afterSequence: number | undefined,
    signal?: AbortSignal,
    options?: { keepAlive?: boolean },
  ): AsyncIterable<T3ThreadStreamItem>;
}

export interface HttpT3TransportOptions {
  endpoint?: string;
  accessTokenFile?: string;
  request?: typeof fetch;
  websocketFactory?: (url: string, options?: WebSocket.ClientOptions) => WebSocket;
  idleTimeoutMs?: number;
}

const ORCHESTRATION_HEADERS = {
  "x-t3-orchestration-protocol": String(T3_ORCHESTRATION_PROTOCOL),
};

export class HttpT3Transport implements T3Transport {
  readonly endpoint: string;
  private readonly accessTokenFile?: string;
  private accessTokenPromise?: Promise<string | undefined>;
  private readonly request: typeof fetch;
  private readonly websocketFactory: NonNullable<
    HttpT3TransportOptions["websocketFactory"]
  >;
  private readonly idleTimeoutMs: number;

  invalidateAuthentication(): void {
    this.accessTokenPromise = undefined;
  }

  async verifyAccessToken(token: string): Promise<void> {
    try {
      const response = await this.request(`${this.endpoint}/api/auth/websocket-ticket`, {
        method: "POST",
        redirect: "error",
        headers: {
          accept: "application/json",
          "content-type": "application/json",
          authorization: `Bearer ${token}`,
        },
        body: "{}",
      });
      if (response.status === 401 || response.status === 403) {
        await response.body?.cancel();
        throw new T3AuthError("T3 rejected the replacement access token.");
      }
      if (!response.ok) {
        await response.body?.cancel();
        throw new T3TransportError("T3 could not verify the replacement access token.");
      }
      const result = record(await response.json());
      if (!optionalText(result?.ticket)) {
        throw new T3TransportError("T3 returned no authentication ticket.");
      }
    } catch (error) {
      if (error instanceof T3AuthError) throw error;
      throw new T3TransportError("T3 could not verify the replacement access token.");
    }
  }

  constructor(options: HttpT3TransportOptions = {}) {
    const endpoint = options.endpoint
      ?? process.env.T3_SERVER_URL
      ?? process.env.T3_URL
      ?? "http://127.0.0.1:3773";
    this.endpoint = endpoint.replace(/\/$/, "");
    this.accessTokenFile = options.accessTokenFile
      ?? process.env.T3_ACCESS_TOKEN_FILE;
    this.request = options.request ?? fetch;
    this.websocketFactory = options.websocketFactory
      ?? ((url, socketOptions) => new WebSocket(url, socketOptions));
    this.idleTimeoutMs = options.idleTimeoutMs
      ?? configuredIdleTimeout(process.env.T3_STREAM_IDLE_TIMEOUT_MS, 0);
  }

  async getEnvironment(): Promise<T3EnvironmentDescriptor> {
    const environment = await this.json("/.well-known/t3/environment");
    const environmentId = text(environment.environmentId);
    if (!environmentId) {
      throw new T3ContractError("T3 returned an environment descriptor without an environmentId.");
    }
    const serverVersion = optionalText(environment.serverVersion);
    const protocol = Number.isInteger(environment.orchestrationProtocolVersion)
      ? environment.orchestrationProtocolVersion as number
      : undefined;
    if (protocol !== T3_ORCHESTRATION_PROTOCOL) {
      throw new T3DependencyError(
        `T3 ${serverVersion ?? "server"} speaks orchestration protocol ${protocol ?? 1}; `
        + `Faultline requires protocol ${T3_ORCHESTRATION_PROTOCOL}. Update the operator-managed T3 server.`,
      );
    }
    return {
      environmentId,
      label: optionalText(environment.label),
      platform: platform(environment.platform),
      serverVersion,
      orchestrationProtocolVersion: protocol,
      capabilities: capabilities(environment.capabilities),
    };
  }

  async getServerConfig(): Promise<T3ServerConfig> {
    return serverConfig(await this.rpc("server.getConfig", {}));
  }

  async listProjects(): Promise<T3Project[]> {
    const value = await this.json("/api/projects");
    if (!Array.isArray(value.projects)) {
      throw new T3ContractError("T3 returned an invalid project list.");
    }
    return value.projects.flatMap((entry: unknown) => {
      const project = record(entry);
      const id = text(project?.id);
      const workspaceRoot = text(project?.workspaceRoot);
      if (!project || !id || !workspaceRoot || project.deletedAt) return [];
      return [{
        id,
        workspaceRoot,
        ...(optionalText(project.title) ? { title: optionalText(project.title) } : {}),
        ...(record(project.defaultModelSelection)
          ? { defaultModelSelection: project.defaultModelSelection as T3ModelSelection }
          : {}),
      }];
    });
  }

  async createProject(input: {
    projectId: string;
    title: string;
    workspaceRoot: string;
    defaultModelSelection: T3ModelSelection;
  }): Promise<void> {
    const project = await this.json("/api/projects/mutate", {
      method: "POST",
      body: JSON.stringify({
        type: "project.create",
        commandId: `faultline_t3_${randomUUID()}`,
        projectId: input.projectId,
        title: input.title,
        workspaceRoot: input.workspaceRoot,
        createWorkspaceRootIfMissing: false,
        defaultModelSelection: input.defaultModelSelection,
      }),
    });
    if (text(project.id) !== input.projectId) {
      throw new T3ContractError("T3 did not confirm the created project.");
    }
  }

  async getThread(threadId: string, signal?: AbortSignal): Promise<T3ThreadSnapshot> {
    const value = await this.json(
      `/api/orchestration/threads/${encodeURIComponent(threadId)}`,
      { signal, headers: ORCHESTRATION_HEADERS },
    );
    const projection = t3Projection(value.projection, threadId);
    if (!projection || !nonnegativeInteger(value.snapshotSequence)) {
      throw new T3ContractError("T3 returned an invalid thread snapshot.");
    }
    return { snapshotSequence: value.snapshotSequence, projection };
  }

  async dispatch(command: Record<string, unknown>): Promise<T3CommandReceipt> {
    const commandId = text(command.commandId);
    if (!commandId) throw new T3ContractError("A T3 command requires a commandId.");
    const result = record(await this.rpc("orchestration.dispatchCommand", command));
    if (!nonnegativeInteger(result?.sequence)) {
      throw new T3ContractError("T3 did not acknowledge the command sequence.");
    }
    return { commandId, sequence: result!.sequence, acceptedAt: new Date().toISOString() };
  }

  async persistAttachments(input: {
    threadId: string;
    messageId: string;
    attachments: T3UploadImage[];
  }): Promise<unknown[]> {
    const result = record(await this.rpc("assets.persistChatAttachments", input));
    if (!Array.isArray(result?.attachments)
      || result.attachments.length !== input.attachments.length) {
      throw new T3ContractError("T3 did not store every image attachment.");
    }
    return result.attachments;
  }

  async *subscribeThread(
    threadId: string,
    afterSequence: number | undefined,
    signal?: AbortSignal,
    options: { keepAlive?: boolean } = {},
  ): AsyncIterable<T3ThreadStreamItem> {
    const socket = await this.openSocket(signal);
    const requestId = `faultline_t3_${randomUUID()}`;
    const values: T3ThreadStreamItem[] = [];
    let wake: (() => void) | undefined;
    let failure: Error | undefined;
    let closed = false;
    let aborted = false;
    let idleTimer: ReturnType<typeof setTimeout> | undefined;

    const notify = () => {
      const resolve = wake;
      wake = undefined;
      resolve?.();
    };
    const close = (error?: Error) => {
      failure = error ?? failure;
      closed = true;
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = undefined;
      notify();
    };
    const armIdleTimer = () => {
      if (options.keepAlive || this.idleTimeoutMs === 0) return;
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = setTimeout(() => {
        close(new T3StreamEndedError(
          `T3 orchestration subscription was idle for ${this.idleTimeoutMs}ms before an explicit terminal state.`,
        ));
      }, this.idleTimeoutMs);
    };
    socket.on("message", (data: WebSocket.RawData) => {
      for (const message of rpcMessages(data)) {
        if (message.requestId !== undefined && message.requestId !== requestId) continue;
        if (message._tag === "Chunk") {
          const chunkValues = Array.isArray(message.values) ? message.values : [];
          for (const value of chunkValues) {
            const item = streamItem(value, threadId);
            if (item) values.push(item);
          }
          if (chunkValues.length) armIdleTimer();
          socket.send(JSON.stringify({ _tag: "Ack", requestId }));
          notify();
        } else if (message._tag === "Exit") {
          const exit = record(message.exit);
          close(exit?._tag === "Failure"
            ? rpcFailure("orchestration.subscribeThread", exit)
            : new T3StreamEndedError(
              "T3 orchestration subscription ended before an explicit terminal thread state.",
            ));
        } else if (message._tag === "Defect") {
          close(new T3TransportError("T3 orchestration subscription returned a protocol failure."));
        }
      }
    });
    socket.once("error", (error) => close(socketError(error)));
    socket.once("close", () => {
      if (!aborted && !failure) close(new T3StreamEndedError());
      else close();
    });
    const abort = () => {
      aborted = true;
      close(new T3TransportError("T3 orchestration subscription was aborted."));
      closeSocket(socket);
    };
    signal?.addEventListener("abort", abort, { once: true });
    socket.send(JSON.stringify({
      _tag: "Request",
      id: requestId,
      tag: "orchestration.subscribeThread",
      payload: {
        threadId,
        ...(afterSequence !== undefined ? { afterSequence } : {}),
        requestCompletionMarker: true,
      },
      headers: [],
    }));
    armIdleTimer();
    try {
      while (!closed || values.length > 0) {
        if (!values.length) {
          await new Promise<void>((resolve) => { wake = resolve; });
          continue;
        }
        yield values.shift()!;
      }
      if (failure) throw failure;
    } finally {
      signal?.removeEventListener("abort", abort);
      if (idleTimer) clearTimeout(idleTimer);
      closeSocket(socket);
    }
  }

  private async openSocket(signal?: AbortSignal): Promise<WebSocket> {
    const issued = await this.json("/api/auth/websocket-ticket", {
      method: "POST",
      body: JSON.stringify({}),
    });
    const ticket = optionalText(issued.ticket);
    if (!ticket) throw new T3ContractError("T3 returned no WebSocket ticket.");
    const url = new URL(
      `${this.endpoint.replace(/^http:/, "ws:").replace(/^https:/, "wss:")}/ws`,
    );
    url.searchParams.set("orchestrationProtocol", String(T3_ORCHESTRATION_PROTOCOL));
    url.searchParams.set("wsTicket", ticket);
    const socket = this.websocketFactory(url.toString());
    await waitForOpen(socket, signal);
    return socket;
  }

  private async rpc(tag: string, payload: Record<string, unknown>): Promise<unknown> {
    const socket = await this.openSocket();
    const requestId = `faultline_t3_${randomUUID()}`;
    return new Promise((resolve, reject) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const finish = (complete: () => void) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        socket.removeAllListeners();
        // The listeners are gone; keep a late socket error from crashing the agent.
        socket.on("error", () => undefined);
        closeSocket(socket);
        complete();
      };
      if (this.idleTimeoutMs > 0) timer = setTimeout(() => {
        finish(() => reject(new T3TransportError(
          `T3 RPC ${tag} was idle for ${this.idleTimeoutMs}ms.`,
        )));
      }, this.idleTimeoutMs);
      socket.on("message", (data) => {
        for (const message of rpcMessages(data)) {
          if (message._tag === "Defect") {
            finish(() => reject(new T3TransportError(`T3 RPC ${tag} returned a protocol failure.`)));
            return;
          }
          if (message._tag !== "Exit"
            || (message.requestId !== undefined && message.requestId !== requestId)) continue;
          const exit = record(message.exit);
          if (exit?._tag === "Success") finish(() => resolve(exit.value));
          else finish(() => reject(rpcFailure(tag, exit)));
          return;
        }
      });
      socket.once("error", (error) => finish(() => reject(socketError(error))));
      socket.once("close", () => finish(() => reject(
        new T3TransportError(`T3 RPC ${tag} closed before returning a result.`),
      )));
      socket.send(JSON.stringify({ _tag: "Request", id: requestId, tag, payload, headers: [] }));
    });
  }

  private async json(path: string, init: RequestInit = {}): Promise<Record<string, unknown>> {
    const accessToken = await this.readAccessToken();
    let response: Response;
    try {
      response = await this.request(`${this.endpoint}${path}`, {
        ...init,
        headers: {
          accept: "application/json",
          "content-type": "application/json",
          ...(accessToken ? { authorization: `Bearer ${accessToken}` } : {}),
          ...init.headers,
        },
      });
    } catch (error) {
      throw new T3TransportError(
        `T3 ${path} could not be reached at ${this.endpoint}. `
        + "Start the operator-managed T3 server on this station (for example "
        + "`t3 serve`) or correct serverUrl in t3-settings.json; Faultline "
        + "will not start or repair it.",
        { cause: error },
      );
    }
    const body = await response.text();
    const parsed = parseJson(body);
    if (!response.ok) {
      const failure = structuredFailure(parsed);
      const detail = failure.detail ?? `HTTP ${response.status}`;
      if (response.status === 401 || response.status === 403) {
        // The token may have been rotated after this request began. Do not
        // retain a rejected credential across future health probes.
        this.accessTokenPromise = undefined;
        throw new T3AuthError(
          `T3 ${path} authentication was rejected. ${this.credentialRemediation()}`,
        );
      }
      if (isRouteRejection(failure.code, failure.detail)) {
        throw new T3RouteUnavailableError(
          `[route-unavailable/dependency] ${redact(detail)}`,
        );
      }
      if (response.status >= 500) {
        throw new T3DependencyError(
          `T3 ${path} dependency/server failure (${response.status}): ${redact(detail)}`,
        );
      }
      throw new T3HttpError(
        `T3 ${path} failed (${response.status}): ${redact(detail)}`,
        response.status,
      );
    }
    if (!parsed) throw new T3ContractError(`T3 ${path} returned invalid JSON.`);
    return parsed;
  }

  private async readAccessToken(): Promise<string | undefined> {
    if (!this.accessTokenFile) return undefined;
    this.accessTokenPromise ??= readFile(this.accessTokenFile, "utf8")
      .then((value) => value.trim())
      .then((value) => {
        if (value) return value;
        // An empty credential file is often populated in place. Re-read it on
        // the next probe instead of memoizing the empty value.
        this.accessTokenPromise = undefined;
        return undefined;
      })
      .catch((error) => {
        // A failed read must not stay memoized: the operator can provision the
        // credential file while the agent keeps running.
        this.accessTokenPromise = undefined;
        throw new T3AuthError(
          `T3 credential file could not be read. ${this.credentialRemediation()}`,
          { cause: error },
        );
      });
    return this.accessTokenPromise;
  }

  private credentialRemediation(): string {
    return this.accessTokenFile
      ? "Issue a station access token with `t3 auth session issue "
        + "--token-only` and write it to "
        + `${this.accessTokenFile} (mode 600); the agent re-reads the file `
        + "on its next T3 probe."
      : "Point accessTokenFile in t3-settings.json (or T3_ACCESS_TOKEN_FILE) "
        + "at a token issued with `t3 auth session issue --token-only`.";
  }
}

function serverConfig(value: unknown): T3ServerConfig {
  const config = record(value);
  if (!config || !Array.isArray(config.providers)) {
    throw new T3ContractError("T3 returned a server configuration without a provider catalog.");
  }
  return {
    providers: config.providers.map((entry) => {
      const provider = record(entry);
      const instanceId = text(provider?.instanceId);
      if (!provider || !instanceId
        || typeof provider.enabled !== "boolean"
        || typeof provider.installed !== "boolean"
        || typeof provider.status !== "string"
        || !Array.isArray(provider.models)) {
        throw new T3ContractError("T3 returned an invalid provider catalog entry.");
      }
      return {
        instanceId,
        driver: optionalText(provider.driver),
        ...(typeof provider.requiresNewThreadForModelChange === "boolean"
          ? { requiresNewThreadForModelChange: provider.requiresNewThreadForModelChange } : {}),
        enabled: provider.enabled,
        installed: provider.installed,
        status: provider.availability === "unavailable" ? "unavailable" : provider.status,
        authenticationStatus: optionalText(record(provider.auth)?.status),
        ...(provider.usageLimits !== undefined ? { usageLimits: provider.usageLimits } : {}),
        models: provider.models.map((modelEntry) => {
          const model = record(modelEntry);
          const slug = text(model?.slug);
          // V2 reports `capabilities: null` for a model with no options.
          const descriptors = record(model?.capabilities)?.optionDescriptors ?? [];
          if (!model || !slug || !Array.isArray(descriptors)) {
            throw new T3ContractError("T3 returned an invalid provider model entry.");
          }
          return {
            slug,
            name: optionalText(model.name),
            ...(typeof model.isDefault === "boolean" ? { isDefault: model.isDefault } : {}),
            ...(typeof model.isLegacy === "boolean" ? { isLegacy: model.isLegacy } : {}),
            optionDescriptors: descriptors.map((descriptorEntry) => {
              const descriptor = record(descriptorEntry);
              const id = text(descriptor?.id);
              const type = text(descriptor?.type);
              const descriptorOptions = descriptor?.options ?? [];
              if (!descriptor || !id || !type || !Array.isArray(descriptorOptions)) {
                throw new T3ContractError("T3 returned an invalid model option descriptor.");
              }
              return {
                id,
                type,
                ...((typeof descriptor.currentValue === "string"
                    || typeof descriptor.currentValue === "boolean")
                  ? { currentValue: descriptor.currentValue }
                  : {}),
                options: descriptorOptions.map((optionEntry) => {
                  const option = record(optionEntry);
                  const optionId = text(option?.id);
                  if (!option || !optionId) {
                    throw new T3ContractError("T3 returned an invalid model option value.");
                  }
                  return {
                    id: optionId,
                    ...(typeof option.isDefault === "boolean"
                      ? { isDefault: option.isDefault }
                      : {}),
                  };
                }),
              };
            }),
          };
        }),
      };
    }),
  };
}

export function t3EnvironmentReference(
  descriptor: T3EnvironmentDescriptor,
  endpoint: string,
  status: T3EnvironmentReference["status"],
  observedAt = new Date().toISOString(),
): T3EnvironmentReference {
  return {
    environmentId: descriptor.environmentId,
    endpoint,
    ...(descriptor.serverVersion ? { serverVersion: descriptor.serverVersion } : {}),
    ...(descriptor.platform ? { platform: descriptor.platform } : {}),
    capabilities: descriptor.capabilities ?? { repositoryIdentity: false },
    status,
    observedAt,
  };
}

export function streamItem(value: unknown, threadId?: string): T3ThreadStreamItem | undefined {
  const item = record(value);
  if (!item) return undefined;
  if (item.kind === "synchronized") return { kind: "synchronized" };
  if (item.kind === "snapshot") {
    const projection = t3Projection(item.projection, threadId);
    if (!projection || !nonnegativeInteger(item.snapshotSequence)) return undefined;
    return { kind: "snapshot", snapshotSequence: item.snapshotSequence, projection };
  }
  if (item.kind === "event") {
    const event = record(item.event);
    if (!event || !nonnegativeInteger(item.sequence) || !text(event.type)) return undefined;
    return { kind: "event", sequence: item.sequence, event: event as T3DomainEvent };
  }
  return undefined;
}

export function sanitizeValue(value: unknown, key?: string): unknown {
  if (key && sensitiveKey(key) && !tokenCount(key, value)) return "[redacted]";
  if (typeof value === "string") return redact(value);
  if (Array.isArray(value)) return value.map((item) => sanitizeValue(item));
  const object = record(value);
  if (!object) return value;
  return Object.fromEntries(
    Object.entries(object).map(([entryKey, entryValue]) => [
      entryKey,
      sanitizeValue(entryValue, entryKey),
    ]),
  );
}

/** Maps an Effect RPC failure exit to Faultline's T3 error classes. */
function rpcFailure(tag: string, exit: Record<string, any> | undefined): Error {
  const causes = Array.isArray(exit?.cause) ? exit.cause : [exit?.cause];
  const failed = causes.map(record).find((cause) => cause?._tag === "Fail");
  const error = record(failed?.error);
  if (error) {
    const message = redact(optionalText(error.detail) ?? optionalText(error.message) ?? "unknown reason");
    if (error._tag === "EnvironmentAuthorizationError") {
      return new T3AuthError(
        `T3 ${tag} requires the ${optionalText(error.requiredScope) ?? "missing"} scope on the station access token.`,
      );
    }
    if (isRouteRejection(undefined, message)) {
      return new T3RouteUnavailableError(`[route-unavailable/dependency] ${message}`);
    }
    if (error._tag === "OrchestrationV2DispatchCommandError") {
      return new T3CommandRejectedError(
        `T3 rejected ${optionalText(error.commandType) ?? "the command"}: ${message}`,
        optionalText(error.commandType),
      );
    }
    return new T3DependencyError(`T3 ${tag} failed: ${message}`);
  }
  const died = causes.map(record).find((cause) => cause?._tag === "Die");
  if (died) {
    const defect = typeof died.defect === "string" ? died.defect : JSON.stringify(died.defect ?? "");
    return new T3ContractError(
      `T3 rejected ${tag} as malformed: ${redact(defect).slice(0, 500)}`,
    );
  }
  if (causes.some((cause) => record(cause)?._tag === "Interrupt")) {
    return new T3TransportError(`T3 interrupted ${tag}.`);
  }
  return new T3TransportError(`T3 RPC ${tag} returned a failure.`);
}

function rpcMessages(data: WebSocket.RawData): Array<Record<string, any>> {
  const parsed = parseValue(data);
  const messages = Array.isArray(parsed) ? parsed : [parsed];
  return messages.flatMap((message) => record(message) ? [message as Record<string, any>] : []);
}

function socketError(error: Error): Error {
  if (/\b426\b/.test(error.message)) {
    return new T3DependencyError(
      `T3 refused orchestration protocol ${T3_ORCHESTRATION_PROTOCOL}. Update the operator-managed T3 server.`,
      { cause: error },
    );
  }
  if (/\b40[13]\b/.test(error.message)) {
    return new T3AuthError("T3 rejected the WebSocket authentication ticket.", { cause: error });
  }
  return new T3TransportError(`T3 WebSocket failed: ${error.message}`, { cause: error });
}

function closeSocket(socket: WebSocket): void {
  if (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING) {
    socket.close();
  }
}

function platform(value: unknown): T3EnvironmentPlatform | undefined {
  const input = record(value);
  if (!input) return undefined;
  const os = input.os;
  const arch = input.arch;
  if ((os !== "darwin" && os !== "linux" && os !== "windows" && os !== "unknown")
    || (arch !== "arm64" && arch !== "x64" && arch !== "other")) return undefined;
  return { os, arch };
}

function capabilities(value: unknown): T3EnvironmentCapabilities {
  const input = record(value);
  return {
    repositoryIdentity: input?.repositoryIdentity === true,
    ...(typeof input?.connectionProbe === "boolean" ? { connectionProbe: input.connectionProbe } : {}),
    ...(typeof input?.threadSettlement === "boolean" ? { threadSettlement: input.threadSettlement } : {}),
    ...(typeof input?.threadSnooze === "boolean" ? { threadSnooze: input.threadSnooze } : {}),
    ...(typeof input?.threadTitleRegeneration === "boolean" ? { threadTitleRegeneration: input.threadTitleRegeneration } : {}),
    ...(input?.serverSelfUpdate === "boot-service"
      || input?.serverSelfUpdate === "respawn"
      || input?.serverSelfUpdate === "desktop-managed"
      ? { serverSelfUpdate: input.serverSelfUpdate } : {}),
    ...(typeof input?.serverSelfUpdateProgress === "boolean"
      ? { serverSelfUpdateProgress: input.serverSelfUpdateProgress } : {}),
  };
}

// Usage counts such as inputTokens, and the usage records that hold them
// (turnTokenUsage, tokenUsage), are never credentials.
function tokenCount(key: string, value: unknown): boolean {
  return (/tokens$/i.test(key) && typeof value === "number")
    || (/tokenusage$/i.test(key) && Boolean(value) && typeof value === "object");
}

function sensitiveKey(key: string): boolean {
  return /authorization|(?:auth|access|refresh|id|session|provider|subscription)?[_-]?token|api[_-]?key|secret|credential|password|passwd|cookie|subscription/i.test(key);
}

function redact(value: string): string {
  return value
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+\/-]+=*/gi, "$1 [redacted]")
    .replace(/((?:auth|access|refresh|id|session|provider|subscription)?[_-]?token|api[_-]?key|secret|credential|password|passwd|cookie)(\s*[=:]\s*|\"\s*:\s*\")([^\s,;\"}]+)/gi, "$1$2[redacted]")
    .replace(/\b(?:gh[opusr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,}|sk-[A-Za-z0-9_-]{20,})\b/g, "[redacted-token]")
    .replace(/\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g, "[redacted-jwt]")
    .replace(/([a-z][a-z0-9+.-]*:\/\/)[^\s/@:]+:[^\s/@]+@/gi, "$1[redacted]@");
}

function configuredIdleTimeout(raw: string | undefined, fallback: number): number {
  if (!raw?.trim()) return fallback;
  if (!/^\d+$/.test(raw.trim())) return fallback;
  const value = Number(raw);
  return Number.isSafeInteger(value) && value >= 0 && value <= 3_600_000
    ? value
    : fallback;
}

function waitForOpen(socket: WebSocket, signal?: AbortSignal): Promise<void> {
  if (socket.readyState === WebSocket.OPEN) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const abort = () => {
      socket.close();
      reject(new T3TransportError("T3 WebSocket connection was aborted."));
    };
    const cleanup = () => signal?.removeEventListener("abort", abort);
    socket.once("open", () => { cleanup(); resolve(); });
    socket.once("error", (error) => {
      cleanup();
      reject(socketError(error));
    });
    signal?.addEventListener("abort", abort, { once: true });
  });
}

function parseValue(value: unknown): unknown {
  try {
    return typeof value === "string"
      ? JSON.parse(value)
      : Buffer.isBuffer(value)
        ? JSON.parse(value.toString("utf8"))
        : value;
  } catch {
    return undefined;
  }
}

function parseJson(value: unknown): Record<string, any> | undefined {
  return record(parseValue(value)) as Record<string, any> | undefined;
}

function structuredFailure(value: Record<string, any> | undefined): {
  code?: string;
  detail?: string;
} {
  const nested = record(value?.failure) ?? record(value?.error);
  const cause = record(nested?.cause) ?? record(value?.cause);
  return {
    code: optionalText(nested?.code)
      ?? optionalText(cause?._tag)
      ?? optionalText(value?.code)
      ?? optionalText(value?.reason),
    detail: optionalText(nested?.detail)
      ?? optionalText(nested?.message)
      ?? optionalText(cause?.detail)
      ?? optionalText(cause?.message)
      ?? optionalText(value?.message)
      ?? (typeof value?.error === "string" ? value.error : undefined),
  };
}

function isRouteRejection(
  code: string | undefined,
  detail: string | undefined,
): boolean {
  const codeMarker = (code ?? "").toLowerCase().replace(/_/g, "-");
  if (/^(?:route|provider-model|model|runtime)-(?:unavailable|rejected)$/.test(codeMarker)) {
    return true;
  }
  const message = (detail ?? "").toLowerCase();
  return /\b(?:route|provider(?:\s+instance)?|model|runtime)\s+(?:was\s+)?(?:unavailable|rejected)\b/.test(message);
}

function record(value: unknown): Record<string, any> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, any>
    : undefined;
}

function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function optionalText(value: unknown): string | undefined {
  const result = text(value);
  return result || undefined;
}

function nonnegativeInteger(value: unknown): value is number {
  return Number.isInteger(value) && (value as number) >= 0;
}
