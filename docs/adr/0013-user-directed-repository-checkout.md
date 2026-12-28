# ADR 0013: User-directed repository checkout

- **Status:** Accepted
- **Date:** 2026-07-22
- **Resolves:** Missing local checkout behavior

## Context

A repository can be centrally assigned to a developer station before that station has a local checkout. Silently selecting a destination would put source code in an unexpected location.

## Decision

The station searches its configured main source folders for the assigned repository. If it finds no checkout, it reports `checkout_required` and remains ineligible for that repository. The hub displays a destination-selection dialog using folders for that station. After the tenant administrator selects the destination, the station clones through the provider adapter and reports progress and the resulting checkout path.

The station never chooses the destination or clones automatically. Investigation work waits without expiring until checkout materialization succeeds or the assignment is changed.

## Consequences

- Checkout discovery and clone progress are durable broker-visible state.
- The broker coordinates the action but never performs the clone itself.
- The product supports one-time user-directed cloning without introducing managed clone pools.
