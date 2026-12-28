# Faultline Deployment Entry Point

Read `AGENTS.md` and `code-thing.md` before deployment work.

## Internal pre-1.0 iteration

Faultline has not reached its first stable release. For current internal work:

- Fix the affected component and run focused regression checks. Run the
  repository check once for the final code revision; do not repeat passing
  checks without a relevant change or failure.
- Deploy only the affected component and verify its actual behavior. Hub-only
  changes need no Device build. Linux changes need Linux validation, not a new
  Mac package or a repeat of unchanged Mac acceptance.
- Reuse the intended candidate while fixing failed attempts. A build, upload,
  or retry is not a successful release and does not justify a new version.
- Preserve identities, credentials, failed-attempt evidence, and a recoverable
  working installation. Retain the updater's existing integrity checks.

The platform playbooks describe available checks. During internal iteration,
use the checks relevant to the changed behavior and affected platform; the
full stable-release certification process is not a prerequisite for every
fix. Record what passed and any remaining limits. Full release certification
applies when the operator explicitly requests a stable production release.
This internal iteration policy takes precedence over stricter legacy wording
in the platform playbooks and macOS testing constitution.

Faultline deployment automation must never reboot, shut down, or power-cycle a
production host. A deploy, fix, continue, or general production approval does
not authorize a coding agent to do so either. Kernel and package reboot markers
are informational only and are not deployment prerequisites. A coding agent may
reboot production only when the user explicitly instructs it to reboot that
production host.

Choose exactly the deployment type in scope:

- [Hub deployment](docs/deployments/hub.md): broker, portal, console, database,
  and public-origin runtime.
- [Common Device release](docs/deployments/device-release.md): mandatory shared
  gates for every installer.
- [Device release versioning](docs/deployments/device-versioning.md): product
  candidate versions, retry semantics, and platform alignment.
- [Windows Device installer](docs/deployments/windows.md): signed `.exe`.
- [macOS Device installer](docs/deployments/macos.md): signed/notarized `.pkg`
  plus the mandatory
  [macOS Agent Testing Constitution](docs/macos-agent-testing-constitution.md).
- [Linux Device installer](docs/deployments/linux.md): signed self-contained
  `.run`.

Hub deployment and Device release publication are separate operations. Neither
authorizes the other. macOS, Linux, and Windows may be accepted and rolled out independently within
the authorized platform scope. The three installers share
release-integrity, runtime, upgrade, identity, quarantine, and publication
gates, then add their own native service, signing, elevation, and acceptance
requirements.

Before any remote production-capable action, follow the repository's mandatory
production-safety instructions. State the exact host, action, scope, and
expected impact before connecting. A Device release publication does not imply
authorization to restart the Hub, mutate enrolled Devices, or promote a rollout
ring.

Operator-guided and assistant-led deployments must run from the primary
checkout. Do not create or use a Git worktree for them. Isolated Git worktrees
are reserved for unattended Faultline product automation making automated code
changes, as specified in `AGENTS.md`.
