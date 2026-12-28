import type { AgentId, EngineAccountReport } from "@faultline/contracts";

type BrokerRequest = (path: string, init?: RequestInit) => Promise<Response>;

/**
 * Retains actual engine-limit reports as detailed-tier artifacts without ever
 * making metering availability part of investigation health. An unenrolled
 * compatibility-mode station intentionally keeps only its current local view.
 */
export class EngineLimitPublisher {
  private readonly lastPublishedAt = new Map<string, string>();

  constructor(
    private readonly brokerRequest: BrokerRequest,
    private readonly agentId?: AgentId,
  ) {}

  async publish(report: EngineAccountReport): Promise<boolean> {
    if (!this.agentId
      || report.observedAt === this.lastPublishedAt.get(report.adapterId)) {
      return false;
    }
    try {
      const response = await this.brokerRequest("/api/agent/artifacts", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          category: "engine-limit-snapshot",
          operationKey: `${this.agentId}:engine-limit:${report.adapterId}:${report.observedAt}`,
          contentType: "application/json",
          contentBase64: Buffer.from(JSON.stringify(report), "utf8").toString("base64"),
        }),
      });
      if (!response.ok) return false;
      this.lastPublishedAt.set(report.adapterId, report.observedAt);
      return true;
    } catch {
      return false;
    }
  }
}
