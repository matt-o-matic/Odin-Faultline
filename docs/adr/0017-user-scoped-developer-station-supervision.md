# ADR 0017: User-scoped developer-station supervision

## Status

Accepted.

Amended by ADR 0018 for the unified installer/local-manager boundary.

## Context

Developer stations must run Codex and provider CLIs through the owning user's existing authenticated accounts. A system/root service normally has a different home directory, credential store, and session, so it cannot reliably observe account changes or token refreshes and would tempt an unsafe credential-copying workaround. Monitors have the opposite requirement: they may need machine-wide log access and do not consume developer engine credentials.

## Decision

Developer stations run as restartable background processes under the installing user's OS identity: a hidden per-user scheduled task on Windows, a non-lingering systemd user unit on Linux, and a LaunchAgent on macOS. The supervisor inherits only selected non-secret configuration such as the broker URL, paths, and optional custom Codex/GitHub configuration locations. It never serializes an engine token.

Monitors remain system services. Windows developer device keys use current-user DPAPI. Windows monitor keys use machine-scoped DPAPI plus SYSTEM/Administrators-only ACLs so enrollment and service execution can use the same protected key safely. Linux and macOS use the credential service available to the runtime identity and report a degraded state if only a restricted file is available.

## Consequences

Developer automation starts only when its owner has an active user session and sees the same Codex and SCM account state as an interactive CLI. Locking the session is allowed; logging out stops Developer and makes it ineligible for work. Faultline does not enable user-service persistence or copy credentials into an always-on system identity in the first release. Monitor deployment retains system-level source access. The two endpoint roles intentionally have different service identities and default install roots.

On macOS and Linux, the user-scoped Developer process reconstructs its
toolchain environment through the account's configured interactive-login
shell at startup. The probe is bounded, kills its process group on timeout,
and imports only approved non-secret toolchain variables. Verification and
provider commands continue to use exact executable-and-argument arrays; shell
startup is an environment-discovery boundary, not a command-execution
boundary. Windows environment discovery remains a separate platform decision.
