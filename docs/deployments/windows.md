# Windows Device Installer Deployment

Scope: signed interactive Faultline Device `.exe` releases for Windows.

Read [`device-release.md`](device-release.md) first. This procedure does not
deploy Hub code.

## Pre-package

- Run focused DPAPI, CNG/TPM, service-host, scheduled-task, supervisor,
  lifecycle, updater, and rollback tests for the changed surfaces.
- Run `npm run check`.
- For ARM64, run `npm run test:windows:arm64-build` on a Windows x64 build
  station and retain its architecture and checksum evidence.
- Exercise the exact Developer and Intake payloads on the target Windows
  architecture with production-shaped configuration.
- Verify sustained health, stable broker WebSockets, bounded child behavior,
  service/task restart, and port release before packaging.

Cross-build inspection does not replace native install, TPM, service, UAC,
upgrade, uninstall, and rollback acceptance on the target architecture.

## Build

Run the protected Device builder natively for the target release:

```text
npm run release:device -- <version>
```

The build must use the configured Authenticode identity and reject unsigned or
ad-hoc output. Verify PE architecture, bundled Node architecture, native
dependencies, manifest hashes, and Authenticode trust independently.

## Upgrade acceptance

Record a compatible baseline's Device ID, endpoint IDs, identity evidence,
installed roles, scheduled task, system service, process trees, and port
owners. Before invoking the installer, warn the user of the exact expected UAC
prompt count and purpose.

Use one installer invocation. Verify preserved identity, active version,
Developer scheduled-task ownership, Intake service state, stable broker
connections, repeated health probes, restart behavior, rollback, and uninstall
behavior required by the changed surfaces.

## Publish

Use the existing per-platform publisher for the exact accepted windows artifact
when publication is authorized. For a private rollout, stage it with
`--candidate-device <device-id>` and verify that only the selected Device can
access the candidate. A separate build ID or three-platform release group is
not required by the current process.

After stable publication, compare the public `.exe` digest with the locally
accepted digest. This action does not deploy or restart the Hub.
