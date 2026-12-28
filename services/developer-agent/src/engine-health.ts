import type { EngineAccountReport } from "@faultline/contracts";

export function engineHealth(report: EngineAccountReport, unavailableDetail: string) {
  const account = report.accounts.find((candidate) => candidate.active);
  const failureReason = account?.limits.reason
    ?? report.accounts.find((candidate) =>
      !candidate.authenticated && candidate.limits.reason)?.limits.reason;
  return {
    authenticated: Boolean(account?.authenticated),
    detail: account?.authenticated
      ? `${account.label}${account.plan ? ` · ${account.plan}` : ""}`
      : failureReason ?? unavailableDetail,
  };
}
