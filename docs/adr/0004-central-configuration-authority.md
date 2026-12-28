# ADR 0004: Central repository mapping and provider-pairing authority

- **Status:** Accepted
- **Date:** 2026-07-22
- **Resolves:** Fabric questions 7 and 17

## Context

Source-to-repository associations and per-repository SCM/tracker pairings determine where incidents and provider writes are routed. Conflicting local overrides would make broker state unreliable.

## Decision

The broker is the sole authority for source-to-repository mappings and per-repository SCM/tracker pairings. Monitors and stations apply the applicable desired-state revision after schema, capability, tenant, and path-safety validation. They cannot override these associations locally, and there is no local-drift model for pairings.

## Consequences

- Portal and mobile clients observe one authoritative mapping.
- Repository authorization and provider pairing are both tenant-admin broker configuration; there is no separately administered machine-local repository allowlist.
- Mapping and pairing changes are versioned, authored, and audited broker configuration revisions.
