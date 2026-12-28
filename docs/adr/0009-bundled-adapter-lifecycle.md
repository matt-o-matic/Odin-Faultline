# ADR 0009: Bundled adapter lifecycle

- **Status:** Accepted
- **Date:** 2026-07-22
- **Resolves:** Fabric questions 10 and 16

## Context

Provider, source, and engine contracts must be extensible without requiring a separately versioned plugin system in the first product.

## Decision

Provider and engine adapters ship inside the developer-station binary, and source adapters ship inside the monitor binary. Adapter versioning is agent versioning. There is no separately installed plugin system or independent plugin compatibility negotiation; adapters report capabilities through the normal agent protocol.

The first-release source implementations remain exactly PM2, explicit flat files, and Azure Application Insights / Log Analytics. App Insights is a hard first-release requirement. Systemd journal, Windows Event Log, macOS unified logging, and container sources remain contract-verified but unimplemented.

## Consequences

- Adding or updating an adapter requires a signed agent release.
- The adapter interfaces remain replaceable contracts without becoming runtime plugin boundaries.
- This decision does not expand or reduce the implementation scope fixed in plan section 2.5.
