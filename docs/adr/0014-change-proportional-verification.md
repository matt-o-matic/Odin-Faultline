# ADR 0014: Change-proportional verification

- **Status:** Accepted
- **Date:** 2026-07-22
- **Resolves:** Product verification-bar question

> **Implementation note.** This record preserves the original decision.
> The [current selection rules](../administration.md#choose-verification-commands)
> use path matches across the full diff. File count alone does not force
> the full suite. Configure browser checks explicitly.

## Context

A single verification rule would either overspend on tiny changes or under-test broad and user-visible changes.

## Decision

The station chooses the minimum verification tier from the final diff:

- A small single-file, non-UI change requires its configured focused test.
- A multi-file change requires the repository's full configured suite.
- Any UI code change or behavior visible through the UI also requires a configured browser or computer-use test.

The station executes the tier independently of the coding engine. Required commands and UI targets are tenant-admin desired state. Missing or failed required verification blocks publication.

## Consequences

- Verification cost scales with change risk.
- The final diff, not the engine's characterization of its work, selects the tier.
- Repository onboarding must provide focused, full-suite, and UI-test configuration where applicable.
