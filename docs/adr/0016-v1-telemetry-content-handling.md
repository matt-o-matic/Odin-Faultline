# ADR 0016: V1 telemetry content handling

- **Status:** Accepted
- **Date:** 2026-07-22
- **Resolves:** V1 telemetry-redaction question

## Context

Application-content and PII redaction would add a separate classification and transformation subsystem to the first release.

## Decision

V1 does not redact application-log content or classify PII before storage, triage, or engine use. Mandatory secret hygiene remains: credentials, tokens, authorization headers, and complete environment maps are not logged or returned in results.

Tenant isolation, authorization, and the detailed-tier retention period are the governing protections for raw telemetry in v1.

## Consequences

- Raw application content may contain sensitive business or user data and must be access-controlled accordingly.
- Content/PII redaction can be considered later as an explicit product feature rather than an implied v1 behavior.
