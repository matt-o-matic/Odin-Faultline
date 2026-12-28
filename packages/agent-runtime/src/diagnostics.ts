import { redactCredentials } from "@faultline/contracts";

export interface AgentDiagnosticLogger {
  error(context: Record<string, unknown>, message: string): void;
  info(context: Record<string, unknown>, message: string): void;
}

export class AgentDiagnosticRecorder {
  constructor(private readonly logger: AgentDiagnosticLogger) {}

  failure(
    area: string,
    failure: string,
    previous: string | undefined,
  ): string {
    if (failure !== previous) this.logger.error({ area }, failure);
    return failure;
  }

  recovery(area: string, previous: string | undefined): undefined {
    if (previous) {
      this.logger.info({ area }, "Agent subsystem recovered.");
    }
    return undefined;
  }
}

export function safeAgentFailure(
  error: unknown,
  fallback: string,
): string {
  return redactCredentials(
    error instanceof Error ? error.message : fallback,
  ).slice(0, 2_000);
}
