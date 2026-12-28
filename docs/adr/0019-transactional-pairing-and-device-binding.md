# ADR 0019: Transactional pairing and hardware-bound Device identity

- **Status:** Accepted
- **Date:** 2026-07-23
- **Resolves:** Installer questions 6–13, 21, 28, 33, 36, 39, and 40
- **Amends:** ADR 0002

## Context

A pairing credential must be easy to copy from the hub but must not activate
multiple machines or grant operational access to a partial installation.
Possession of an exportable private key is insufficient clone resistance.
Requiring App Attest, MDM, ACME, mutual TLS, preregistered hardware, or a
per-download signed installer would add infrastructure without identifying
which machine a tenant intended before the first valid reservation.

## Decision

A tenant administrator creates a role-bound pairing key with a fixed 24-hour
lifetime. The key is validated only when a Device atomically reserves it.
Reservation creates a durable enrollment transaction, short-lived setup-scoped
credential, and renewable setup lease. The original key may expire while a
progressing transaction completes. It is consumed only after every requested
role is installed, supervised, healthy, and atomically activated.

Setup scope cannot access operational desired state, jobs, telemetry,
investigations, provider writes, or active endpoint token minting. A combined
role installation activates both endpoints or neither and is resumable after
restart.

The installer creates a non-migratory P-256 Device binding key through TPM on
Windows/Linux or Secure Enclave on macOS. Vendor attestation is optional
evidence, not a requirement for standard hardware-bound assurance. App Attest,
MDM, and ACME are not dependencies. When hardware-backed storage is unavailable,
the installer uses an OS-protected software key plus a privacy-preserving
machine commitment, requires a stern acknowledgment, and marks the Device and
every endpoint representation as reduced assurance.

Each activated endpoint receives an independent credential and uses fresh
broker challenges to request short-lived access tokens. Raw hardware
identifiers and private keys never reach the broker.

Agents always validate broker TLS through the OS trust store. Faultline offers
no validation bypass or custom-CA installer; custom trust is configured at the
OS level.

## Consequences

- Pairing-key redisplay requires an envelope-encrypted copy that is destroyed in
  terminal state; validation still uses a slow hash.
- Enrollment finalization, first-writer reservation, release, and consumption
  require row-locked PostgreSQL transactions and idempotent APIs.
- Hardware-compatible P-256 support is added alongside Ed25519 migration
  compatibility.
- Clone/replacement/identity-breaking restore fails closed and requires a new
  Device identity.
- A compromised broker cannot weaken TLS validation or the embedded
  release-verification trust root.
