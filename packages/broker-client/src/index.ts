import type {
  AgentInventory,
  AgentObservedState,
  ApprovalRecord,
  CommandRecord,
  DecommissionCreateRequest,
  DecommissionRequest,
  DeviceLifecycleDetail,
  DeviceRecord,
  EnrollmentTransactionList,
  IncidentListResponse,
  InvestigationJob,
  MobileDeviceRegistrationView,
  MobileInstallationId,
  MobileNotificationPreferences,
  PairingKeyCreateRequest,
  PairingKeyCreateResponse,
  PairingKeySummary,
  RepositoryDesiredState,
} from "@faultline/contracts";
import { PORTAL_CONFIGURATION_CONTRACT_VERSION } from "@faultline/contracts";

export interface BrokerClientOptions {
  baseUrl: string;
  accessToken?: () => string | undefined | Promise<string | undefined>;
  credentials?: RequestCredentials;
  onUnauthorized?: () => void;
  fetch?: typeof fetch;
}

export type BrokerSessionView =
  | { state: "setup" | "login"; method?: string }
  | {
      state: "authenticated";
      method: string;
      user: {
        displayName: string;
        organizationId: string;
        roles: string[];
      };
    };

export class BrokerRequestError extends Error {
  readonly currentRevisionId?: string;
  readonly retryAfterMilliseconds?: number;

  constructor(
    message: string,
    readonly status: number,
    body: { currentRevisionId?: string },
    retryAfter?: string | null,
  ) {
    super(message);
    this.name = "BrokerRequestError";
    this.currentRevisionId = body.currentRevisionId;
    this.retryAfterMilliseconds = retryDelay(retryAfter);
  }
}

interface ClientCrypto {
  randomUUID?: () => string;
  getRandomValues?: (values: Uint8Array) => Uint8Array;
}

export function clientUuid(
  cryptoApi: ClientCrypto | undefined = globalThis.crypto as ClientCrypto | undefined,
): string {
  if (typeof cryptoApi?.randomUUID === "function") {
    return cryptoApi.randomUUID.call(cryptoApi);
  }

  if (typeof cryptoApi?.getRandomValues === "function") {
    const bytes = new Uint8Array(16);
    cryptoApi.getRandomValues.call(cryptoApi, bytes);
    bytes[6] = (bytes[6]! & 0x0f) | 0x40;
    bytes[8] = (bytes[8]! & 0x3f) | 0x80;
    const hex = Array.from(bytes, (value) => value.toString(16).padStart(2, "0")).join("");
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
  }

  return `client-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}-${Math.random().toString(36).slice(2)}`;
}

export class BrokerClient {
  private readonly fetcher: typeof fetch;

  constructor(private readonly options: BrokerClientOptions) {
    // Chromium's Window.fetch performs a receiver check. Keeping the method as
    // an unbound callback works in Node but throws "Illegal invocation" in the
    // hosted portal and React Native WebView-style runtimes.
    this.fetcher = options.fetch ?? globalThis.fetch.bind(globalThis);
  }

  async request<T = void>(path: string, init: RequestInit = {}, allowEmpty = false): Promise<T> {
    const method = (init.method ?? "GET").toUpperCase();
    const headers = new Headers(init.headers);
    if (init.body && !headers.has("content-type")) headers.set("content-type", "application/json");
    if (!["GET", "HEAD", "OPTIONS"].includes(method) && !headers.has("idempotency-key")) headers.set("idempotency-key", idempotencyKey());
    if (!["GET", "HEAD", "OPTIONS"].includes(method)) {
      headers.set(
        "x-faultline-portal-configuration-version",
        String(PORTAL_CONFIGURATION_CONTRACT_VERSION),
      );
    }
    if (!headers.has("x-correlation-id")) headers.set("x-correlation-id", `cor_${idempotencyKey()}`);
    const accessToken = await this.options.accessToken?.();
    if (accessToken) headers.set("authorization", `Bearer ${accessToken}`);
    const response = await this.fetcher(new URL(versionedApiPath(path), normalizedBase(this.options.baseUrl)), {
      ...init,
      credentials: this.options.credentials,
      headers,
    });
    if (response.status === 401) this.options.onUnauthorized?.();
    if (!response.ok) {
      const body = await response.json().catch(() => ({})) as {
        error?: string;
        currentRevisionId?: string;
      };
      throw new BrokerRequestError(
        body.error ?? `Request failed (${response.status})`,
        response.status,
        body,
        response.headers.get("retry-after"),
      );
    }
    if (allowEmpty || response.status === 204) return undefined as T;
    return response.json() as Promise<T>;
  }

  incidents(page = 1, attention = false): Promise<IncidentListResponse> {
    return this.request(`/api/incidents?page=${page}&pageSize=50&sort=${attention ? "attention" : "newest"}${attention ? "&attention=true" : ""}`);
  }

  runs(): Promise<{ items: Array<InvestigationJob & { incident: { id: string; title: string; service: string; repository?: string; severity: string } }>; total: number }> {
    return this.request("/api/jobs?page=1&pageSize=100&sort=newest");
  }

  agents(): Promise<{ agents: AgentInventory[]; observedStates: AgentObservedState[] }> {
    return this.request("/api/agents");
  }

  commands(): Promise<CommandRecord[]> { return this.request("/api/commands"); }
  approvals(): Promise<ApprovalRecord[]> { return this.request("/api/approvals"); }
  configuration(): Promise<RepositoryDesiredState> { return this.request("/api/configuration"); }
  session(): Promise<BrokerSessionView> {
    return this.request("/api/auth/session");
  }

  mobileDevices(): Promise<MobileDeviceRegistrationView[]> {
    return this.request("/api/mobile/devices");
  }

  registerMobileDevice(
    installationId: MobileInstallationId,
    platform: "ios" | "android",
    pushToken: string,
    preferences?: MobileNotificationPreferences,
  ): Promise<MobileDeviceRegistrationView> {
    return this.request("/api/mobile/devices", {
      method: "POST",
      body: JSON.stringify({
        installationId,
        platform,
        pushToken,
        preferences,
      }),
    });
  }

  removeMobileDevice(id: string): Promise<void> {
    return this.request(
      `/api/mobile/devices/${encodeURIComponent(id)}`,
      { method: "DELETE" },
      true,
    );
  }

  devices(): Promise<Array<DeviceRecord & { endpoints: import("@faultline/contracts").DeviceEndpointRecord[] }>> {
    return this.request("/api/devices");
  }

  device(deviceId: string): Promise<DeviceRecord & { endpoints: import("@faultline/contracts").DeviceEndpointRecord[] }> {
    return this.request(`/api/devices/${encodeURIComponent(deviceId)}`);
  }

  deviceLifecycle(deviceId: string): Promise<DeviceLifecycleDetail> {
    return this.request(
      `/api/devices/${encodeURIComponent(deviceId)}/lifecycle`,
    );
  }

  renameDevice(deviceId: string, friendlyName: string): Promise<DeviceRecord> {
    return this.request(`/api/devices/${encodeURIComponent(deviceId)}`, {
      method: "PATCH",
      body: JSON.stringify({ friendlyName }),
    });
  }

  pairingKeys(): Promise<PairingKeySummary[]> {
    return this.request("/api/pairing-keys");
  }

  enrollmentTransactions(): Promise<EnrollmentTransactionList> {
    return this.request("/api/enrollment-transactions");
  }

  createPairingKey(input: PairingKeyCreateRequest): Promise<PairingKeyCreateResponse> {
    return this.request("/api/pairing-keys", { method: "POST", body: JSON.stringify(input) });
  }

  revealPairingKey(pairingKeyId: string): Promise<PairingKeyCreateResponse> {
    return this.request(`/api/pairing-keys/${encodeURIComponent(pairingKeyId)}`);
  }

  revokePairingKey(pairingKeyId: string): Promise<PairingKeySummary> {
    return this.request(`/api/pairing-keys/${encodeURIComponent(pairingKeyId)}/revoke`, { method: "POST" });
  }

  releaseEnrollment(enrollmentTransactionId: string, reason?: string) {
    return this.request(`/api/enrollment-transactions/${encodeURIComponent(enrollmentTransactionId)}/release`, {
      method: "POST",
      body: JSON.stringify({ reason }),
    });
  }

  decommissionDevice(
    deviceId: string,
    input: DecommissionCreateRequest,
  ): Promise<{ decommission: DecommissionRequest; command: CommandRecord }> {
    return this.request(`/api/devices/${encodeURIComponent(deviceId)}/decommission`, {
      method: "POST",
      body: JSON.stringify(input),
    });
  }

  cancelDecommission(
    decommissionRequestId: string,
  ): Promise<{ decommission: DecommissionRequest; command: CommandRecord }> {
    return this.request(`/api/decommission/${encodeURIComponent(decommissionRequestId)}/cancel`, { method: "POST" });
  }

  forceRemoveDevice(deviceId: string): Promise<DeviceRecord> {
    return this.request(`/api/devices/${encodeURIComponent(deviceId)}/force-remove`, { method: "POST" });
  }
}

function retryDelay(value: string | null | undefined): number | undefined {
  if (!value) return undefined;
  const seconds = Number(value);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.ceil(seconds * 1_000);
  }
  const at = Date.parse(value);
  return Number.isFinite(at) ? Math.max(0, at - Date.now()) : undefined;
}

export { SetupBrokerClient } from "./setup-client.js";

function idempotencyKey(): string {
  return clientUuid();
}

function normalizedBase(baseUrl: string): string {
  if (baseUrl) return baseUrl.endsWith("/") ? baseUrl : `${baseUrl}/`;
  if (typeof location !== "undefined") return location.origin;
  throw new Error("A broker base URL is required outside a browser.");
}

function versionedApiPath(path: string): string {
  return path.startsWith("/api/") && !path.startsWith("/api/v1/") ? `/api/v1/${path.slice("/api/".length)}` : path;
}
