import {
  describe,
  expect,
  it,
} from "vitest";
import {
  admissionLimits,
  BrokerAdmissionController,
  requestAdmissionClass,
} from "./admission-control.js";

const limits = {
  maximumInFlightRequests: 3,
  reservedCriticalRequests: 1,
  maximumAgentConnections: 2,
  maximumAgentConnectionsPerTenant: 1,
  maximumRealtimeConnections: 2,
  maximumRealtimeConnectionsPerTenant: 2,
};

describe("BrokerAdmissionController", () => {
  it("reserves request capacity for control paths and always admits health", () => {
    const admission = new BrokerAdmissionController(limits);
    const first = {};
    const second = {};
    const critical = {};
    expect(admission.beginRequest(first, "ordinary")).toBe(true);
    expect(admission.beginRequest(second, "ordinary")).toBe(true);
    expect(admission.beginRequest({}, "ordinary")).toBe(false);
    expect(admission.beginRequest(critical, "critical")).toBe(true);
    expect(admission.beginRequest({}, "critical")).toBe(false);
    expect(admission.beginRequest({}, "health")).toBe(true);
    admission.completeRequest(second);
    expect(admission.beginRequest({}, "ordinary")).toBe(false);
    admission.completeRequest(critical);
    const replacement = {};
    expect(admission.beginRequest(replacement, "ordinary")).toBe(true);
    admission.completeRequest(first);
    admission.completeRequest(replacement);
    expect(admission.snapshot().requests.active).toBe(0);
  });

  it("bounds connection kinds globally and per tenant", () => {
    const admission = new BrokerAdmissionController(limits);
    const alpha = admission.acquireConnection("agent", "org_alpha");
    expect(alpha).toBeDefined();
    expect(admission.acquireConnection("agent", "org_alpha"))
      .toBeUndefined();
    const beta = admission.acquireConnection("agent", "org_beta");
    expect(beta).toBeDefined();
    expect(admission.acquireConnection("agent", "org_gamma"))
      .toBeUndefined();
    alpha?.release();
    alpha?.release();
    expect(admission.acquireConnection("agent", "org_alpha"))
      .toBeDefined();
    expect(admission.snapshot().connections.agent).toMatchObject({
      active: 2,
      maximum: 2,
    });
  });

  it("classifies only health and control traffic above ordinary priority", () => {
    expect(requestAdmissionClass({
      method: "GET",
      url: "/health",
    })).toBe("health");
    expect(requestAdmissionClass({
      method: "POST",
      url: "/api/agent/session/heartbeat",
    })).toBe("critical");
    expect(requestAdmissionClass({
      method: "GET",
      url: "/api/agent/socket",
    })).toBe("critical");
    expect(requestAdmissionClass({
      method: "POST",
      url: "/api/jobs/job_test/cancel",
    })).toBe("critical");
    expect(requestAdmissionClass({
      method: "POST",
      url: "/api/agent/events/errors/batch",
    })).toBe("ordinary");
  });

  it("normalizes invalid settings and clamps tenant connection caps", () => {
    expect(admissionLimits({
      FAULTLINE_MAX_IN_FLIGHT_REQUESTS: "10",
      FAULTLINE_RESERVED_CRITICAL_REQUESTS: "20",
      FAULTLINE_MAX_AGENT_CONNECTIONS: "5",
      FAULTLINE_MAX_AGENT_CONNECTIONS_PER_TENANT: "8",
      FAULTLINE_MAX_REALTIME_CONNECTIONS: "0",
    })).toMatchObject({
      maximumInFlightRequests: 10,
      reservedCriticalRequests: 9,
      maximumAgentConnections: 5,
      maximumAgentConnectionsPerTenant: 5,
      maximumRealtimeConnections: 128,
    });
  });
});
