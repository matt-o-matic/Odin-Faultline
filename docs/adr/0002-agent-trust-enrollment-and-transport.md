# ADR 0002: Agent trust, enrollment, and transport

- **Status:** Accepted
- **Date:** 2026-07-22
- **Resolves:** Fabric questions 3 and 8
- **Supersession:** The former machine-local configuration boundary from fabric question 2 is superseded by ADR 0012.
- **Amendment:** Transactional pairing and hardware-bound Device identity are defined by ADR 0019.
- **Amendment:** Agent transport protocol v2 removes the HTTPS long-poll fallback and makes broker-triggered WebSocket push plus a durable endpoint-local queue authoritative.

## Context

Agents apply broker desired state automatically, so transport and device authentication must establish which tenant and agent are communicating. Configuration authority itself is defined by ADR 0012.

## Decision

Agents connect outbound through one authenticated WebSocket. The broker pushes
commands when work changes; agents never poll the broker for commands, triage,
or investigations. Before acknowledging a pushed command, the endpoint writes
it to a durable local queue and drains that queue independently. Reconnects
resume the local queue and re-establish push delivery.

A tenant administrator authorizes installation with the transactional pairing
flow in ADR 0019. Each activated Developer or Intake endpoint has an
independent asymmetric credential and signs requests for short-lived access
tokens; private keys are never sent to the broker or presented on every
message. Access tokens last minutes to hours. Revocation prevents new token
minting and new authenticated sessions. Transport protocol v2 is required at
token mint and on every authenticated request so pre-push agents fail before
tenant state is loaded.

## Consequences

- Mutual TLS and enterprise-MDM enrollment are not required first-release alternatives.
- A setup-scoped enrollment session is not an active endpoint session and cannot access operational APIs.
- Revocation prevents the enrolled device from minting new access tokens or establishing new sessions.
- Persistent-WebSocket failure pauses new broker work until reconnect; there is no polling fallback.
- Agent software updates retain a separate signed-release trust boundary under ADR 0007.
