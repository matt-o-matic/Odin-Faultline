# ADR 0007: Signed two-ring automatic agent updates

- **Status:** Accepted
- **Date:** 2026-07-22
- **Resolves:** Fabric question 14
- **Amendment:** Whole-Device release coordination and lifecycle behavior are defined by ADR 0020.

## Context

Agents require rapid updates, but automatic installation must not let a compromised broker distribute arbitrary binaries.

## Decision

Protected CI builds and signs every compatibility-tested Device release with an Ed25519 key or Sigstore-style release identity, plus the normal distribution signature for its platform. The private signing key never resides on the broker. The packaged lifecycle runner pins the release public key or trust root.

The broker selects a desired Device release and one of exactly two rings: canary for a designated Device and stable for everyone else. Promotion to stable occurs only after every installed canary component reports a healthy post-update self-check. A Device downloads from the release endpoint, verifies signature and every component hash locally, stages the local manager, supervisors, and role binaries, drains active work, switches the installed component set, and automatically rolls the entire Device back if any required health check fails.

## Consequences

- Signature verification is mandatory on every supported platform.
- An authenticated but compromised broker can request a version but cannot make an agent install unsigned or tampered code.
- A combined Device waits while its Developer owner is logged out rather than partially updating only Intake.
- Update success, failure, rollback, component health, and Device version are observed state and audit events.
