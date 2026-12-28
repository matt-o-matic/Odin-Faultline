# ADR 0005: Mobile controls and publication approval boundary

- **Status:** Accepted
- **Date:** 2026-07-22
- **Resolves:** Fabric questions 5 and 12

## Context

The mobile release needs a definite command set and the product needs a clear human-approval boundary for provider writes.

## Decision

The first mobile release supports acknowledge, pause/resume, start investigation, cancel, retry, approve issue/work-item creation, approve pull/merge-request publication, authorized configuration editing, agent-health inspection, and provider-reference links.

No action requires a distinct second human. The same authorized user may request and approve an action, and every approval is still recorded for audit. Publication approval authorizes Faultline to create/open a pull or merge request only. Faultline never invokes merge and has no opinion about provider-side automatic merge behavior after request creation.

## Consequences

- Portal and mobile authorization expose no merge permission or command.
- Faultline neither guarantees a second reviewer nor governs repository/provider auto-merge configuration.
- Approval records retain requester, approver, policy, target, and outcome even when requester and approver are the same person.
