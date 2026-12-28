# ADR 0011: Lightweight triage and investigation promotion

- **Status:** Accepted
- **Date:** 2026-07-22
- **Resolves:** Product minimum-signal question

## Context

Investigating every first occurrence with the execution engine would spend engine capacity on transient errors, while waiting for recurrence could delay response to fatal failures.

## Decision

Each individual error log from an active production or staging source passes through a nano-class model that estimates whether it is fatal or crash-like. The first novel incident then passes through a mini-class model that estimates severity, whether the application appears to have suppressed or recovered from the error, and whether it likely produced a poor user experience. These are low-cost classification tiers mapped to models available through the linked engine account, not hard-coded provider model IDs. They do not invoke the full coding engine.

Every non-fatal incident is promoted to the full investigation queue after its second occurrence within a tenant-configurable sliding recurrence window, which defaults to 24 hours. If the triage model concludes that the application recovered or suppressed the error and that user impact was unlikely, the incident is still promoted at low computed priority so the defect can be cleaned up. A fatal or crash-class incident bypasses the recurrence requirement and is promoted on its first occurrence. Existing incident deduplication and the claim-time tracker duplicate search remain mandatory before engine spend. A confident duplicate stops work; an uncertain possible duplicate is flagged for a user and also stops work until resolved.

No per-incident manual-suppression feature is introduced by this decision. Pausing a source or automation workflow remains a separate control.

## Consequences

- Individual errors and transient first occurrences are recorded and classified at low cost.
- Fatal failures retain immediate autonomous response.
- Classifier model, output, promotion reason, recurrence window, duplicate state, and eligibility outcome are observable and auditable.
