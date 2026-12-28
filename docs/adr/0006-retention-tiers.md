# ADR 0006: Two-tier data retention

- **Status:** Accepted
- **Date:** 2026-07-22
- **Resolves:** Fabric question 13

## Context

High-volume diagnostic artifacts are valuable for current investigations but are not appropriate year-long audit records. Durable provider objects must remain useful after those details expire.

## Decision

Faultline has two tenant-configurable retention tiers within platform-defined limits:

- Detailed data defaults to 30 days: raw logs, normalized events, occurrence detail, detailed command attempts, engine event streams, diffs and patches, verification output, and similar high-volume artifacts.
- High-level data defaults to one year: incident summaries, investigation outcomes, provider references, logins, actions, approvals, configuration revisions, enrollment/revocation history, and all audit records.

Engine streams, diffs, and patches remain in the detailed tier. They are not promoted to long-retention audit data. Every published pull or merge request must document the incident, root cause, material change, and verification result well enough to stand on its own.

## Consequences

- Retention enforcement is observable by organization, category, and tier.
- Tenant customization changes periods, not the category-to-tier mapping.
- The provider request, not retained engine narration, is the durable code-review artifact.
