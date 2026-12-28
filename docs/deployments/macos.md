# macOS Device Installer Deployment

Scope: signed and notarized Faultline Device `.pkg` releases for one native Mac
architecture.

Read and follow, in order:

1. [`device-release.md`](device-release.md)
2. [`../macos-agent-testing-constitution.md`](../macos-agent-testing-constitution.md)

The constitution is mandatory and is the authoritative macOS testing and
evidence contract.

## Pre-package

- Build and test natively on the target architecture.
- Run `npm run test:macos:package`.
- Run `npm run check`.
- Complete the constitution's three-minute production-shaped source-runtime
  acceptance before creating a `.pkg`.
- Confirm the expected Developer ID Application and Developer ID Installer
  identities and ten-character team identifier are present in the login
  Keychain. Pre-authorize `codesign` access once; do not export the identities
  or create a separate signing Keychain.
- Use exactly one complete notarization credential set. Prefer the saved
  notarytool profile; do not print or copy its credentials.

Use the normal Keychain search for signing preflight:

```text
security find-identity -v -p codesigning
security find-identity -v -p basic
xcrun notarytool history --keychain-profile faultline-notary
```

Use your own Apple developer team. Set `APPLE_KEYCHAIN_PROFILE` to your
local notarytool profile if using Keychain credentials. Verify the Application
and Installer identities belong to that team before each release.

Do not restrict identity discovery to an explicit `login.keychain-db` or
`System.keychain` file. A file-scoped lookup can omit identities available to
the normal signing search. Do not request credential restoration based on
that lookup alone, and do not add a `codesign --keychain` override.

## Build

Use the protected builder:

```text
FAULTLINE_COMPATIBLE_FROM=<installed-version>,<version> \
FAULTLINE_MINIMUM_RETAINED_VERSION=<installed-version> \
npm run release:device -- <version>
```

Do not invoke electron-builder directly. Record both Apple submission IDs and
wait for accepted terminal results.

## Verify

Independently verify the finished `.pkg` with:

- `shasum -a 256`;
- `pkgutil --check-signature`;
- `spctl -a -vv -t install`;
- `xcrun stapler validate`;
- architecture and hardened-runtime validation; and
- package-expanded payload comparison.

## Upgrade acceptance

Restore and record a clean compatible baseline before invoking Installer.
Immediately before the invocation, warn the user of the exact administrator
prompt count and state that it is solely for `/usr/sbin/installer`.

Use one Installer invocation. Do not automatically retry after failure. Then
complete every identity, launchd, process, WebSocket, repository-discovery,
restart, and sustained-health check in the constitution.

## Publish

Use the existing per-platform publisher for the exact accepted macos artifact
when publication is authorized. For a private rollout, stage it with
`--candidate-device <device-id>` and verify that only the selected Device can
access the candidate. A separate build ID or three-platform release group is
not required by the current process.

After stable publication, compare the public `.pkg` digest with the locally
accepted digest. This action does not deploy or restart the Hub.
