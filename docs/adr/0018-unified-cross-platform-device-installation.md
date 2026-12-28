# ADR 0018: Unified cross-platform Device installation

- **Status:** Accepted
- **Date:** 2026-07-23
- **Resolves:** Installer questions 1–5, 14–20, 22, 26, 27, 30–32, 34, and 35

## Context

The prototype can install individual agents from a command line, but the product
requires a consumer-friendly installation and local-management boundary on
Windows, macOS, and Linux. Developer must retain the owning user's local engine
and provider authentication, while Intake requires machine-level telemetry
access. Treating two roles as unrelated machines would lose the physical Device
relationship and make updates, assurance, repair, and removal incoherent.

## Decision

One physical installation is a broker-owned Device with independent Developer
and Intake child endpoints. One generic signed installer and one conceptual
local management experience install either role or both:

- Windows uses a signed interactive `.exe`, tray/full UI, user-scoped
  Developer scheduled task, and machine-scoped Intake service. Windows requires
  Desktop Experience and does not support Server Core.
- macOS uses a signed/notarized `.pkg`, menu-bar/full UI, Developer
  LaunchAgent, and Intake LaunchDaemon.
- Linux uses a self-contained `.run`, on-demand TUI/CLI, Developer systemd user
  unit, and Intake system unit. No graphical environment is required.

Native `x64` and `arm64` artifacts ship; 32-bit does not. Developer runs only
while its owner is logged in. The installer begins unprivileged and elevates
only for machine-level Intake operations. The operating-system session
authorizes ordinary local management; Faultline creates no local password.

The local manager owns enrollment, local paths/permissions, readiness,
diagnostics, update history, repair, add-role, and emergency removal. The broker
remains the sole authority for operational desired state. Local management uses
protected OS IPC/status projection rather than a LAN listener.

## Consequences

- `Agent` becomes a child endpoint linked to a top-level Device.
- The existing Electron portal wrapper evolves into the installed Windows/macOS
  local manager; the hosted portal remains a browser application.
- Linux receives a real TUI/CLI; Windows headless support is explicitly absent.
- Engine/provider account linking remains secondary readiness and never blocks
  secure Device installation.
- Platform installer and service behavior are acceptance-tested as one product,
  while endpoint credentials, health, and readiness remain independent.
