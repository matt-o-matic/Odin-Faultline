# ADR 0001: Multi-tenant broker and shared user identity

- **Status:** Accepted
- **Date:** 2026-07-22
- **Resolves:** Fabric questions 1 and 11

## Context

The broker, hosted portal, and mobile clients need an explicit tenant and user-identity boundary before their storage and authorization contracts are implemented.

## Decision

Faultline is a multi-tenant service from its first deployment. Every broker-owned record and every authorization, queue, routing, notification, real-time subscription, object-storage, and audit operation is scoped to an organization. Cross-tenant access is a release-blocking defect.

The hosted portal and native mobile clients use the same user identity through an OIDC-based identity system. The specific OIDC provider is an implementation choice; a Keycloak-compatible provider is acceptable. Browser and mobile authentication use standards-based Authorization Code with PKCE flows appropriate to each client type.

## Consequences

- Organization identity is mandatory in the first schema and protocol versions.
- Tenant-isolation tests cover data, commands, queues, notifications, subscriptions, artifacts, and administrative operations.
- Faultline does not build a separate mobile identity store or mandate a particular identity product.
