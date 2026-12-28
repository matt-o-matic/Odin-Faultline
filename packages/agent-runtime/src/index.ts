import { generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { readFile } from "node:fs/promises";
import { arch, hostname, platform, release } from "node:os";
import { dirname, resolve } from "node:path";
import {
  createPlatformCrypto,
  type KeyDescriptor,
  type PlatformCryptoProvider,
} from "@faultline/platform-crypto";
import {
  AGENT_TRANSPORT_VERSION,
  AgentInventorySchema,
  CONTRACT_VERSION,
  SUPPORTED_CONTRACT_VERSIONS,
  CommandRecordSchema,
  CommandTypeSchema,
  EnrollmentResponseSchema,
  agentTokenProof,
  agentDeviceKeyRotationProof,
  redactCredentials,
  type AgentCapability,
  type AgentInventory,
  type AgentObservedState,
  type AgentPlatform,
  type AgentType,
  type CommandRecord,
  type CommandOutcomeCode,
  type CommandState,
} from "@faultline/contracts";
import WebSocket from "ws";
import { PlatformCredentialStore, type DeviceCredentialStore, type ProtectedDeviceSecret } from "./credential-store.js";
import { writeIdentity } from "./identity-storage.js";
import { acceptPendingPlatformKey, PendingPlatformKeyRejected, rotatePlatformKey, signingKeyReference, validatePendingSigningKey, type PendingPlatformSigningKey, type PlatformSigningKey } from "./platform-key-rotation.js";

export { validateDesiredState, type DesiredStateValidation } from "./desired-state.js";
export { enableEndpointHardware } from "./hardware-upgrade-command.js";
export { PlatformCredentialStore, type DeviceCredentialStore, type ProtectedDeviceSecret } from "./credential-store.js";
export { AgentUpdater, compareAgentVersions, readSupervisorUpdateStatus, type AgentUpdaterOptions, type PendingAgentUpdate, type SupervisorUpdateStatus, type UpdateResult } from "./updater.js";
export { AgentDiagnosticRecorder, safeAgentFailure, type AgentDiagnosticLogger } from "./diagnostics.js";

interface LegacyPersistedDeviceIdentity {
  version: 3;
  agent: AgentInventory;
  privateKey: ProtectedDeviceSecret;
  keyCreatedAt: string;
  completedCommands: Array<{ commandId: string; state: TerminalCommandState; message?: string; outcomeCode?: CommandOutcomeCode; result?: Record<string, unknown>; completedAt: string }>;
  pendingCommands: CommandRecord[];
  quarantinedPendingCommands?: QuarantinedPendingCommand[];
}

interface PlatformPersistedDeviceIdentity {
  version: 4;
  agent: AgentInventory;
  signingKey: PlatformSigningKey;
  pendingSigningKey?: PendingPlatformSigningKey;
  keyCreatedAt: string;
  completedCommands: LegacyPersistedDeviceIdentity["completedCommands"];
  pendingCommands: CommandRecord[];
  quarantinedPendingCommands?: QuarantinedPendingCommand[];
}

interface QuarantinedPendingCommand {
  quarantinedAt: string;
  reason: string;
  command: unknown;
}

type PersistedDeviceIdentity = LegacyPersistedDeviceIdentity | PlatformPersistedDeviceIdentity;

type TerminalCommandState = Extract<CommandState, "succeeded" | "failed" | "cancelled" | "rejected">;

export interface CommandExecutionResult {
  state: TerminalCommandState;
  message?: string;
  outcomeCode?: CommandOutcomeCode;
  result?: Record<string, unknown>;
  /** The handler completed through a broker endpoint that atomically wrote the
   * terminal command state and revoked this endpoint's credential. */
  brokerFinalized?: boolean;
}

export type CommandHandler = (command: CommandRecord) => Promise<CommandExecutionResult>;

export interface AgentTransportEvent {
  event: string;
  payload: Record<string, unknown>;
}

export interface AgentRuntimeOptions {
  brokerUrl: string;
  agentType: AgentType;
  displayName?: string;
  capabilities: AgentCapability[];
  identityPath: string;
  enrollmentToken?: string;
  fetch?: typeof fetch;
  credentialStore?: DeviceCredentialStore;
  platformCrypto?: PlatformCryptoProvider;
  platformCryptoRoot?: string;
  platformCryptoNativeBindingPath?: string;
  sessionAuthorityTimeoutMs?: number;
  /**
   * Reconciles endpoint-owned state after authentication and before the
   * runtime opens a command transport. It runs for every reconnect and must
   * therefore be safe to repeat.
   */
  onSessionReady?: () => Promise<void>;
}

export interface AgentConnectionStatus {
  state: "disconnected" | "authenticating" | "reconciling" | "connecting" | "connected" | "reconnecting" | "stopped";
  transport?: "websocket";
  since: string;
  reconnects: number;
  lastError?: string;
}

export class AgentRuntime {
  private identity?: PersistedDeviceIdentity;
  private access?: { token: string; expiresAt: string };
  private accessPromise?: Promise<string>;
  private keyRotation: Promise<void> = Promise.resolve();
  private readonly fetcher: typeof fetch;
  private readonly requestController = new AbortController();
  private readonly credentialStore: DeviceCredentialStore;
  private platformCrypto?: PlatformCryptoProvider;
  private stopped = false;
  private activeSocket?: WebSocket;
  private activeSessionId?: string;
  private readonly activeCommandIds = new Set<string>();
  private readonly transportEventListeners = new Set<
    (event: AgentTransportEvent) => void
  >();
  private connection: AgentConnectionStatus = { state: "disconnected", since: new Date().toISOString(), reconnects: 0 };

  constructor(private readonly options: AgentRuntimeOptions) {
    const broker = new URL(options.brokerUrl);
    if (broker.protocol !== "https:" && !["127.0.0.1", "localhost"].includes(broker.hostname)) {
      throw new Error("Agent broker connections require HTTPS outside localhost.");
    }
    this.fetcher = options.fetch ?? fetch;
    this.credentialStore = options.credentialStore ?? new PlatformCredentialStore();
    this.platformCrypto = options.platformCrypto;
  }

  async initialize(): Promise<AgentInventory> {
    this.identity = await readIdentity(this.options.identityPath, this.credentialStore);
    if (!this.identity) this.identity = await this.enroll();
    const capabilities = [...this.options.capabilities].sort(
      (left, right) =>
        left.id.localeCompare(right.id) || left.version - right.version,
    );
    if (JSON.stringify(this.identity.agent.capabilities)
      !== JSON.stringify(capabilities)) {
      this.identity.agent = AgentInventorySchema.parse({
        ...this.identity.agent,
        capabilities,
      });
      await writeIdentity(this.options.identityPath, this.identity);
    }
    if (this.identity.version === 4 && !this.platformCrypto) {
      const macos = process.platform === "darwin";
      this.platformCrypto = await createPlatformCrypto({
        dataRoot: this.options.platformCryptoRoot
          ?? resolve(dirname(this.options.identityPath), "platform-crypto"),
        nativeBindingPath: this.options.platformCryptoNativeBindingPath,
        machineScope: macos && this.options.agentType === "monitor",
        macosTrustedApplications: macos ? [resolve(process.execPath)] : undefined,
      });
    }
    return this.identity.agent;
  }

  inventory(): AgentInventory | undefined {
    return this.identity?.agent;
  }

  connectionState(): AgentConnectionStatus { return { ...this.connection }; }

  onTransportEvent(listener: (event: AgentTransportEvent) => void): () => void {
    this.transportEventListeners.add(listener);
    return () => this.transportEventListeners.delete(listener);
  }

  credentialProtection(): NonNullable<AgentObservedState["credentialProtection"]> {
    const identity = this.requireIdentity();
    if (identity.version === 4) {
      const kind = identity.signingKey.assuranceProvider === "windows_tpm"
        ? "windows-tpm"
        : identity.signingKey.assuranceProvider === "linux_tpm"
          ? "linux-tpm"
          : identity.signingKey.assuranceProvider === "macos_secure_enclave"
            ? "macos-secure-enclave"
            : identity.signingKey.assuranceProvider === "windows_dpapi"
              ? "windows-dpapi"
              : identity.signingKey.assuranceProvider === "macos_keychain"
                ? "macos-keychain"
                : "restricted-file";
      return {
        kind,
        degraded: !identity.signingKey.hardwareBacked,
        detail: identity.signingKey.hardwareBacked
          ? `The endpoint signing key is hardware-backed by ${identity.signingKey.assuranceProvider}.`
          : `The endpoint signing key uses reduced-assurance ${identity.signingKey.assuranceProvider} protection.`,
      };
    }
    const protectedKey = identity.privateKey;
    const kind = protectedKey.kind;
    return {
      kind,
      degraded: kind === "restricted-file",
      detail: kind === "restricted-file"
        ? "The platform credential service was unavailable; the device key is protected only by the restricted identity file."
        : kind === "windows-dpapi"
          ? `The device key is protected by Windows DPAPI (${protectedKey.scope ?? "CurrentUser"}).`
          : `The device key is protected by ${kind}.`,
    };
  }

  stop(): void {
    this.stopped = true;
    this.requestController.abort(new Error("Agent runtime stopped."));
    this.transition("stopped");
    this.activeSocket?.close(1000, "Agent stopping");
  }

  async authenticatedFetch(path: string, init: RequestInit = {}): Promise<Response> {
    const token = await this.ensureAccessToken();
    const headers = this.agentHeaders(init.headers, token);
    const response = await this.brokerFetch(new URL(path, this.options.brokerUrl), {
      ...init,
      headers,
    });
    if (response.status !== 401) return response;
    this.access = undefined;
    const refreshed = await this.ensureAccessToken();
    return this.brokerFetch(new URL(path, this.options.brokerUrl), {
      ...init,
      headers: this.agentHeaders(init.headers, refreshed),
    });
  }

  private brokerFetch(input: URL, init: RequestInit): Promise<Response> {
    return this.fetcher(input, {
      ...init,
      signal: init.signal
        ? AbortSignal.any([init.signal, this.requestController.signal])
        : this.requestController.signal,
    });
  }

  async run(handler: CommandHandler, onError: (error: unknown) => void = () => undefined): Promise<void> {
    let backoff = 1_000;
    while (!this.stopped) {
      try {
        await this.rotateDeviceKeyIfDue().catch(onError);
        this.transition("reconciling", this.connection.transport);
        await this.options.onSessionReady?.();
        await this.runWebSocketSession(handler);
        backoff = 1_000;
      } catch (error) {
        onError(error);
        if (this.stopped) break;
        this.transition("reconnecting", "websocket", error, true);
        await delay(withJitter(backoff));
        backoff = Math.min(backoff * 2, 60_000);
      }
    }
  }

  private async runWebSocketSession(handler: CommandHandler): Promise<void> {
    this.transition("connecting", "websocket");
    const sessionId = this.beginSession();
    try {
      const token = await this.ensureAccessToken();
      const url = new URL(
        "/api/agent/socket",
        this.options.brokerUrl,
      );
      url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
      const socket = new WebSocket(url, {
        headers: Object.fromEntries(
          this.agentHeaders(undefined, token).entries(),
        ),
        handshakeTimeout: 10_000,
      });
      this.activeSocket = socket;
      await new Promise<void>((resolveSession, rejectSession) => {
        let opened = false;
        let authoritative = false;
        let settled = false;
        let failure: unknown;
        let execution = Promise.resolve();
        const authorityTimeout = setTimeout(() => {
          if (authoritative || settled) return;
          failure = new Error(
            "Agent WebSocket session authority confirmation timed out.",
          );
          socket.terminate();
        }, this.options.sessionAuthorityTimeoutMs ?? 15_000);
        authorityTimeout.unref();
        const heartbeat = setInterval(() => {
          if (socket.readyState === WebSocket.OPEN) {
            socket.send(JSON.stringify({
              type: "heartbeat",
              activeCommands: [...this.activeCommandIds],
            }));
          }
        }, 15_000);
        const keyRotation = setInterval(() => {
          void this.rotateDeviceKeyIfDue().catch((error) => {
            failure = error;
            socket.close(1011, "Device-key rotation failed");
          });
        }, 60 * 60_000);
        keyRotation.unref();
        const finish = (error?: unknown) => {
          if (settled) return;
          settled = true;
          clearTimeout(authorityTimeout);
          clearInterval(heartbeat);
          clearInterval(keyRotation);
          if (this.activeSocket === socket) {
            this.activeSocket = undefined;
          }
          const reason = error ?? failure ?? (!this.stopped
            ? new Error(
              authoritative
                ? "Agent WebSocket disconnected."
                : opened
                  ? "Agent WebSocket closed before session authority was confirmed."
                  : "Agent WebSocket closed before connecting.",
            )
            : undefined);
          void execution.finally(() =>
            reason ? rejectSession(reason) : resolveSession());
        };
        socket.on("open", () => {
          opened = true;
        });
        socket.on("message", (data) => {
          try {
            const message = JSON.parse(data.toString()) as {
              type?: unknown;
              command?: unknown;
              sessionId?: unknown;
              event?: unknown;
              payload?: unknown;
            };
            if (message.type === "connected") {
              if (message.sessionId !== sessionId) {
                throw new Error(
                  "Broker confirmed a different agent session.",
                );
              }
              authoritative = true;
              clearTimeout(authorityTimeout);
              this.transition("connected", "websocket");
              execution = execution
                .then(() => this.drainPendingCommands(handler))
                .catch((error) => {
                  failure = error;
                  socket.close(
                    1011,
                    "Persisted command execution reporting failed",
                  );
                });
              return;
            }
            if (message.type === "event") {
              if (!authoritative) {
                throw new Error(
                  "Broker delivered an event before session authority was confirmed.",
                );
              }
              if (
                typeof message.event !== "string"
                || message.event.length < 1
                || message.event.length > 160
                || !message.payload
                || typeof message.payload !== "object"
                || Array.isArray(message.payload)
              ) throw new Error("Broker delivered an invalid transport event.");
              const event = {
                event: message.event,
                payload: message.payload as Record<string, unknown>,
              };
              for (const listener of this.transportEventListeners) listener(event);
              return;
            }
            if (message.type !== "command") return;
            if (!authoritative) {
              throw new Error(
                "Broker delivered work before session authority was confirmed.",
              );
            }
            const parsedCommand = CommandRecordSchema.safeParse(
              message.command,
            );
            if (!parsedCommand.success) {
              const unknown = unknownCommandIdentity(message.command);
              if (!unknown) {
                throw new Error("Broker delivered an invalid command.");
              }
              execution = execution
                .then(() => this.updateCommand(
                  unknown.commandId,
                  "rejected",
                  `Agent does not support command type ${unknown.type}.`,
                  undefined,
                  "capability",
                ))
                .then(() => undefined)
                .catch((error) => {
                  failure = error;
                  socket.close(
                    1011,
                    "Command rejection reporting failed",
                  );
                });
              return;
            }
            const command = parsedCommand.data;
            execution = execution
              .then(() => this.enqueueCommand(command))
              .then(() => this.drainPendingCommands(handler))
              .catch((error) => {
                failure = error;
                socket.close(
                  1011,
                  "Command execution reporting failed",
                );
              });
          } catch (error) {
            failure = error;
            socket.close(1003, "Invalid broker message");
          }
        });
        socket.on("unexpected-response", (_request, response) => {
          failure = new Error(
            `Agent WebSocket upgrade failed (${response.statusCode}).`,
          );
        });
        socket.on("error", (error) => {
          failure ??= error;
        });
        socket.on("close", () => finish());
      });
    } finally {
      this.clearSession(sessionId);
    }
  }

  async reportObservedState(state: Omit<AgentObservedState, "organizationId" | "agentId" | "observedAt">): Promise<void> {
    const agent = this.requireIdentity().agent;
    const response = await this.authenticatedFetch("/api/agent/observed-state", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ...state, capabilities: agent.capabilities, activeCommands: [...new Set([...state.activeCommands, ...this.activeCommandIds])], credentialProtection: state.credentialProtection ?? this.credentialProtection(), organizationId: agent.organizationId, agentId: agent.id, observedAt: new Date().toISOString() }),
    });
    if (!response.ok) throw new Error(`Broker rejected observed state (${response.status}).`);
  }

  private async execute(command: CommandRecord, handler: CommandHandler): Promise<void> {
    const rejection = commandRejection(command, this.requireIdentity().agent);
    if (rejection) {
      await this.updateCommand(
        command.envelope.commandId,
        "rejected",
        rejection,
        undefined,
        "agent-rejected",
      );
      return;
    }
    const prior = this.requireIdentity().completedCommands.find((entry) => entry.commandId === command.envelope.commandId);
    if (prior) {
      await this.updateCommand(
        command.envelope.commandId,
        prior.state,
        prior.message,
        prior.result,
        prior.outcomeCode,
      );
      return;
    }
    if (!await this.updateCommand(command.envelope.commandId, "acknowledged")) {
      return;
    }
    if (!await this.updateCommand(command.envelope.commandId, "running")) {
      return;
    }
    this.activeCommandIds.add(command.envelope.commandId);
    let result: CommandExecutionResult;
    try {
      result = await handler(command);
    } catch (error) {
      result = {
        state: "failed",
        message: error instanceof Error
          ? redactCredentials(error.message).slice(0, 2_000)
          : "Command execution failed.",
        outcomeCode: "execution-failed",
      };
    }
    try {
      await this.rememberCompletion(command.envelope.commandId, result);
      if (!result.brokerFinalized) {
        await this.updateCommand(
          command.envelope.commandId,
          result.state,
          result.message,
          result.result,
          result.outcomeCode ?? (
            result.state === "failed" ? "execution-failed" : undefined
          ),
        );
      }
    } finally {
      this.activeCommandIds.delete(command.envelope.commandId);
    }
  }

  private async updateCommand(
    commandId: string,
    state: CommandState,
    message?: string,
    result?: Record<string, unknown>,
    outcomeCode?: CommandOutcomeCode,
  ): Promise<boolean> {
    const response = await this.authenticatedFetch(`/api/agent/commands/${encodeURIComponent(commandId)}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ state, message, result, outcomeCode }),
    });
    if (response.status === 204 || response.status === 404) return false;
    if (!response.ok) throw new Error(`Broker rejected command state ${state} (${response.status}).`);
    return true;
  }

  private async enroll(): Promise<PersistedDeviceIdentity> {
    if (!this.options.enrollmentToken) throw new Error("This agent is not enrolled. Supply a tenant-issued FAULTLINE_ENROLLMENT_TOKEN once.");
    const { publicKey, privateKey } = generateKeyPairSync("ed25519");
    const response = await this.brokerFetch(new URL("/api/agent-enrollment", this.options.brokerUrl), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        enrollmentToken: this.options.enrollmentToken,
        displayName: this.options.displayName ?? `${this.options.agentType === "developer" ? "Developer station" : "Monitor"} · ${hostname()}`,
        publicKeyJwk: publicKey.export({ format: "jwk" }),
        platform: currentPlatform(),
        capabilities: this.options.capabilities,
        supportedContractVersions: [...SUPPORTED_CONTRACT_VERSIONS],
      }),
    });
    if (!response.ok) throw new Error(`Agent enrollment failed (${response.status}).`);
    const enrolled = EnrollmentResponseSchema.parse(await response.json());
    const privateKeyJwk = JSON.stringify(privateKey.export({ format: "jwk" }));
    const identity: PersistedDeviceIdentity = {
      version: 3,
      agent: enrolled.agent,
      privateKey: await this.credentialStore.protect(enrolled.agent.id, privateKeyJwk),
      keyCreatedAt: new Date().toISOString(),
      completedCommands: [],
      pendingCommands: [],
    };
    await writeIdentity(this.options.identityPath, identity);
    return identity;
  }

  async rotateDeviceKeyIfDue(maximumAgeDays = 90): Promise<boolean> {
    return this.serializeKeyRotation(() => this.rotateDeviceKeyIfDueInternal(maximumAgeDays));
  }

  async upgradeHardwareKey(): Promise<boolean> {
    return this.serializeKeyRotation(async () => {
      const identity = this.requireIdentity();
      if (identity.version !== 4) throw new Error("Hardware key upgrade requires a provisioned platform identity.");
      const resumed = identity.pendingSigningKey ? await this.rotatePlatformIdentity(identity) : false;
      if (identity.signingKey.hardwareBacked) return resumed;
      const capability = await this.requiredPlatformCrypto().probe();
      if (!capability.available || !capability.hardwareBacked) throw new Error("Hardware-backed endpoint keys are unavailable.");
      return this.rotatePlatformIdentity(identity, true);
    });
  }

  private serializeKeyRotation(operation: () => Promise<boolean>): Promise<boolean> {
    const pending = this.keyRotation.then(operation);
    this.keyRotation = pending.then(() => undefined, () => undefined);
    return pending;
  }

  private async rotateDeviceKeyIfDueInternal(maximumAgeDays: number): Promise<boolean> {
    const identity = this.requireIdentity();
    if (!(identity.version === 4 && identity.pendingSigningKey)
      && Date.now() - new Date(identity.keyCreatedAt).getTime() < maximumAgeDays * 86_400_000) return false;
    if (identity.version === 4) return this.rotatePlatformIdentity(identity);
    const { publicKey, privateKey } = generateKeyPairSync("ed25519");
    const newPublicKeyJwk = publicKey.export({ format: "jwk" });
    const timestamp = new Date().toISOString();
    const nonce = randomBytes(24).toString("base64url");
    const newKeySignature = sign(
      null,
      Buffer.from(agentDeviceKeyRotationProof(
        identity.agent.id,
        timestamp,
        nonce,
        newPublicKeyJwk as Record<string, unknown>,
        identity.agent.negotiatedContractVersion ?? CONTRACT_VERSION,
      )),
      privateKey,
    ).toString("base64url");
    const response = await this.authenticatedFetch("/api/agent/device-key", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        agentId: identity.agent.id,
        contractVersion: identity.agent.negotiatedContractVersion
          ?? CONTRACT_VERSION,
        timestamp,
        nonce,
        newPublicKeyJwk,
        newKeySignature,
      }),
    });
    if (!response.ok) throw new Error(`Agent device-key rotation failed (${response.status}).`);
    identity.privateKey = await this.credentialStore.protect(identity.agent.id, JSON.stringify(privateKey.export({ format: "jwk" })));
    identity.keyCreatedAt = new Date().toISOString();
    this.access = undefined;
    await writeIdentity(this.options.identityPath, identity);
    return true;
  }

  private async ensureAccessToken(): Promise<string> {
    if (this.access && new Date(this.access.expiresAt).getTime() - Date.now() > 5 * 60_000) return this.access.token;
    if (this.accessPromise) return this.accessPromise;
    const pending = this.requestAccessToken();
    this.accessPromise = pending;
    try {
      return await pending;
    } finally {
      if (this.accessPromise === pending) this.accessPromise = undefined;
    }
  }

  private async requestAccessToken(pendingKeyId?: string): Promise<string> {
    const identity = this.requireIdentity();
    if (identity.version === 4 && identity.pendingSigningKey && !pendingKeyId) {
      try { return await this.requestAccessToken(identity.pendingSigningKey.signingKey.keyId); }
      catch (error) { if (!(error instanceof PendingPlatformKeyRejected)) throw error; }
    }
    this.transition("authenticating", this.connection.transport);
    const timestamp = new Date().toISOString();
    const nonce = randomBytes(24).toString("base64url");
    const proofVersion = identity.agent.negotiatedContractVersion
      ?? CONTRACT_VERSION;
    const proof = agentTokenProof(
      identity.agent.id,
      timestamp,
      nonce,
      proofVersion,
    );
    const signed = identity.version === 4
      ? await this.requiredPlatformCrypto().sign(pendingKeyId ?? identity.signingKey.keyId, proof)
      : {
          algorithm: "EdDSA" as const,
          keyId: undefined,
          signature: sign(
            null,
            Buffer.from(proof),
            { key: JSON.parse(await this.credentialStore.reveal(identity.privateKey)) as JsonWebKey, format: "jwk" },
          ).toString("base64url"),
        };
    const response = await this.brokerFetch(new URL("/api/agent-tokens", this.options.brokerUrl), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        agentId: identity.agent.id,
        transportVersion: AGENT_TRANSPORT_VERSION,
        contractVersion: proofVersion,
        supportedContractVersions: [...SUPPORTED_CONTRACT_VERSIONS],
        timestamp,
        nonce,
        signature: signed.signature,
        algorithm: signed.algorithm,
        keyId: identity.version === 4 ? pendingKeyId ?? identity.signingKey.keyId : undefined,
      }),
    });
    if (!response.ok && pendingKeyId && [400, 401, 403].includes(response.status)) {
      throw new PendingPlatformKeyRejected("The pending endpoint key has not been accepted.");
    }
    if (!response.ok) throw new Error(response.status === 401
      ? "Agent is awaiting activation or its identity has been revoked."
      : `Agent access-token request failed (${response.status}).`);
    const body = await response.json() as {
      accessToken?: unknown;
      expiresAt?: unknown;
      negotiatedContractVersion?: unknown;
      currentKeyId?: unknown;
    };
    if (
      typeof body.accessToken !== "string"
      || typeof body.expiresAt !== "string"
      || typeof body.negotiatedContractVersion !== "number"
    ) throw new Error("Broker returned an invalid agent access token.");
    if (pendingKeyId && typeof body.currentKeyId !== "string") {
      throw new Error("The Hub cannot confirm the current endpoint key. Update the Hub before recovering this key rotation.");
    }
    if (pendingKeyId && body.currentKeyId !== pendingKeyId) {
      throw new Error("The pending endpoint key is no longer the Hub's current key. Rotation recovery requires attention.");
    }
    identity.agent.negotiatedContractVersion = body.negotiatedContractVersion;
    if (identity.version === 4 && identity.pendingSigningKey?.signingKey.keyId === pendingKeyId) {
      await acceptPendingPlatformKey(identity, this.requiredPlatformCrypto(), () => writeIdentity(this.options.identityPath, identity));
    }
    await writeIdentity(this.options.identityPath, identity);
    this.access = { token: body.accessToken, expiresAt: body.expiresAt };
    return this.access.token;
  }

  private async rememberCompletion(commandId: string, result: CommandExecutionResult): Promise<void> {
    const identity = this.requireIdentity();
    identity.completedCommands = identity.completedCommands.filter((entry) => entry.commandId !== commandId);
    identity.completedCommands.push({
      commandId,
      state: result.state,
      message: result.message,
      outcomeCode: result.outcomeCode,
      result: result.result,
      completedAt: new Date().toISOString(),
    });
    identity.completedCommands = identity.completedCommands.slice(-1_000);
    await writeIdentity(this.options.identityPath, identity);
  }

  private async enqueueCommand(command: CommandRecord): Promise<void> {
    const identity = this.requireIdentity();
    identity.pendingCommands = identity.pendingCommands.filter(
      (candidate) =>
        candidate.envelope.commandId !== command.envelope.commandId,
    );
    identity.pendingCommands.push(command);
    await writeIdentity(this.options.identityPath, identity);
  }

  private async drainPendingCommands(handler: CommandHandler): Promise<void> {
    const identity = this.requireIdentity();
    while (identity.pendingCommands.length) {
      const command = identity.pendingCommands[0]!;
      await this.execute(command, handler);
      identity.pendingCommands.shift();
      await writeIdentity(this.options.identityPath, identity);
    }
  }

  private beginSession(): string {
    const sessionId = `ses_${randomBytes(24).toString("base64url")}`;
    this.activeSessionId = sessionId;
    return sessionId;
  }

  private clearSession(sessionId: string): void {
    if (this.activeSessionId === sessionId) {
      this.activeSessionId = undefined;
    }
  }

  private agentHeaders(
    initial: HeadersInit | undefined,
    token: string,
  ): Headers {
    const headers = new Headers(initial);
    headers.set("authorization", `Bearer ${token}`);
    headers.set(
      "x-faultline-contract-version",
      String(this.requireIdentity().agent.negotiatedContractVersion
        ?? CONTRACT_VERSION),
    );
    headers.set(
      "x-faultline-agent-transport-version",
      String(AGENT_TRANSPORT_VERSION),
    );
    if (this.activeSessionId) {
      headers.set(
        "x-faultline-session-id",
        this.activeSessionId,
      );
    }
    return headers;
  }

  private async rotatePlatformIdentity(identity: PlatformPersistedDeviceIdentity, requireHardware = false): Promise<boolean> {
    const rotated = await rotatePlatformKey({
      identity, provider: this.requiredPlatformCrypto(), requireHardware,
      save: () => writeIdentity(this.options.identityPath, identity),
      authenticate: (force) => {
        if (force) this.access = undefined;
        return this.ensureAccessToken();
      },
      request: (path, init) => this.authenticatedFetch(path, init),
    });
    this.access = undefined;
    return rotated;
  }

  private requiredPlatformCrypto(): PlatformCryptoProvider {
    if (!this.platformCrypto) throw new Error("Platform key provider is unavailable.");
    return this.platformCrypto;
  }

  private requireIdentity(): PersistedDeviceIdentity {
    if (!this.identity) throw new Error("Agent runtime has not been initialized.");
    return this.identity;
  }

  private transition(state: AgentConnectionStatus["state"], transport?: AgentConnectionStatus["transport"], error?: unknown, reconnect = false): void {
    if (this.connection.state === state && this.connection.transport === transport && !error) return;
    this.connection = {
      state,
      transport,
      since: new Date().toISOString(),
      reconnects: this.connection.reconnects + (reconnect ? 1 : 0),
      lastError: error instanceof Error ? redactCredentials(error.message).slice(0, 2_000) : undefined,
    };
  }
}

export function commandRejection(command: CommandRecord, agent: AgentInventory, now = Date.now()): string | undefined {
  if (command.organizationId !== agent.organizationId || command.envelope.organizationId !== agent.organizationId) {
    return "Command belongs to a different organization.";
  }
  if (command.state !== "leased" || command.leasedBy !== agent.id) return "Command is not leased to this agent.";
  if (command.envelope.expiresAt && new Date(command.envelope.expiresAt).getTime() <= now) return "Command expired before local execution.";
  if (command.envelope.notBefore && new Date(command.envelope.notBefore).getTime() > now) return "Command is not eligible for execution yet.";
  if (command.envelope.target.kind === "agent") {
    if (command.envelope.target.agentId !== agent.id) return "Command targets a different agent.";
  } else if (command.envelope.target.kind === "device") {
    if (!agent.deviceId || command.envelope.target.deviceId !== agent.deviceId) return "Command targets a different Device.";
    if (command.envelope.target.endpointId && command.envelope.target.endpointId !== agent.id) {
      return "Command targets a different Device endpoint.";
    }
  } else {
    if (command.envelope.target.agentType && command.envelope.target.agentType !== agent.type) return "Command targets a different agent type.";
    const capabilities = new Set(agent.capabilities.map((capability) => capability.id));
    if (command.envelope.target.requiredCapabilities.some((capability) => !capabilities.has(capability))) {
      return "Command requires a capability this agent does not advertise.";
    }
  }
  return undefined;
}

export function currentPlatform(): AgentPlatform {
  const os = platform();
  return {
    os: os === "win32" ? "windows" : os === "darwin" ? "macos" : "linux",
    architecture: arch(),
    version: release(),
  };
}

async function readIdentity(path: string, credentialStore: DeviceCredentialStore): Promise<PersistedDeviceIdentity | undefined> {
  try {
    const value = JSON.parse(await readFile(path, "utf8")) as PersistedDeviceIdentity
      | { version: 2; agent: AgentInventory; privateKey: ProtectedDeviceSecret; completedCommands: LegacyPersistedDeviceIdentity["completedCommands"] }
      | { version: 1; agent: AgentInventory; privateKeyJwk: JsonWebKey; completedCommands: LegacyPersistedDeviceIdentity["completedCommands"] };
    if (value.version === 1) {
      const upgraded: LegacyPersistedDeviceIdentity = {
        version: 3,
        agent: value.agent,
        privateKey: await credentialStore.protect(value.agent.id, JSON.stringify(value.privateKeyJwk)),
        keyCreatedAt: new Date().toISOString(),
        completedCommands: value.completedCommands ?? [],
        pendingCommands: [],
      };
      await writeIdentity(path, upgraded);
      return upgraded;
    }
    if (value.version === 2) {
      const upgraded: LegacyPersistedDeviceIdentity = {
        ...value,
        version: 3,
        keyCreatedAt: new Date().toISOString(),
        pendingCommands: [],
      };
      await writeIdentity(path, upgraded);
      return upgraded;
    }
    if (value.version !== 3 && value.version !== 4) throw new Error("Unsupported device identity version.");
    value.agent = AgentInventorySchema.parse(value.agent);
    value.completedCommands ??= [];
    const pendingCommands: CommandRecord[] = [];
    const quarantined = Array.isArray(value.quarantinedPendingCommands)
      ? value.quarantinedPendingCommands.slice(-100)
      : [];
    for (const command of value.pendingCommands ?? []) {
      const parsed = CommandRecordSchema.safeParse(command);
      if (parsed.success) {
        pendingCommands.push(parsed.data);
      } else {
        quarantined.push({
          quarantinedAt: new Date().toISOString(),
          reason: parsed.error.issues[0]?.message
            ?? "Stored command is incompatible with this agent.",
          command,
        });
      }
    }
    const quarantinedAny = pendingCommands.length
      !== (value.pendingCommands ?? []).length;
    value.pendingCommands = pendingCommands;
    value.quarantinedPendingCommands = quarantined.slice(-100);
    if (value.version === 4
      && (!value.signingKey?.keyId || value.signingKey.algorithm !== "ES256")) {
      throw new Error("Invalid platform-key Device identity.");
    }
    if (value.version === 4) validatePendingSigningKey(value.pendingSigningKey);
    if (quarantinedAny) await writeIdentity(path, value);
    return value;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

function unknownCommandIdentity(
  value: unknown,
): { commandId: string; type: string } | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  const envelope = (value as { envelope?: unknown }).envelope;
  if (!envelope || typeof envelope !== "object" || Array.isArray(envelope)) {
    return undefined;
  }
  const commandId = (envelope as { commandId?: unknown }).commandId;
  const type = (envelope as { type?: unknown }).type;
  if (
    typeof commandId !== "string"
    || !/^cmd_[\w.-]+$/.test(commandId)
    || commandId.length > 160
    || typeof type !== "string"
    || type.length < 1
    || type.length > 160
    || CommandTypeSchema.safeParse(type).success
  ) {
    return undefined;
  }
  return { commandId, type };
}

export async function writeProvisionedAgentIdentity(
  path: string,
  input: {
    agent: AgentInventory;
    key: KeyDescriptor;
  },
): Promise<void> {
  const agent = AgentInventorySchema.parse(input.agent);
  if (input.key.algorithm !== "ES256") throw new Error("Provisioned endpoint key must use ES256.");
  const identity: PlatformPersistedDeviceIdentity = {
    version: 4,
    agent,
    signingKey: signingKeyReference(input.key),
    keyCreatedAt: input.key.createdAt,
    completedCommands: [],
    pendingCommands: [],
  };
  await writeIdentity(path, identity);
}

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolveDelay) => setTimeout(resolveDelay, milliseconds));
}

function withJitter(milliseconds: number): number {
  return Math.round(milliseconds * (0.8 + Math.random() * 0.4));
}
