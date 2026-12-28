import { constants } from "node:fs";
import { access, statfs } from "node:fs/promises";
import {
  redactCredentials,
  type LocalDiagnosticResult,
} from "@faultline/contracts";
import type { PlatformCryptoProvider } from "@faultline/platform-crypto";

export interface ServiceHealthProbe {
  id: string;
  probe(): Promise<{ healthy: boolean; detail: string }>;
}

export interface ManagedPathProbe {
  id: string;
  path: string;
  access: "read" | "read-write";
  checkDisk?: boolean;
}

export interface LocalCapabilityProbe {
  id: string;
  state: "ready" | "unavailable" | "not_configured";
  detail?: string;
}

export interface LocalDoctorOptions {
  brokerOrigin: string;
  requiredPaths: Array<string | ManagedPathProbe>;
  minimumFreeBytes?: number;
  services: ServiceHealthProbe[];
  capabilities?: LocalCapabilityProbe[];
  crypto: PlatformCryptoProvider;
  fetch?: typeof fetch;
}

export class LocalDoctor {
  private readonly fetcher: typeof fetch;

  constructor(private readonly options: LocalDoctorOptions) {
    this.fetcher = options.fetch ?? globalThis.fetch.bind(globalThis);
  }

  async run(): Promise<LocalDiagnosticResult[]> {
    const results = await Promise.all([
      this.platformCrypto(),
      this.broker(),
      this.filesystem(),
      ...this.options.services.map((service) => this.service(service)),
      ...(this.options.capabilities ?? []).map((capability) =>
        this.capability(capability)),
    ]);
    return results.flat();
  }

  private async platformCrypto(): Promise<LocalDiagnosticResult> {
    try {
      const capability = await this.options.crypto.probe();
      return {
        id: "device-identity",
        state: capability.hardwareBacked ? "pass" : "warning",
        summary: capability.hardwareBacked
          ? "Hardware-backed Device identity is available."
          : "Device identity is using reduced assurance.",
        detail: capability.detail,
        repairable: false,
      };
    } catch (error) {
      return failure("device-identity", "Device identity provider is unavailable.", error, false);
    }
  }

  private async broker(): Promise<LocalDiagnosticResult> {
    try {
      const origin = new URL(this.options.brokerOrigin);
      if (origin.protocol !== "https:" && !["localhost", "127.0.0.1"].includes(origin.hostname)) {
        throw new Error("Broker origin is not HTTPS.");
      }
      const response = await this.fetcher(new URL("/health", origin), {
        redirect: "error",
        signal: AbortSignal.timeout(10_000),
      });
      if (!response.ok) throw new Error(`Broker health returned HTTP ${response.status}.`);
      return { id: "broker", state: "pass", summary: "Broker is reachable with operating-system TLS validation.", repairable: false };
    } catch (error) {
      return failure("broker", "Broker connectivity failed.", error, false);
    }
  }

  private async filesystem(): Promise<LocalDiagnosticResult[]> {
    const results: LocalDiagnosticResult[] = [];
    const minimum = this.options.minimumFreeBytes ?? 1024 * 1024 * 1024;
    for (const [index, input] of this.options.requiredPaths.entries()) {
      const probe = typeof input === "string"
        ? {
            id: String(index + 1),
            path: input,
            access: "read-write" as const,
            checkDisk: true,
          }
        : input;
      try {
        await access(
          probe.path,
          constants.R_OK
            | (probe.access === "read-write" ? constants.W_OK : 0),
        );
        const free = probe.checkDisk === false
          ? undefined
          : await statfs(probe.path).then(
            (stats) => Number(stats.bavail) * Number(stats.bsize),
          );
        const low = free !== undefined && free < minimum;
        results.push({
          id: `filesystem-${probe.id}`,
          state: low ? "warning" : "pass",
          summary: low
            ? "Managed path is low on free space."
            : `Managed path has the required ${probe.access} access.`,
          detail: free === undefined
            ? undefined
            : `${Math.max(0, free)} bytes available.`,
          repairable: low,
        });
      } catch (error) {
        results.push(failure(
          `filesystem-${probe.id}`,
          `Managed path does not have required ${probe.access} access.`,
          error,
          true,
        ));
      }
    }
    return results;
  }

  private async service(service: ServiceHealthProbe): Promise<LocalDiagnosticResult> {
    try {
      const result = await service.probe();
      return {
        id: `service-${service.id}`,
        state: result.healthy ? "pass" : "fail",
        summary: result.healthy ? `${service.id} is healthy.` : `${service.id} is unhealthy.`,
        detail: result.detail,
        repairable: !result.healthy,
      };
    } catch (error) {
      return failure(`service-${service.id}`, `${service.id} health probe failed.`, error, true);
    }
  }

  private capability(
    capability: LocalCapabilityProbe,
  ): LocalDiagnosticResult {
    return {
      id: `capability-${capability.id}`,
      state: capability.state === "ready"
        ? "pass"
        : capability.state === "not_configured"
          ? "warning"
          : "fail",
      summary: capability.state === "ready"
        ? `${capability.id} is ready.`
        : capability.state === "not_configured"
          ? `${capability.id} is not configured.`
          : `${capability.id} is unavailable.`,
      detail: capability.detail
        ? safeDiagnosticDetail(capability.detail)
        : undefined,
      repairable: capability.state !== "ready",
    };
  }
}

function failure(
  id: string,
  summary: string,
  error: unknown,
  repairable: boolean,
): LocalDiagnosticResult {
  return {
    id,
    state: "fail",
    summary,
    detail: error instanceof Error
      ? safeDiagnosticDetail(error.message)
      : "Unknown failure.",
    repairable,
  };
}

export function safeDiagnosticDetail(value: string): string {
  const withoutUrlCredentials = value.replace(
    /\b(https?:\/\/)([^/\s:@]+):([^/\s@]+)@/gi,
    "$1[redacted]@",
  );
  return redactCredentials(withoutUrlCredentials)
    .replace(/[\0\r]/g, "")
    .slice(0, 2_000);
}
