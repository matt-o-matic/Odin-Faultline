import type {
  DeviceEnrollmentBeginRequest,
  DeviceEnrollmentBeginResponse,
  DeviceEnrollmentBindingCancelRequest,
  DeviceEnrollmentFinalizeRequest,
  DeviceEnrollmentFinalizeResponse,
  DeviceEnrollmentProofRequest,
  DeviceEnrollmentRenewRequest,
  EnrollmentStepName,
  EnrollmentStepUpdate,
  PublicEnrollmentTransaction,
  SetupSessionResponse,
} from "@faultline/contracts";

export interface SetupBrokerClientOptions {
  baseUrl: string;
  fetch?: typeof fetch;
}

export class SetupBrokerClient {
  private readonly fetcher: typeof fetch;
  private setupToken?: string;

  constructor(private readonly options: SetupBrokerClientOptions) {
    this.fetcher = options.fetch ?? globalThis.fetch.bind(globalThis);
  }

  begin(input: DeviceEnrollmentBeginRequest): Promise<DeviceEnrollmentBeginResponse> {
    return this.request("/api/v1/device-enrollment/begin", input);
  }

  async prove(
    enrollmentTransactionId: string,
    input: DeviceEnrollmentProofRequest,
  ): Promise<SetupSessionResponse> {
    const result = await this.request<SetupSessionResponse>(
      `/api/v1/device-enrollment/${encodeURIComponent(enrollmentTransactionId)}/prove`,
      input,
    );
    this.setupToken = result.setupToken;
    return result;
  }

  async renew(
    enrollmentTransactionId: string,
    input: DeviceEnrollmentRenewRequest,
  ): Promise<SetupSessionResponse> {
    const result = await this.authorized<SetupSessionResponse>(
      `/api/v1/device-enrollment/${encodeURIComponent(enrollmentTransactionId)}/renew`,
      "POST",
      input,
    );
    this.setupToken = result.setupToken;
    return result;
  }

  updateStep(
    enrollmentTransactionId: string,
    step: EnrollmentStepName,
    input: EnrollmentStepUpdate,
  ): Promise<PublicEnrollmentTransaction> {
    return this.authorized(
      `/api/v1/device-enrollment/${encodeURIComponent(enrollmentTransactionId)}/steps/${encodeURIComponent(step)}`,
      "PUT",
      input,
    );
  }

  finalize(
    enrollmentTransactionId: string,
    input: DeviceEnrollmentFinalizeRequest,
  ): Promise<DeviceEnrollmentFinalizeResponse> {
    return this.authorized(
      `/api/v1/device-enrollment/${encodeURIComponent(enrollmentTransactionId)}/finalize`,
      "POST",
      input,
    );
  }

  cancel(
    enrollmentTransactionId: string,
    reason?: string,
  ): Promise<PublicEnrollmentTransaction> {
    return this.authorized(
      `/api/v1/device-enrollment/${encodeURIComponent(enrollmentTransactionId)}/cancel`,
      "POST",
      { reason },
    );
  }

  cancelWithBinding(
    enrollmentTransactionId: string,
    input: DeviceEnrollmentBindingCancelRequest,
  ): Promise<PublicEnrollmentTransaction> {
    return this.request(
      `/api/v1/device-enrollment/${encodeURIComponent(enrollmentTransactionId)}/binding-cancel`,
      input,
    );
  }

  restoreSetupToken(token: string): void {
    if (!/^setup_[A-Za-z0-9_-]+$/.test(token)) throw new Error("Invalid setup token format.");
    this.setupToken = token;
  }

  private authorized<T>(path: string, method: string, body: unknown): Promise<T> {
    if (!this.setupToken) throw new Error("No setup-scoped session is active.");
    return this.request(path, body, method, this.setupToken);
  }

  private async request<T>(
    path: string,
    body: unknown,
    method = "POST",
    token?: string,
  ): Promise<T> {
    const headers = new Headers({ "content-type": "application/json" });
    if (token) headers.set("authorization", `Bearer ${token}`);
    const response = await this.fetcher(
      new URL(path, normalizedBase(this.options.baseUrl)),
      { method, headers, body: JSON.stringify(body) },
    );
    if (!response.ok) {
      const problem = await response.json().catch(() => ({})) as { error?: string };
      throw new Error(problem.error ?? `Setup request failed (${response.status})`);
    }
    return response.json() as Promise<T>;
  }
}

function normalizedBase(baseUrl: string): string {
  if (!baseUrl) throw new Error("A broker base URL is required for setup.");
  return baseUrl.endsWith("/") ? baseUrl : `${baseUrl}/`;
}
