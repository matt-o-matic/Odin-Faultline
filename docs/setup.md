# Set up Faultline

A **Hub** collects incidents and serves the console and installer downloads.
A **Device** is a computer running either or both of these roles.

- **Intake** reads configured logs or Application Insights and sends observations.
- **Developer** checks for duplicates and runs approved investigations against
  trusted repositories in isolated worktrees.

For a local trial, complete step 1. To make installers available, complete
steps 2–4 once per Hub and release. If your administrator already hosts
signed installers, [start with step 5](#5-install-and-pair-each-device).

## 1. Try the local stack

Install Node.js 22 or newer, npm, Git, Python 3 and the native build tools for
your OS. The native identity module builds during `npm ci`.

| Build machine | Additional tools |
| --- | --- |
| macOS | Xcode Command Line Tools. For release builds use Xcode with the Apple signing and notarization tools. |
| Windows | Visual Studio Build Tools with Desktop development with C++ and a Windows SDK. For release builds also install the .NET 8 SDK. |
| Debian or Ubuntu | `build-essential`, `libtss2-dev` and `pkg-config`. Installed clients include the TSS runtime. |

Clone the repository and run [the commands in the README](../README.md#local-development).
Use an account with no existing Faultline services on ports 9680–9683.
Set `FAULTLINE_SOURCE_FOLDERS` in the launching shell to a dedicated source
directory. Separate multiple roots with `:` on Unix or `;` on Windows.
Keep `GITHUB_WRITE_MODE=dry-run`. Dry runs can still edit an isolated worktree
and run commands, so start with a test repository.

Open <http://127.0.0.1:9680> and create the local administrator. The broker
responds at <http://127.0.0.1:9681/health>. Intake and Developer use protected
loopback endpoints on 9682 and 9683. Optionally run `npm run seed` in a second
terminal. Follow the [first incident walkthrough](user-guide.md#try-the-console)
to check the results. Stop the stack with Ctrl+C before starting installed services.

The broker optionally reads a root `.env` file. See [the example](../.env.example).
Export settings for other processes in the shell that launches npm. Keep all
credentials outside Git. The development Electron shell has no embedded
release trust and cannot enroll a machine. A new Hub has an empty catalog.

## 2. Prepare one shared Hub

For a cloud installation, follow the [Azure](deployments/azure.md) or
[AWS](deployments/aws.md) migration guide before building installers.

Use the [Hub deployment checklist](deployments/hub.md) and
[operations runbook](operations.md). Configure your own site and accounts
in a private deployment checkout. The reference profile uses reserved example
domains. Never point a client at them. Use the same reachable HTTPS origin
for sign-in, pairing, the broker WebSocket and downloads. Check sign-in
and **Devices → Install Device** before building. Keep the Hub separate from
your build machines and use a separate host for Intake if the Hub uses 9682
for the identity provider.

## 3. Build the three installers

Read the [common release gates](deployments/device-release.md) and
[versioning policy](deployments/device-versioning.md) first. Use the same
verified source commit and product version for every platform. On each build
machine run `npm ci`, the relevant tests and `npm run check`. Complete the
platform's pre-package runtime checks before invoking a builder.

Generate one Ed25519 release key pair on a protected build machine. Use **new
paths** outside the checkout. The generator overwrites existing files.
Back up the keys securely and reuse the same signing identity across builds.
The publication tool needs the public key. Never copy the private key to the Hub.

```sh
npm run release:keygen -- /secure/faultline-private.pem /secure/faultline-public.pem
```

Set the following in the protected build environment. Substitute your real
Hub URL, absolute file paths and approved version. The sample shows a first
installation. For upgrades, list all tested source versions plus the new
version in `FAULTLINE_COMPATIBLE_FROM`, comma-separated, and set the minimum
retained version to a member of that list. Restrict the private file to the
builder account (mode 0600 on Unix, private ACL on Windows).

```sh
export VERSION=0.2.0
export FAULTLINE_BROKER_ORIGIN=https://faultline.example.com
export FAULTLINE_DEVICE_RELEASE_SIGNING_KEY_ID=release-1
export FAULTLINE_DEVICE_RELEASE_SIGNING_PRIVATE_KEY_FILE=/secure/faultline-private.pem
export FAULTLINE_DEVICE_RELEASE_SIGNING_PUBLIC_KEY_FILE=/secure/faultline-public.pem
export FAULTLINE_COMPATIBLE_FROM="$VERSION"
export FAULTLINE_MINIMUM_RETAINED_VERSION="$VERSION"
```

### macOS

Build on a Mac matching the target architecture. Follow the
[macOS playbook](deployments/macos.md) and the
[macOS testing constitution](macos-agent-testing-constitution.md), including
`npm run test:macos:package` and the sustained source-runtime checks.
Set `FAULTLINE_MACOS_TEAM_ID`, `FAULTLINE_MACOS_APPLICATION_IDENTITY` and
`FAULTLINE_MACOS_INSTALLER_IDENTITY` to your team and its Developer ID
identities. Configure one notarization method, such as a local
`APPLE_KEYCHAIN_PROFILE`. Build and validate the signed, notarized `.pkg`.

```sh
npm run release:device -- "$VERSION"
```

### Windows

Use a Windows build machine with a trusted Authenticode certificate. Follow
the [Windows playbook](deployments/windows.md). Supply your own certificate
thumbprint through the protected environment. Alternatively configure
`WIN_CSC_LINK` using your signing setup. PowerShell equivalents for the common
settings and the interactive `.exe` build follow.

```powershell
$version = "0.2.0"
$env:FAULTLINE_BROKER_ORIGIN = "https://faultline.example.com"
$env:FAULTLINE_DEVICE_RELEASE_SIGNING_KEY_ID = "release-1"
$env:FAULTLINE_DEVICE_RELEASE_SIGNING_PRIVATE_KEY_FILE = "C:\secure\faultline-private.pem"
$env:FAULTLINE_DEVICE_RELEASE_SIGNING_PUBLIC_KEY_FILE = "C:\secure\faultline-public.pem"
$env:FAULTLINE_COMPATIBLE_FROM = $version
$env:FAULTLINE_MINIMUM_RETAINED_VERSION = $version
$env:FAULTLINE_WINDOWS_CERTIFICATE_SHA1 = "<40-character signing certificate thumbprint>"
npm run release:device -- $version
```

For a Windows ARM64 cross-build set
`FAULTLINE_DEVICE_RELEASE_TARGET_ARCHITECTURE=arm64`, run
`npm run test:windows:arm64-build` first and test on the target hardware.

### Linux

Follow the [Linux playbook](deployments/linux.md). On a native Linux builder,
run `npm run release:device -- "$VERSION"`. For Linux x64 from a Mac or Windows
machine with Docker, use the disposable Linux builder instead. It targets
`linux/amd64`. Use a native ARM64 builder for Linux ARM64.

```sh
npm run release:device:linux -- "$VERSION"
```

Validate the self-contained `.run` on the target with OpenSSL, systemd and the
required hardware identity provider. No desktop environment is needed.

## 4. Populate the download list

Inspect each `data/device-releases/<platform>/<architecture>/<version>/`
directory. Keep the installer, update archive and `release.json` together.
Record the hashes. Verify platform signatures, install and upgrade behavior,
stable connectivity, restart and identity preservation per the playbooks.
For a new deployment use a separate acceptance environment and retain your
tested baseline. Building alone never uploads an installer.

From a publication workstation with the approved SSH profile, configure
`FAULTLINE_DEVICE_RELEASE_SIGNING_PUBLIC_KEY_FILE` with the matching absolute
public-key path. Transfer each verified directory unchanged to that workstation.
Publish only accepted, non-prerelease versions. For example, with these three
architectures and the version above, run each applicable command once.

```sh
npm run release:device:publish -- "data/device-releases/macos/arm64/$VERSION"
npm run release:device:publish -- "data/device-releases/windows/x64/$VERSION"
npm run release:device:publish -- "data/device-releases/linux/x64/$VERSION"
```

These commands transfer artifacts to the configured Hub over SSH. **Stable
installer downloads can be public even if the Git repository is private.**
Keep test artifacts offline or use `--candidate-device <device-id>` for an
existing enrolled test Device. Prereleases require that option and never
populate the new-Device catalog.

In **Devices → Install Device**, select each OS and architecture. Confirm
the version, downloaded size and SHA-256 against the accepted artifact.
The installers can now wait for users without any pairing credentials.

## 5. Install and pair each Device

1. Sign in to the Hub and open **Devices → Install Device**. Download the
   matching installer and verify it against the publisher's digest.
2. Choose Developer, Intake or both. Select **Create pairing key** for that
   computer when ready. A key expires after 24 hours. Keep it out of logs,
   commands and screenshots. Use a fresh key for each machine.
3. Run the installer as the person who will own the Developer account.
   Follow the elevation prompts for the selected roles. Enter the key in
   the manager or hidden Linux prompt.

| System | Installation | What should start |
| --- | --- | --- |
| macOS | Open the signed `.pkg`, finish Installer, then open Faultline from Applications. | Menu-bar manager, Developer LaunchAgent and/or Intake LaunchDaemon |
| Windows Desktop Experience | Run the signed `.exe` interactively and open Faultline from the tray. | Developer scheduled task and/or Intake Windows service |
| Linux | In a terminal, make the `.run` executable, verify it, then launch it as the owning user. | Developer systemd user unit and/or Intake system service |

Example on Linux, using the actual downloaded filename.

```sh
installer=./faultline-linux-x64-0.2.0.run
chmod +x "$installer"
"$installer" --verify-only
"$installer"
```

Do not run the whole Linux installer with sudo. Keep the Developer user logged
in. Check the local manager for diagnostics, then confirm each machine appears
once in **Devices**, with the expected roles, versions and connected status.
Restart each role and verify the same Device reconnects.

## 6. Make the roles ready for work

- **Developer** — Install and authenticate Git, GitHub CLI (`gh auth login`),
  T3 Code, T3 Connect and the provider CLIs as the service owner. T3 must
  report orchestration protocol 2. Use **Devices → Developer** to check engine
  accounts. The default endpoint is `http://127.0.0.1:3773`. For custom settings,
  put [t3-settings.json](../code-thing.md) beside the Developer identity under
  the data directory below. Reference an owner-only token file by absolute path.
  Never put a raw token in the settings file.
- **Repos** — Map a test repository, its allowed source roots and trusted
  verification commands. Verify checkout discovery or explicitly choose a
  configured destination. Confirm **Publication → Mode → Dry run** on
  the repository. A live run can create an issue before the PR decision.
- **Intake** — In **Sources**, map a PM2 log, flat file or Application Insights
  source to the repository and assign the correct Device. Send a new synthetic
  error. Confirm it arrives in **Incidents** and repeated observations group
  together before enabling live publication.
- **Odin** — Optionally open **Settings → Odin ingestion → Add Odin project**.
  Enter your tenant, project, repository and HTTPS Bug Reporter origin.
  Follow [Odin ingestion](odin-ingestion.md) for the source key and API.

| OS | Default Developer data directory |
| --- | --- |
| macOS | `~/Library/Application Support/Faultline/data/developer` |
| Windows | `%LOCALAPPDATA%\Faultline\data\developer` |
| Linux | `~/.local/share/faultline/data/developer` or `$XDG_DATA_HOME/faultline/data/developer` |

If the list is empty, check the Hub, version, architecture and publication
status. If enrollment stalls, check time synchronization, platform key
availability, HTTPS certificate trust and WebSocket forwarding. Avoid deleting
identity files. Use the [operations runbook](operations.md) for recovery.

Next, [test a paired Intake endpoint](administration.md#test-intake-without-starting-an-investigation),
[inspect a run](user-guide.md#inspect-and-steer-a-run) or
[diagnose a blocked launch](troubleshooting.md).
