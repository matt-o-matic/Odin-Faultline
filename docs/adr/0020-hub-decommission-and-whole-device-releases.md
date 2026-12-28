# ADR 0020: Hub-directed decommissioning and whole-Device releases

- **Status:** Accepted
- **Date:** 2026-07-23
- **Resolves:** Installer questions 23–25, 29, 37, and 38
- **Amends:** ADR 0007

## Context

The hub is the product's control plane, so normal removal should not depend on a
user finding a local uninstaller. At the same time, offline, erased, or manually
removed machines must not remain permanently stuck. Updates must cover the
local manager, supervisors, and both endpoint binaries without leaving a Device
on an untested component combination.

## Decision

A tenant administrator normally removes a role or Device from the hub using:

- **force**, which interrupts active operations; or
- **drain**, which accepts no new work, completes current operations, and then
  runs uninstall. The only work-control command accepted while draining is
  uninstall cancellation before revocation/cleanup begins.

The broker revokes affected endpoint credentials and retains an audit tombstone
before best-effort local cleanup. A stale Device can be force-removed without
claiming local deletion. OS-standard local uninstall remains an emergency path
and leaves a stale record when it cannot reach the hub.

Removal offers independent cleanup choices: remove Faultline worktrees defaults
off; remove other Faultline metadata defaults on. Primary checkouts and external
engine/provider credentials are never removed.

CI produces one signed, compatibility-tested Device release per platform and
architecture. The broker uses canary/stable rings. A Device stages every
installed component, drains Developer, buffers Intake, switches through a
signed lifecycle runner, and health-checks every installed role plus the local
manager contract. Any required failure rolls the whole Device back. A Device
with Developer installed waits for its owner to log in before a normal update.

## Consequences

- Decommission requests and Device-release state become durable broker records.
- Revocation is the security completion boundary; the hub cannot prove every
  local byte was deleted.
- The lifecycle runner is short-lived maintenance code, not a third persistent
  service.
- Worktree cleanup must validate exact recorded paths and reject checkout,
  symlink, reparse-point, or broad-root deletion.
- Existing per-agent release policy migrates to Device-level component
  manifests and all-component health.
