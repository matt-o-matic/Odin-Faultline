# ADR 0021: Single-origin hosted hub and deterministic SSH deployment

- **Status:** Accepted
- **Date:** 2026-07-23
- **Resolves:** Installer question 41

## Context

The first live Faultline hub needs one browser/agent origin, publicly trusted
TLS, path routing to the portable portal and broker processes, and a repeatable
update mechanism that can be initiated from Windows or macOS. A live deployment
must not preserve prototype simulations or expose internal service ports.

## Decision

Deploy the first hosted hub at `https://faultline.example.com` on
`ubuntu@hub.example.com`.

Host-managed Apache HTTP Server and Certbot terminate public TLS on port `443`.
`/api/*` and `/releases/*` route to the broker on loopback port `9681`; all
portal routes route to the portal host on loopback port `9680`. Port `80` is
limited to ACME validation and HTTPS redirect. Internal application, database,
and artifact ports are not publicly reachable.

Application releases are immutable and content-addressed. A Node deployment
orchestrator runs on Windows or macOS, connects through the user's existing SSH
configuration, and invokes an idempotent Ubuntu update script. Artifact
verification, backup, migration, public-origin health checks, and automatic
application rollback gate an atomic release switch.

The deployment imports the configured SMTP settings into Faultline's
server-side secret store without committing, logging, or embedding the values.
Production startup and deployment verification fail rather than use prototype
identity, persistence, mail, agent, or adapter simulations.

## Consequences

- Portal, mobile, and agents use one public origin and ordinary public-PKI/OS
  trust.
- `9680`–`9681` remain internal implementation ports.
- Initial host bootstrap is distinct from routine application updates.
- The first live environment becomes a real cross-platform client acceptance
  target, not a demo environment.
- The release process requires rollback-aware database migration discipline
  and a production-realness check.
