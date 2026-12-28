# Device Release Deployment

This is the common deployment contract for all three Faultline Device
installers:

- Windows `.exe`;
- macOS `.pkg`; and
- Linux `.run`.

Read and follow [`device-versioning.md`](device-versioning.md). Use the implemented version-based release process for each authorized platform.

Read this document before the platform playbook:

- [`windows.md`](windows.md)
- [`macos.md`](macos.md)
- [`linux.md`](linux.md)

This procedure does not deploy Hub code, containers, database migrations, or
web assets. Hub deployment is governed by [`hub.md`](hub.md).

For current internal pre-1.0 work, `../../Deploy.md` defines the shorter
iteration path and takes precedence over the full certification gates below.

## Common release gates

Before building any installer:

1. Use the intended release train and candidate version. Failed attempts reuse
   that candidate as described in `device-versioning.md`. Record the exact source revision. Separate build IDs and a
   coordinated three-platform release group are not prerequisites.
2. For operator-guided or assistant-led release work, use the primary checkout
   at the exact committed revision to release. Do not create or use a Git
   worktree. Confirm the primary checkout is clean and the revision is pushed
   before building. Only unattended Faultline product automation may perform
   its automated code changes in an isolated Git worktree, as required by
   `AGENTS.md`.
3. Classify every changed Device surface: Developer, Intake, supervisors,
   lifecycle, updater, native identity, local manager, broker fabric, and
   packaging.
4. Add focused regression coverage for every escaped defect.
5. Run the relevant narrow tests, then `npm run check`.
6. Run the exact agents and supervisors intended for the package on the target
   OS or an explicitly documented native acceptance host.
7. Exercise production-shaped configuration and workloads. Filesystem,
   child-process, service, and network changes require realistic scale and
   resource-behavior evidence.
8. Verify sustained health, stable broker WebSockets, bounded child processes,
   clean shutdown, child reaping, and endpoint-port release.

The full suite is necessary but not sufficient. Do not build an immutable
installer until the platform's pre-package runtime acceptance passes.

The protected build environment must set `FAULTLINE_COMPATIBLE_FROM` to the
explicit upgrade sources plus the candidate version and must set
`FAULTLINE_MINIMUM_RETAINED_VERSION` to one of those versions. Missing or
inconsistent coordinates are release-blocking errors.

When an installed contract-1 Device must cross a broker-contract boundary in
one update, set `FAULTLINE_MINIMUM_BROKER_CONTRACT_VERSION=1`. The builder
keeps the current contract as the maximum and signs the bridge manifest with
the contract-1 payload format so the installed verifier can authenticate it.
Do not set this for a release that has not passed contract-1 upgrade testing.

## Common artifact contract

Every platform build produces one installer and one update
archive. The current builder stores legacy coordinates under:

```text
data/device-releases/<platform>/<architecture>/<product-version>
```

Record the platform, architecture, version, source revision, and artifact
digests with each attempt's evidence. Accepted artifacts are preserved. Failed
attempts may be replaced under the same intended candidate after their bytes
and evidence are retained separately. A build tool's overwrite guard is not a
reason to increment the version; archive the failed attempt first.

The installer and update archive must contain the same complete Device
component set. Before installation, independently verify:

- release coordinate, target platform, architecture, and compatibility list;
- Ed25519 release-manifest signature and every component hash;
- installer signature required by the target platform;
- update-archive and installer SHA-256 hashes; and
- absence of tenant, enrollment, provider, or API secrets.

Use only the protected file-based release-signing key input. Never place a
private signing key on the Hub or print signing material.

## Common upgrade acceptance

Test the immutable installer from a declared compatible baseline before
publication. Record the baseline version, Device ID, endpoint IDs, identity
hashes, installed roles, service state, and endpoint-port owners.

After upgrade, prove:

- Device ID, endpoint IDs, credentials, identity roots, and installation
  ownership are preserved;
- every installed role and the local manager run the intended version;
- no previous-version or source-built process remains;
- every role has sustained health and a stable broker connection;
- stop, restart, and port-reclaim behavior work; and
- rollback works when lifecycle, updater, or rollback behavior changed.

Installer completion alone is not acceptance.

## Authorization prompts

Before an operation that will request elevation, state the exact expected prompt
count and purpose. Do not issue concurrent or automatic retry prompts. If an
unexpected prompt appears, stop and diagnose before retrying.

## Quarantine

Any failed runtime, packaging, signature, installation, identity, service,
connection, sustained-health, rollback, or publication check rejects that
attempt's artifacts. Preserve them and the failure evidence separately; do not
install them elsewhere. Correct the defect, add a regression test, and rerun
the applicable acceptance checks using the same intended candidate version.
Follow `device-versioning.md` for version advancement and platform alignment.

## Publication

For passwordless upgrade acceptance, a signed candidate may first be staged in
the authenticated private canary store for exactly one selected Device. Private
canary bytes must not appear in the public catalog or public download routes.
The selected Device must use the normal whole-Device updater and rollback path.

Publication is a Device-artifact transfer, not a Hub deployment. Use the
existing `npm run release:device:publish -- <release-directory>` command for
accepted platform artifacts when stable publication is authorized. Private
canary staging uses `--candidate-device <device-id>` and does not publish the
candidate in the stable catalog.

After publication, compare every public artifact's length and digest with its
locally accepted artifact. Publishing a Device release does not authorize a
Hub restart, Hub code deployment, database migration, Device mutation, or
rollout promotion. Coordinated release groups remain future tooling work.
