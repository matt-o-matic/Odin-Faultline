# ADR 0008: Pilot recovery objectives deferred

- **Status:** Accepted
- **Date:** 2026-07-22
- **Resolves:** Fabric question 15

## Context

The first deployment is a pilot whose architecture and workflows need validation before production recovery and geographic commitments can be set credibly.

## Decision

No recovery-point objective, recovery-time objective, geographic topology, or data-residency requirement is set for the pilot. These requirements must be decided and recorded before any production commitment to a paying tenant. Bounded agent-side buffering and the broker's durable PostgreSQL queue cover routine broker outages during the pilot; they are not a substitute for a future disaster-recovery decision.

## Consequences

- Pilot implementation is not blocked on multi-region or formal disaster-recovery infrastructure.
- Phase 8 prepares backup, restore, and failure procedures without claiming an unset production objective.
- A future recovery/geography ADR is a production-readiness prerequisite for paying tenants.
