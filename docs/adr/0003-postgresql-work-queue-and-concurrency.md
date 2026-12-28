# ADR 0003: PostgreSQL work queue and station concurrency

- **Status:** Accepted
- **Date:** 2026-07-22
- **Resolves:** Fabric questions 4, 6, and 9

## Context

The pilot needs durable work assignment without adopting infrastructure sized for much larger traffic. Stations may be offline long enough for an investigation backlog to accumulate.

## Decision

PostgreSQL is the initial system of record and durable command-leasing store, supported by a transactional outbox and object-storage references. A managed message service remains a future scaling option, not a first-release dependency.

The initial target is one to two organizations, about two users, up to twelve monitors, two to three developer stations, and well under one event per second. A station runs one investigation at a time by default. Its maximum is configurable, and the broker assigns work only within the station's reported capacity and configured limit.

Unclaimed investigation work never expires. Any eligible station in the tenant may claim it, and an administrator may inspect, remove, or bulk-clean the backlog. The station repeats tracker duplicate detection at claim time and before engine spend to suppress stale work. Desired-state commands are different: a newer undelivered revision supersedes older revisions for the same agent.

Manual priority overrides every computed ordering signal. Otherwise the broker combines severity, recurrence, and likely user impact; when those values are effectively tied, older work is assigned first. A recovered/suppressed, non-user-impacting issue that recurs receives low but non-zero priority so it remains cleanup work rather than disappearing.

## Consequences

- Offline stations do not cause investigation loss.
- Queue cleanup is an audited administrative operation.
- At-least-once delivery, leases, idempotency, and claim-time duplicate checks prevent indefinite work from becoming duplicate external side effects.
