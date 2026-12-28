import { probeCodexAccount } from "../services/developer-agent/src/engine-account.js";
import type {
  EngineAccount,
  EngineLimitSnapshot,
} from "@faultline/contracts";

const appServer = await probeCodexAccount();
const fallback = await probeCodexAccount({
  readAppServer: async () => {
    throw new Error("App-server intentionally bypassed for fallback verification.");
  },
});

const appServerLimits = requireAvailable("app-server", appServer);
const fallbackLimits = requireAvailable("vendor fallback", fallback);
if (appServer.id !== fallback.id) {
  throw new Error("Codex retrieval methods disagreed about the active account identity.");
}

process.stdout.write(`${JSON.stringify({
  account: {
    id: appServer.id,
    label: appServer.label,
    plan: appServer.plan,
  },
  appServer: publicLimits(appServerLimits),
  vendorFallback: publicLimits(fallbackLimits),
  actualProviderValues: true,
  credentialsExported: false,
  writesAttempted: false,
})}\n`);

function requireAvailable(
  method: string,
  account: EngineAccount,
): Extract<EngineLimitSnapshot, { availability: "available" }> {
  if (!account.authenticated) {
    throw new Error(`Codex ${method} probe did not find an authenticated ChatGPT account.`);
  }
  if (account.limits.availability !== "available") {
    throw new Error(
      `Codex ${method} limit data is unavailable: ${account.limits.reason}`,
    );
  }
  return account.limits;
}

function publicLimits(
  limits: Extract<EngineLimitSnapshot, { availability: "available" }>,
) {
  return {
    source: limits.source,
    collectedAt: limits.collectedAt,
    windows: limits.windows.map((window) => ({
      id: window.id,
      label: window.label,
      usedPercent: window.usedPercent,
      windowDurationMinutes: window.windowDurationMinutes,
      resetsAt: window.resetsAt,
    })),
  };
}
