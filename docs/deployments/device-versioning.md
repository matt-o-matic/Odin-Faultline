# Device release versioning

Status: current operating procedure. Updated by operator direction on September 20, 2026.

## Current release identity

The implemented builder, catalog, private canary store, and updater identify a
Device release by platform, architecture, and version. Use that existing
workflow for authorized rollouts. A separate build ID or coordinated release
group is not required.

The current product train is `0.2.0`. A candidate such as
`0.2.0-candidate.27` identifies the intended release, not each build or retry.
Keep that version while correcting, rebuilding, and verifying it. A failed
build, upload, installation, or acceptance check does not consume a candidate
number. Uploading bytes to the Hub alone does not establish a working release.

Advance the candidate only after the intended release is verified to work and
successfully published to the Hub, and another release is being prepared for
publication. Keep Mac and Linux on the same intended candidate. A Linux fix or
retry does not require rebuilding or releasing a working Mac package.

Record the source commit and artifact digests for every attempt. Preserve
failed artifacts and evidence separately before replacing that platform's
failed candidate bytes. Do not distribute failed bytes. Accepted platform
artifacts remain unchanged when another platform needs correction. The
operator may explicitly direct replacement or version alignment of an already
staged candidate; record that exception and verify the resulting installation.

Keep the product train unchanged while testing candidates. Use a patch version
for a correction after a product release has shipped. `1.0.0` remains an
explicit product-readiness decision.

## Private canary rollout

Build with the existing platform release command and the protected signing
key. Set the explicit compatible baseline versions and minimum retained
version required by the common release procedure.

Stage the exact verified bytes with:

```text
npm run release:device:publish -- <release-directory> --candidate-device <device-id>
```

The authenticated private store must restrict downloads to that enrolled
Device. Candidate bytes must remain outside the public catalog and public
download routes. Select the candidate version through the existing canary
staging command. Use the normal whole-Device updater and rollback path.

Verify the installed version, identity preservation, service health, broker
connections, and accurate reporting before advancing to another Device.
Linux and macOS may be tested and rolled out sequentially. An unrequested
Windows build does not block this private rollout.

## Failure and publication

Retain failed artifacts and their evidence, correct the defect, and repeat the
applicable checks under the same intended candidate version. Replace only the
failed platform's staged artifacts. Never install rejected bytes elsewhere or
describe a build or upload as a successful release before runtime and upgrade
acceptance pass.

Linux does not require Apple signing, notarization, or a Mac release. Its
existing updater still verifies release-manifest and artifact signatures;
those integrity checks are separate from macOS code and installer signing.

Stable publication requires explicit scope and accepted platform artifacts.
Private staging is not stable publication. Continue to use the implemented
per-platform publisher when stable publication for that platform is authorized.

## Future release tooling

Separate build IDs, shared release-group metadata, and atomic three-platform
publication are proposed improvements. They are not implemented prerequisites
and must not block use of the current release process. Introduce them only as
separately approved engineering work, with an installed-agent migration plan.
