export type RequestAdmissionClass =
  | "health"
  | "critical"
  | "ordinary";

export type ConnectionKind = "agent" | "realtime";

export interface AdmissionLimits {
  maximumInFlightRequests: number;
  reservedCriticalRequests: number;
  maximumAgentConnections: number;
  maximumAgentConnectionsPerTenant: number;
  maximumRealtimeConnections: number;
  maximumRealtimeConnectionsPerTenant: number;
}

export interface AdmissionLease {
  release(): void;
}

export interface AdmissionSnapshot {
  requests: {
    active: number;
    maximum: number;
    criticalReserve: number;
  };
  connections: Record<ConnectionKind, {
    active: number;
    maximum: number;
  }>;
}

const defaultLimits: AdmissionLimits = {
  maximumInFlightRequests: 512,
  reservedCriticalRequests: 64,
  maximumAgentConnections: 256,
  maximumAgentConnectionsPerTenant: 128,
  maximumRealtimeConnections: 128,
  maximumRealtimeConnectionsPerTenant: 64,
};

export class BrokerAdmissionController {
  private activeRequests = 0;
  private readonly admittedRequests = new WeakSet<object>();
  private readonly connectionCounts: Record<ConnectionKind, number> = {
    agent: 0,
    realtime: 0,
  };
  private readonly tenantConnectionCounts = new Map<string, number>();

  constructor(readonly limits: AdmissionLimits) {}

  beginRequest(
    request: object,
    admissionClass: RequestAdmissionClass,
  ): boolean {
    if (admissionClass === "health") return true;
    const ordinaryMaximum = this.limits.maximumInFlightRequests
      - this.limits.reservedCriticalRequests;
    const maximum = admissionClass === "critical"
      ? this.limits.maximumInFlightRequests
      : ordinaryMaximum;
    if (this.activeRequests >= maximum) return false;
    this.activeRequests += 1;
    this.admittedRequests.add(request);
    return true;
  }

  completeRequest(request: object): void {
    if (!this.admittedRequests.delete(request)) return;
    this.activeRequests = Math.max(0, this.activeRequests - 1);
  }

  acquireConnection(
    kind: ConnectionKind,
    organizationId: string,
  ): AdmissionLease | undefined {
    const tenantKey = `${kind}:${organizationId}`;
    const maximum = kind === "agent"
      ? this.limits.maximumAgentConnections
      : this.limits.maximumRealtimeConnections;
    const tenantMaximum = kind === "agent"
      ? this.limits.maximumAgentConnectionsPerTenant
      : this.limits.maximumRealtimeConnectionsPerTenant;
    const tenantActive = this.tenantConnectionCounts.get(tenantKey) ?? 0;
    if (
      this.connectionCounts[kind] >= maximum
      || tenantActive >= tenantMaximum
    ) return undefined;
    this.connectionCounts[kind] += 1;
    this.tenantConnectionCounts.set(tenantKey, tenantActive + 1);
    let released = false;
    return {
      release: () => {
        if (released) return;
        released = true;
        this.connectionCounts[kind] = Math.max(
          0,
          this.connectionCounts[kind] - 1,
        );
        const remaining = Math.max(
          0,
          (this.tenantConnectionCounts.get(tenantKey) ?? 1) - 1,
        );
        if (remaining) this.tenantConnectionCounts.set(tenantKey, remaining);
        else this.tenantConnectionCounts.delete(tenantKey);
      },
    };
  }

  snapshot(): AdmissionSnapshot {
    return {
      requests: {
        active: this.activeRequests,
        maximum: this.limits.maximumInFlightRequests,
        criticalReserve: this.limits.reservedCriticalRequests,
      },
      connections: {
        agent: {
          active: this.connectionCounts.agent,
          maximum: this.limits.maximumAgentConnections,
        },
        realtime: {
          active: this.connectionCounts.realtime,
          maximum: this.limits.maximumRealtimeConnections,
        },
      },
    };
  }
}

export function requestAdmissionClass(input: {
  method: string;
  url: string;
}): RequestAdmissionClass {
  const path = input.url.split("?", 1)[0] ?? input.url;
  if (path === "/health") return "health";
  if (
    path.startsWith("/api/auth/")
    || path === "/api/agent/socket"
    || path === "/api/agent/commands/next"
    || path === "/api/agent/session/heartbeat"
    || path === "/api/agent/session"
    || path === "/api/agent/jobs/leases"
    || /^\/api\/agent\/commands\/[^/]+$/.test(path)
    || /^\/api\/agent\/jobs\/[^/]+$/.test(path)
    || /^\/api\/agent\/jobs\/[^/]+\/cancellation-acceptance$/.test(path)
    || (input.method === "POST"
      && /^\/api\/jobs\/[^/]+\/cancel$/.test(path))
  ) return "critical";
  return "ordinary";
}

export function admissionLimits(
  environment: NodeJS.ProcessEnv,
): AdmissionLimits {
  const maximumInFlightRequests = positiveSetting(
    environment.FAULTLINE_MAX_IN_FLIGHT_REQUESTS,
    defaultLimits.maximumInFlightRequests,
  );
  const reservedCriticalRequests = Math.min(
    maximumInFlightRequests - 1,
    positiveSetting(
      environment.FAULTLINE_RESERVED_CRITICAL_REQUESTS,
      defaultLimits.reservedCriticalRequests,
    ),
  );
  const maximumAgentConnections = positiveSetting(
    environment.FAULTLINE_MAX_AGENT_CONNECTIONS,
    defaultLimits.maximumAgentConnections,
  );
  const maximumRealtimeConnections = positiveSetting(
    environment.FAULTLINE_MAX_REALTIME_CONNECTIONS,
    defaultLimits.maximumRealtimeConnections,
  );
  return {
    maximumInFlightRequests,
    reservedCriticalRequests,
    maximumAgentConnections,
    maximumAgentConnectionsPerTenant: Math.min(
      maximumAgentConnections,
      positiveSetting(
        environment.FAULTLINE_MAX_AGENT_CONNECTIONS_PER_TENANT,
        defaultLimits.maximumAgentConnectionsPerTenant,
      ),
    ),
    maximumRealtimeConnections,
    maximumRealtimeConnectionsPerTenant: Math.min(
      maximumRealtimeConnections,
      positiveSetting(
        environment.FAULTLINE_MAX_REALTIME_CONNECTIONS_PER_TENANT,
        defaultLimits.maximumRealtimeConnectionsPerTenant,
      ),
    ),
  };
}

function positiveSetting(
  value: string | undefined,
  fallback: number,
): number {
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed > 0
    ? parsed
    : fallback;
}
