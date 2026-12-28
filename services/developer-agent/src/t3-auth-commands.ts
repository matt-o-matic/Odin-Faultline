import { T3_AUTH_RECOVERY_FAILURE_MESSAGES, type CommandRecord, type T3AuthRecoveryFailureCode } from "@faultline/contracts";
import type { CommandExecutionResult } from "@faultline/agent-runtime";
import { resolveT3AuthRecoveryBaseDir, T3AuthRecovery, T3RecoveryError } from "./t3-auth-recovery.js";
import type { T3EngineAdapter } from "./t3-engine.js";

export function createT3AuthCommandHandler(options: {
  engine: T3EngineAdapter;
  agentId(): string | undefined;
  refresh(): Promise<unknown>;
  publish(): Promise<void>;
}) {
  let recovery: T3AuthRecovery | undefined;
  let busy = false;
  return async (command: CommandRecord): Promise<CommandExecutionResult> => {
    if (busy) return failure("busy", "rejected");
    const agentId = options.agentId();
    const settings = options.engine.connectionSettings;
    if (!agentId || !settings) return failure("device_not_ready", "rejected");
    busy = true;
    let refreshing = false;
    try {
      const payload = command.envelope.payload;
      if (payload.type === "developer.engine.auth.prepare" || payload.type === "developer.engine.auth.reconnect") {
        recovery?.dispose();
        recovery = new T3AuthRecovery({
          endpoint: settings.endpoint,
          accessTokenFile: settings.accessTokenFile,
          baseDir: await resolveT3AuthRecoveryBaseDir(settings.endpoint, settings.authRecoveryBaseDir),
        });
      }
      if (payload.type === "developer.engine.auth.prepare") {
        const session = await recovery!.beginManualSession(agentId);
        return { state: "succeeded", message: "Secure token entry is ready.", result: { ...session } };
      }
      if (payload.type === "developer.engine.auth.reconnect") await recovery!.reconnectAutomatically();
      else if (payload.type === "developer.engine.auth.submit") {
        if (!recovery) return failure("session_expired");
        await recovery.submitManualToken(agentId, payload.data);
      }
      else if (payload.type !== "developer.engine.auth.verify") return { state: "rejected", message: "Unsupported T3 recovery command." };
      refreshing = true;
      options.engine.invalidateAuthentication();
      await options.refresh();
      await options.publish();
      const accounts = options.engine.accountReport().accounts;
      if (!accounts.some((account) => account.active && account.authenticated)) {
        return failure("verification_failed");
      }
      const catalog = options.engine.modelCatalog();
      return {
        state: "succeeded",
        message: catalog.availability === "available" && catalog.models.some((model) => model.available)
          ? "T3 connected. Authentication and models have been refreshed."
          : "T3 authenticated, but models are unavailable. Check the T3 provider configuration.",
      };
    } catch (error) {
      return failure(refreshing ? "refresh_failed"
        : error instanceof T3RecoveryError ? error.reasonCode : "recovery_failed");
    } finally {
      busy = false;
    }
  };
}

function failure(reasonCode: T3AuthRecoveryFailureCode, state: "failed" | "rejected" = "failed"): CommandExecutionResult {
  return { state, outcomeCode: "provider", message: T3_AUTH_RECOVERY_FAILURE_MESSAGES[reasonCode], result: { reasonCode } };
}
