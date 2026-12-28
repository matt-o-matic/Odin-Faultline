# ADR 0012: Tenant-admin central agent policy

- **Status:** Accepted
- **Date:** 2026-07-22
- **Resolves:** Fabric configuration-application question and product repository-authorization question
- **Supersedes:** The machine-local hard-policy portion of ADR 0002

## Context

Requiring a machine-local file or agent code release to authorize every repository or policy change would make central agent administration impractical. A tenant administrator needs to control the agents installed within that tenant from the central hub.

## Decision

The tenant administrator centrally controls repository authorization, checkout roots and clone paths, verification commands and exact argument arrays, resource and concurrency limits, engine settings, repository instruction boundaries, and dry-run/live provider publication mode for all agents enrolled in the tenant.

These settings are versioned broker desired state. Agents apply authenticated revisions automatically without machine-owner approval, machine-local policy edits, or agent code updates. Agents mechanically validate tenant and target identity, schema, supported capabilities, structured command form, and path safety. Validation rejects malformed, unsupported, forged, cross-tenant, or path-escaping configuration; it is not an independent policy authority.

Provider, engine, and device credential material remains locally stored. The broker may keep safe authentication status and select an opaque linked-account reference, but it cannot retrieve secrets. Monitor events, incident payloads, and investigation commands cannot introduce trusted paths or executable commands; only an authenticated tenant-admin desired-state revision can do so.

## Consequences

- Adding a repository from the hub is a normal configuration workflow.
- Tenant administrators have the intended full control over their enrolled agents.
- The security boundary is strong broker/user/device authentication, tenant isolation, typed validation, revision audit, and signed agent binaries—not a second machine-local repository allowlist.
- Compromise of a tenant administrator or broker control plane compromises the supported control surface of that tenant's enrolled agents; the signed update boundary still prevents installation of unsigned agent binaries.
