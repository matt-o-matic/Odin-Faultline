# Linux Device Installer Deployment

Scope: self-contained Faultline Device `.run` releases for Linux.

Read [`device-release.md`](device-release.md) first. This procedure does not
deploy Hub code.

## Pre-package

- Run focused lifecycle, ownership, service-manager, and rollback tests for the
  changed surfaces.
- Run `npm run check`.
- Exercise the exact Developer and Intake payloads on the target architecture.
- For WSL acceptance, test without assuming a usable user D-Bus session.
  `systemctl --user` failure must not make an otherwise supported offline
  upgrade impossible.
- Verify atomic status/identity writes do not require an ownership change that
  the Device owner cannot perform.
- Confirm sustained health, stable broker WebSockets, bounded child behavior,
  service restart, and port release.

## Build

On Windows or macOS, use the pinned disposable Linux builder:

```text
npm run release:device:linux -- <version>
```

The builder must disable networking in the release container, verify the
finished artifact, and remove its exact temporary container and image. On a
native protected Linux builder, follow the same signed manifest and artifact
contract.

## Verify and upgrade

Verify before installation:

```text
./faultline-linux-<architecture>-<version>.run --verify-only
```

Run an in-place upgrade as the Device-owning user:

```text
./faultline-linux-<architecture>-<version>.run --upgrade
```

Do not use `sudo` for the whole installer. If Intake requires a privileged
lifecycle operation, the package may request only that bounded elevation.
Verify identity preservation, the active version, system and user service
state, WSL behavior when applicable, broker connections, repeated health
probes, and rollback.

## Publish

Use the existing per-platform publisher for the exact accepted linux artifact
when publication is authorized. For a private rollout, stage it with
`--candidate-device <device-id>` and verify that only the selected Device can
access the candidate. A separate build ID or three-platform release group is
not required by the current process.

After stable publication, compare the public `.run` digest with the locally
accepted digest. This action does not deploy or restart the Hub.
