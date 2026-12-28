# ADR 0015: Engine account and usage capabilities

- **Status:** Accepted
- **Date:** 2026-07-22
- **Resolves:** Engine account linking and usage reporting

## Context

Coding engines expose different authentication, account, and metering surfaces. Faultline should use supported data without pretending those surfaces are uniform.

## Decision

Each engine adapter independently declares authentication status, account link/relink, remaining-limit reporting, and secondary consumption-detail capabilities. Remaining-limit reporting is the required sub-capability declaration: when supported, report every rate-limit window, percent used, and reset time per linked account identity; otherwise report unavailable. The station uses provider-supported local browser, device-code, CLI, SDK, app-server, telemetry, or backend usage interfaces. Credentials remain local.

Faultline never estimates missing usage, displays stale limit numbers after retrieval failure, or uses account limits to enforce investigation behavior. Per-session token/model/cost data is secondary and cannot substitute for actual limit windows.

For the first-release Codex adapter, the existing local ChatGPT login is reused, official login/relogin may be initiated, and SDK per-turn token usage is recorded as supplemental detail. For limit data, the adapter prefers the installed Codex app-server's `account/rateLimits/read` snapshot and `account/rateLimits/updated` notifications, using `account/read` or its equivalent to identify the active account. It falls back to the vendor usage endpoint using the CLI's current local authentication from `~/.codex/auth.json`. Codex owns token refresh. Faultline never modifies the file, exports the token, or includes it in logs or reports. Request/response parsing tolerates unknown fields. Retrieval failure emits `limit_data_unavailable` with a safe reason and no prior numbers, without affecting investigations.

Multiple linked account identities are broker-visible through safe opaque references. The station authentication probe detects an externally changed active account and associates new limit snapshots with that identity. The portal never collects engine credentials.

## Consequences

- Other engines can expose more or less information without changing the broker contract.
- Relinking may replace the active account when the engine does not support multiple profiles.
- Limit records identify account identity, adapter, retrieval method, each window, percent used, reset time, collection time, and availability reason. Consumption details are separately labeled.
