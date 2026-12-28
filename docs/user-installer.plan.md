# Faultline user installer plan

Status: implementation-ready requirements and execution plan\
Last updated: 2026-07-23\
Implementation authorization: **granted on 2026-07-23**

This document defines the planned installation, enrollment, local-management,
update, repair, and removal experience for Faultline Developer and Intake
agents. It is a requirements plan, not authorization to begin implementation.
The decisions behind it are recorded in
[`user-installer.qna.md`](user-installer.qna.md).

## 1. Product boundary

Faultline must be installable and operable on Windows, macOS, and Linux from
the first supported release. Cross-platform support is not a later enhancement.
Each platform ships native `x64` and `arm64` artifacts. Faultline does not
support 32-bit operating systems or processors.

### 1.1 Operating-system support lifecycle

Faultline uses a rolling operating-system support policy:

- **Windows:** editions still receiving vendor security updates, including
  supported Windows Server and Windows Enterprise LTSC releases, only when a
  graphical Desktop Experience is available. Windows Server Core and other
  headless Windows installations are not supported.
- **macOS:** the current major release and the previous two major releases.
- **Linux:** supported Ubuntu LTS, Debian stable, and RHEL-compatible releases.
  Other modern `systemd`/`glibc` distributions are best-effort rather than part
  of the guaranteed support matrix.

CI and release documentation maintain the concrete version-by-architecture test
matrix that satisfies this policy for each Faultline release. Version numbers
are not frozen in this requirements plan.

The product uses:

- one generic installer per supported platform and architecture;
- one local management experience;
- two independently supervised agent services:
  - **Developer**, which investigates and repairs repository problems; and
  - **Intake**, which monitors configured telemetry sources.

An installation may contain Developer, Intake, or both. When both are selected,
the installer creates and manages two distinct service identities beneath one
physical Device record.

The broker remains separately deployed infrastructure. Its installation may
require administrator or operator expertise; this consumer-friendly installer
scope applies to Developer and Intake devices.

## 2. Platform experiences

### 2.1 Windows

- The distribution artifact is a signed interactive `.exe` installer.
- Developer runs in the background while its owning user is logged in. Intake
  runs in the background with machine startup.
- A system-tray application exposes status and opens the full local management
  interface.
- The tray application starts when the owning user logs in by default. A local
  preference may disable only the tray UI's autostart; it does not stop or
  disable either agent service.
- The installer begins as the current user and requests UAC elevation only for
  machine-level Intake installation or another privileged operation.
- Developer runs as the installing/owning user so it can use that user's
  locally authenticated engines and provider tools.
- Intake runs as a machine-level service.
- Windows requires a graphical desktop. Faultline does not provide a headless
  Windows management path and does not support Windows Server Core.

### 2.2 macOS

- The distribution artifact is a signed and notarized `.pkg` installer.
- Developer runs as a background agent while its owning user is logged in.
  Intake starts as a machine-level background agent.
- A menu-bar application exposes status and opens the full local management
  interface.
- The menu-bar application starts when the owning user logs in by default. A
  local preference may disable only the menu-bar UI's autostart; it does not
  stop or disable either agent service.
- Native administrator authorization is requested only for machine-level
  Intake installation or another privileged operation.
- Developer runs in the owning user's context; Intake runs at the machine
  level.

### 2.3 Linux

- Linux is daemon-first and must be fully installable, diagnosable, repairable,
  updatable, and removable on a machine with no X11 or Wayland environment.
- The interactive local experience is a TUI.
- Developer starts automatically when its owning user logs in, and Intake starts
  automatically with the machine. The TUI and CLI are launched only on demand.
- A scriptable CLI supports at least:
  `faultline status`, `faultline logs`, `faultline doctor`,
  `faultline update`, `faultline repair`, `faultline remove`, and
  `faultline enroll`.
- An optional graphical shell may be supplied, but no required workflow may
  depend on it.
- Developer runs as the owning user. Intake runs as a system service and uses
  `sudo` or another native privilege mechanism only where required.
- The Linux distribution artifact is a self-contained `.run` installer.

### 2.4 Local authorization

Faultline does not create a separate local administrator password.

- Ordinary local management trusts the authenticated operating-system session.
- Privileged operations use the platform's native elevation mechanism.
- Hub access remains independently protected by the hub's OIDC identity.

### 2.5 Developer session lifetime

For the first release, Developer operates only while its owning user has an
active operating-system login session. Locking the session does not stop
Developer, but logging out does. Faultline does not add stored user passwords,
system-account credential copies, or a separate always-on identity to keep
Developer running after logout.

When the owner is logged out, the broker reports Developer as offline and does
not assign work to it. Intake remains independent and continues running at
machine scope.

## 3. Authority boundary

The local management interface controls only the local machine:

- enrollment and connection health;
- installed roles;
- local source and checkout roots allowed by the device;
- local filesystem permissions;
- engine and provider authentication/readiness status;
- logs and diagnostics;
- update state and history;
- repair, role removal, and device removal.

The hub is the sole authority for operational configuration:

- telemetry sources;
- source-to-repository associations;
- repository policy;
- investigation policy and priority;
- station concurrency;
- desired agent version and rollout ring;
- other broker desired state.

Installing a role does not authorize that role to accept operational work until
enrollment has finalized and the broker has activated it.

## 4. Installer delivery

### 4.1 Immutable platform artifacts

Faultline uses immutable, conventionally platform-signed installers. It does
not build a newly signed executable containing a tenant secret for every
download.

The normal installer embeds the production hub address. A custom hub address is
an advanced development, staging, or future private-deployment option and does
not appear in the ordinary production flow.

The hub presents a download dialog that:

- defaults to the browser-detected operating system and architecture;
- allows the administrator to choose another platform for cross-download and
  transfer to a target machine; and
- provides the corresponding generic signed installer.

The selector offers native `x64` and `arm64` downloads for every supported
platform. It does not offer 32-bit artifacts.

The generic installer remains available after installation for repair, adding a
role, and re-enrollment. It does not delete itself.

The first-release package formats are:

- a signed interactive `.exe` for Windows;
- a signed and notarized `.pkg` for macOS; and
- a self-contained `.run` for Linux.

Enterprise-specific MSI, MDM, or equivalent managed-deployment packaging may be
added later without changing the Device enrollment model. Those additional
formats are not a first-release requirement.

### 4.2 Pairing-key experience

The standard production installer asks the user for only a pairing key.

- A tenant administrator creates the key in the hub.
- The key has a fixed 24-hour lifetime; the UI does not offer duration choices.
- The key must be valid when the installer begins the exclusive reservation.
  Once that reservation and setup-scoped session have been established, the
  original key may expire without interrupting an installation that continues
  making progress.
- The key is bound to the tenant and the requested role set: Developer, Intake,
  or both.
- The hub may display the key repeatedly until it expires, is revoked, or is
  successfully consumed.
- The hub supplies an obvious Copy action.
- GUI installers accept pasted input. TUI input is hidden.
- The key must not be accepted through command-line arguments, environment
  variables, process titles, or other channels likely to leak it.

### 4.3 First-release network boundary

Agents connect directly to the configured hub over outbound HTTPS and
WebSocket, with the documented HTTPS long-poll fallback.

The first live production hub is the single origin
`https://faultline.example.com`: `/` serves the authenticated portal,
`/api/*` routes to the broker, and signed release downloads remain on the same
origin. Agents never connect directly to the internal `9680` or `9681`
listeners. The complete deployment contract is
[`deployments/hub.md`](deployments/hub.md).

The first release does not support:

- explicit HTTP or SOCKS proxy configuration;
- a Faultline-managed custom certificate-authority workflow; or
- restricted-network relays, gateways, or offline command transport.

Faultline always validates the hub certificate using the operating system trust
store. It provides no SSL/TLS certificate-validation override and no
accept-any-certificate mode. An administrator who uses a private or custom
certificate authority must establish that trust through the operating system
outside Faultline before enrollment.

The broker cannot use desired state or another command to weaken agent-side
certificate validation.

## 5. Enrollment transaction

Enrollment is a two-phase transaction. Possession of the pairing key alone does
not activate an agent.

### 5.1 Reservation

The first eligible machine to begin enrollment reserves the key to its device
identity and installation key. The reservation is exclusive and renewable
while installation makes progress. The initial lease is 30 minutes, and each
accepted progress/renewal request extends it by another 30 minutes.

A tenant administrator can inspect and release a stuck reservation. A second
machine cannot use the reserved key.

### 5.2 Setup-scoped session

The broker grants only setup-scoped access while enrollment is incomplete. The
device cannot:

- receive or claim operational tasks;
- obtain operational desired state beyond setup requirements;
- submit production telemetry;
- begin investigations;
- perform provider writes; or
- represent itself as an active endpoint.

During this phase, the installer:

1. establishes the device identity and protected installation key;
2. installs the selected services using the correct privilege boundary;
3. configures automatic startup and local supervision;
4. proves that the selected services can start;
5. completes local health checks;
6. establishes authenticated and encrypted broker communication; and
7. records the strongest device-assurance evidence available.

### 5.3 Finalization and consumption

The pairing key is consumed only after every selected role has completed setup,
its service is supervised and healthy, device binding is established, and the
broker has accepted a signed completion.

Finalization atomically:

- consumes the pairing key;
- activates the Device;
- activates the successfully installed child endpoints; and
- permits delivery of applicable desired state and work.

If setup fails before finalization, the key is not consumed and installation
can resume while its reserved setup transaction remains valid. If the
reservation is canceled, released, or allowed to lapse after the original key
expires, a new key is required to start another transaction. A partially
installed service remains setup-only and cannot perform meaningful work.

For a pairing key that requests both roles, activation is all-or-nothing:

- If one role fails, a successfully installed role remains setup-only and
  cannot accept work.
- Completed setup steps are retained in resumable installation state across
  installer restarts and operating-system reboots.
- The user can retry or repair the failed role without repeating successful
  steps.
- Neither role becomes active until both pass health checks and the broker
  finalizes them atomically.
- Canceling installation removes the staged components and releases the pairing
  reservation.
- Changing the request from both roles to one requires canceling the original
  transaction and obtaining a new role-specific key from the hub. The installer
  cannot silently narrow the authorization encoded by a pairing key.

## 6. Device identity and assurance

### 6.1 Tiered assurance

Enrollment uses the strongest supported tier:

1. **Standard hardware-bound assurance** — a non-migratory installation key
   created and exercised through the platform's supported secure-hardware API:
   TPM-backed key storage on Windows and Linux, or Secure Enclave-backed key
   storage on macOS.
2. **Reduced assurance** — an OS-protected software installation key plus an
   OS-bound composite device identity when the platform cannot produce a usable
   non-migratory hardware-backed key.

Possession of an exportable private key by itself is not sufficient device
proof. The reservation and finalized identity must be bound to both the
installation key and the actual machine identity.

During the exclusive pairing-key reservation, the broker registers the Device
public key. Enrollment finalization and later authenticated sessions require
the Device to sign a fresh broker challenge. The broker also binds the Device
record to the privacy-preserving machine-attribute commitment described below.
Copied installer state cannot become the enrolled Device because another
machine cannot use the enrolled non-migratory private key.

Vendor-signed or TPM attestation evidence is an optional enhancement that the
broker records when the platform can provide it through the ordinary supported
API. It is not required for standard assurance or ordinary enrollment.
Specifically:

- macOS does not require App Attest, MDM enrollment, an ACME service, or another
  Apple-server dependency;
- absence of App Attest does not reduce a Mac's assurance tier; and
- a Mac that successfully creates and exercises its non-migratory Secure
  Enclave key receives standard hardware-bound assurance.

The reduced-assurance composite may use stable machine attributes available on
the platform. MAC addresses may contribute but are never authoritative on their
own. Raw hardware identifiers must not be retained by the broker. The client
derives a scoped identity using the invitation nonce or equivalent
privacy-preserving challenge before transmission.

Before reservation, the 24-hour pairing key authorizes the first machine that
successfully begins the transaction. Without pre-registering target hardware,
which Faultline does not require, vendor attestation could prove key origin but
could not determine which machine the tenant intended. After reservation, the
hardware-bound challenge key and device-attribute commitment prevent copied or
cloned installation state from assuming the enrolled identity.

This boundary protects enrollment against copied pairing state and later Device
impersonation. It does not claim that enrollment can make a locally privileged,
fully compromised operating system trustworthy.

### 6.2 Reduced-assurance warning

Lack of hardware-backed device verification does not block installation, but
the installer must show a blocking, stern warning that requires explicit
acknowledgment. The warning must explain that:

- the connection remains encrypted and authenticated;
- device identity is protected only by operating-system facilities;
- a privileged attacker or cloned system may be able to impersonate the
  device; and
- hardware with modern secure key storage is recommended.

The broker records the acknowledgment and the assurance tier.

Every hub representation of a reduced-assurance Device or child endpoint must
include a persistent insecure/reduced-assurance icon:

- the indicator appears next to every mention, not merely on the detail page;
- it uses a shared identity/status component so individual screens cannot omit
  it;
- it includes accessible text or a tooltip and does not depend on color alone;
  and
- it distinguishes reduced physical-device confidence from transport
  encryption failure.

No second hub approval is required after the warning is acknowledged.

### 6.3 Identity continuity and replacement

Device identity is not portable through disk cloning or machine replacement.

- A backup restore onto the same physical machine may retain the Device
  identity only when the protected Device key remains usable and fresh
  device-binding proof still validates.
- A clone, replacement machine, or operating-system reinstall that loses or
  invalidates either proof enters **Identity mismatch**.
- An identity-mismatched installation cannot reconnect as the original Device,
  receive desired operational state, or accept work.
- Recovery requires enrollment as a new Device with a new pairing key.
- The old Device becomes stale and can be force-removed through the normal
  abandoned-device workflow.
- The hub may record that the new Device historically replaces the old one, but
  the replacement receives a new security identity and credentials.

Changing a hostname or friendly name does not by itself create a new Device
identity. Every broker session uses a fresh challenge so restored state cannot
replay an old binding proof.

## 7. Device and endpoint model

A **Device** is the physical Faultline installation. It owns:

- the machine hostname reported by the agent;
- a separate friendly name that defaults to the hostname, can be edited during
  installation, and can later be renamed by a tenant administrator in the hub;
- platform and architecture;
- device binding and assurance tier;
- installer/manager release version;
- update history; and
- enrollment and security history.

The Device has independent child endpoints for Developer and Intake. Each child
endpoint owns:

- its own broker identity and credential;
- version and health;
- capabilities and readiness;
- task eligibility; and
- role-specific desired and observed state.

Version one supports at most:

- one Intake endpoint per Device; and
- one Developer endpoint per Device, tied to the installing operating-system
  user.

The domain model should not preclude future multiple Developer users on one
physical workstation, but that is not a first-release requirement.

## 8. Role readiness

Broker enrollment completes before secondary engine or provider accounts are
linked. Codex, GitHub, Claude, Jira, and future engines/providers are capability
dependencies, not installation credentials.

After installation:

- the Device and selected endpoints may be securely enrolled and active;
- Developer reports each engine/provider capability as ready, unavailable, or
  not configured;
- Developer is shown as **Not ready** for work requiring a missing capability;
  and
- the broker does not assign incompatible work.

Engine and provider credentials remain on the station and are managed by their
own login flows. The portal never collects those credentials.

## 9. Adding a role

A tenant administrator can add a missing role to an existing Device:

1. The hub creates a new 24-hour pairing key bound to the existing Device
   identity and only the missing role.
2. The user invokes the installed local manager or generic installer and pastes
   the key.
3. The local manager proves the existing Device identity.
4. It installs the new role with the correct user or machine privilege.
5. The broker adds and activates the new child endpoint after successful
   finalization.

Using this key on another machine must fail.

## 10. Repair, decommissioning, and removal

### 10.1 Repair

Repair is an identity-preserving, non-destructive maintenance operation. It
must preserve:

- the existing Device and child endpoint identities;
- the enrollment and broker pairing;
- local engine and provider logins;
- local roots, permissions, and other valid machine configuration; and
- broker desired and observed-state continuity.

Repair:

1. verifies the installed release and its signatures;
2. restores missing or corrupted Faultline components from a trusted signed
   release;
3. restores service registration, automatic startup, supervision, and required
   permissions;
4. validates local protected-key access and broker connectivity; and
5. runs role-specific and whole-Device health checks.

Repair must not silently create a replacement Device identity. Re-enrollment is
required only when the protected Device key is unusable or the broker has
revoked the Device. The local interface must explain which condition requires
re-enrollment rather than presenting it as an ordinary repair.

### 10.2 Hub-first removal path

The normal removal workflow begins with a tenant administrator in the hub. The
administrator may remove one endpoint role or uninstall the entire Device.

The administrator selects one of two execution modes:

- **Force uninstall now:** interrupt active operations and begin
  decommissioning immediately.
- **Finish active operations:** enter a pending-uninstall state, complete
  operations already in progress, and queue the uninstall to run immediately
  afterward.

In the pending-uninstall state, the Device accepts no new operational jobs and
the broker assigns it none. Apart from the already queued uninstall, the only
work-control command it accepts is **Cancel uninstall**, which returns it to
normal eligibility if local cleanup and credential revocation have not begun.
Heartbeat, status, and audit reporting continue while it drains.

The removal transaction is:

1. The broker sends the authenticated decommission command, its execution mode,
   and cleanup choices to the affected endpoint or Device.
2. The agent either interrupts active work or reaches the graceful completion
   boundary selected by the administrator.
3. The agent acknowledges decommissioning.
4. The broker revokes the affected endpoint credentials and records the
   decommissioning outcome.
5. A previously installed maintenance helper removes the affected software and
   the selected local data.

Removing one role leaves the Device, local manager, and other role intact.
Removing the Device decommissions both roles and removes the local manager.

Every online removal offers two independent local-data choices:

- **Remove Faultline worktrees**, default **off**.
- **Remove all other Faultline-owned metadata**, default **on**.

The metadata choice includes Faultline configuration, state, logs, caches,
buffers, and locally stored Device material. Retained Device keys remain
revoked and cannot reactivate the removed identity. Faultline never removes the
user's main repository checkouts or engine/provider credentials. Emergency
local removal exposes the same cleanup choices when the relevant files are
available.

The hub retains an audit tombstone after removal. It does not erase the
Device's security and administrative history.

For this workflow, **confirmed uninstall** means the agent authenticated,
acknowledged decommissioning, and had its broker credentials revoked. Faultline
cannot prove that every local file was physically erased after the agent lost
its identity. Local cleanup is best-effort after the security boundary has been
closed.

### 10.3 Offline and abandoned devices

An agent that stops reporting becomes **Stale** after the configured heartbeat
threshold. A tenant administrator can force-remove a stale endpoint or Device
without a confirmed local uninstall.

Force removal:

- immediately revokes the affected broker credentials;
- removes the endpoint or Device from active inventory;
- retains an audit tombstone; and
- prevents the old installation from reactivating or accepting work if it
  reconnects.

An operating-system reinstall, manually deleted installation, lost machine, or
other abandoned local state is recovered by force-removing the stale Device and
enrolling any replacement with a new pairing key.

### 10.4 Emergency local removal

Each platform retains its standard local uninstall path as an emergency
fallback. A local uninstall first attempts to notify the hub and revoke the
Device or role. If the hub is unreachable, it warns the user, removes the
software locally, and leaves a stale hub entry that a tenant administrator must
later force-remove.

## 11. Updates and rollback

The local management client, supervisors, Developer service, and Intake service
follow one broker-controlled signed release process.

- CI builds and signs compatibility-tested platform releases.
- The broker selects desired releases through canary and stable rollout rings.
- Routine updates require no local approval.
- Developer drains or safely checkpoints an active investigation before its
  restart.
- Intake buffers telemetry during its restart.
- The tray app, menu-bar app, TUI/CLI, supervisors, and installed services
  update as one Device release.
- Every updated component runs a post-update health check.
- If any required component fails validation, the whole Device rolls back to
  the previous compatible release.
- The local interface shows update progress, result, and history.
- An emergency update is an explicit tenant-administrator action with
  corresponding audit history.

The update artifact must be locally signature-verified before installation.
Broker authority to select a version does not authorize unsigned or tampered
code.

## 12. Local management information architecture

The same conceptual interface is presented through the Windows tray/full UI,
macOS menu bar/full UI, and Linux TUI/CLI. It must expose:

- Device identity, assurance tier, and broker connection;
- Developer and Intake installation, health, readiness, and version separately;
- engine/provider authentication status without displaying secrets;
- local roots and permission checks;
- current and pending update state;
- recent service logs and health failures;
- enrollment, add-role, repair, and removal actions; and
- diagnostics suitable for support.

Operational policy owned by the hub may be displayed read-only when useful, but
the local interface must not create a competing local configuration authority.

### 12.1 Support bundles

The target support-bundle design assumes that the platform redaction system is
available, even if delivery of that redaction system occurs in a later
implementation increment. The installer and local-manager design must not
permanently omit useful source-log evidence merely because redaction is not
implemented yet.

A support bundle may contain:

- platform, architecture, and Faultline component versions;
- installed-role, supervision, startup, and health state;
- enrollment, connection, update, rollback, and repair diagnostics;
- relevant broker communication metadata and non-secret configuration
  summaries;
- recent Faultline component logs; and
- monitored application-log samples relevant to the reported problem after
  platform redaction has been applied.

Credentials, access tokens, protected keys, and other authentication material
must never be included. Redacted monitored-log samples are ordinary support
evidence rather than a permanently separate attachment class.

Implementation uses a typed `SupportBundleRedactor` boundary. Until a production
redaction provider exists, support bundles remain available but omit monitored
application-log samples and report that redacted evidence is unavailable. They
must never treat raw content as already redacted.

### 12.2 Local notifications

Desktop notifications are reserved for conditions where local user attention
can change the outcome:

- enrollment or repair failure;
- a reduced-assurance acknowledgment or other local security decision;
- an unhealthy Developer or Intake service;
- lost engine or provider authentication;
- a required checkout-folder or local-permission decision;
- Intake buffer or disk pressure that risks telemetry loss;
- an update failure or automatic rollback; and
- the beginning or completion of Hub-initiated decommissioning.

Routine investigation activity, healthy reconnection, ordinary heartbeats, and
successful automatic updates remain visible in local history without generating
notifications.

## 13. Delivery plan

No phase begins until the user explicitly authorizes implementation.

### Phase 0 — Complete design readiness

- Produce platform-specific threat cases for device proof and setup-token
  handling.
- Define release acceptance tests.

### Phase 1 — Contracts and domain model

- Add Device, child endpoint, assurance, reservation, enrollment transaction,
  installed role, and Device release state contracts.
- Add setup-scoped broker authorization distinct from active agent
  authorization.
- Specify begin, renew, finalize, release, revoke, add-role, update-status, and
  rollback protocols.
- Define durable idempotency keys for every enrollment transition.

### Phase 2 — Broker and hub enrollment

- Implement tenant-admin pairing-key creation, display, copy, revocation, and
  reservation release.
- Add platform/architecture download selection.
- Implement exclusive device-bound reservations and atomic finalization.
- Render Device and child endpoint state, including the universal
  reduced-assurance indicator.
- Add enrollment and update audit history.

### Phase 3 — Cross-platform installer core

- Build a shared installation state machine with resumable, idempotent steps.
- Add secure pairing-key input and setup-session handling.
- Add platform-specific device-proof providers and protected key storage.
- Add role installation, health checks, startup configuration, finalization,
  and failure recovery.

### Phase 4 — Service supervision and local management

- Install Developer in the owning user context and Intake at machine scope.
- Build the shared local management API and platform shells.
- Implement Windows tray/full UI, macOS menu-bar/full UI, and Linux TUI/CLI.
- Add status, logs, doctor, repair, remove, enroll, and update workflows,
  including Hub-initiated decommissioning and emergency local removal.
- Add support-bundle generation against the platform redaction contract,
  including redacted monitored-log evidence.

### Phase 5 — Signed update system

- Produce one compatibility-tested Device release per platform/architecture.
- Implement signature verification, download staging, service draining,
  telemetry buffering, health validation, and whole-Device rollback.
- Implement canary/stable broker rollout and emergency tenant-admin action.

### Phase 6 — Packaging and release

- Build the signed Windows `.exe`, signed and notarized macOS `.pkg`, and
  self-contained Linux `.run`.
- Validate clean install, upgrade, rollback, repair, add-role, and removal on
  every supported platform and both supported architectures.
- Validate GUI and headless Linux paths.
- Validate direct-connect networking and operating-system certificate trust;
  proxy, certificate-validation bypass, and restricted-network scenarios are
  excluded.
- Publish the concrete tested operating-system/version/architecture matrix for
  the release under the rolling support policy.
- Publish installation and enterprise deployment documentation.

### Phase 7 — Live hub and client acceptance

- Deploy the real broker and portal at
  `https://faultline.example.com` behind Apache and Certbot on port `443`.
- Route `/api/*` to the loopback broker listener and `/` to the loopback portal
  listener; expose no application or data-store port directly.
- Install real OIDC, PostgreSQL, artifact storage, and notification email using
  the configured SMTP settings from server-side secrets.
- Execute the production-realness inventory and disable or replace every stub,
  simulation, demo, seed, compatibility fallback, or fake-success path that
  could be selected in production.
- Deliver and prove the deterministic Windows/macOS-to-Ubuntu SSH deployment
  and automatic application rollback workflow.
- Enroll the signed Windows, macOS, and Linux clients against that public
  origin and use it for final cross-platform live acceptance.

## 14. Acceptance principles

The installer work is not complete until:

- a non-developer can install a selected role using only a downloaded installer
  and a copied pairing key;
- the entire Linux workflow succeeds without a graphical environment;
- no setup-stage client can accept operational work;
- a partial two-role installation cannot activate either role and can resume
  without repeating successful setup steps;
- the same pairing key cannot activate two machines;
- a cloned or replacement machine cannot inherit an active Device identity;
- neither the agent nor the broker can bypass operating-system validation of the
  hub's TLS certificate;
- Developer can use the owning user's existing authenticated engine/provider
  tools without copying credentials to the hub;
- reduced-assurance devices are unmistakable everywhere in the hub;
- adding Intake later invokes privilege only for that operation;
- a failed update restores the prior compatible Device release;
- Hub-initiated decommissioning revokes the Device before local cleanup;
- an abandoned or manually removed Device can be force-removed without
  recovering the machine; and
- the signed clients enroll against the single public HTTPS origin, while
  internal hub ports remain private;
- the live hub uses real OIDC, PostgreSQL, artifact storage, and deployment-managed
  SMTP delivery with no enabled production stub or simulation;
- the same immutable hub revision can be deployed from Windows or macOS through
  the deterministic SSH workflow and a failed health check restores the prior
  application release; and
- secrets do not appear in arguments, environment dumps, logs, diagnostics, or
  broker reports.

## 15. Implementation authority and terminology

This section and the sections that follow convert the requirements above into
the implementation contract. If a later implementation detail conflicts with
sections 1–14, sections 1–14 control until the decision is deliberately revised
in the Q&A log and an ADR.

The implementation uses these terms consistently:

- **Device:** one physical Faultline installation and its shared lifecycle,
  assurance, friendly name, hostname, platform, and release state.
- **Endpoint:** one installed Developer or Intake role beneath a Device. The
  existing broker `Agent` record evolves into this concept so protocol
  compatibility can be maintained during migration.
- **Pairing key:** the 24-hour tenant-admin bootstrap secret copied from the
  hub. It authorizes a role set but is not an active agent credential.
- **Enrollment transaction:** the durable, leased, resumable two-phase setup
  operation created when a valid pairing key is first presented.
- **Device binding key:** the non-migratory platform-protected key used to bind
  the installation transaction and later prove continuity of the Device.
- **Endpoint credential:** the independent signing credential used by one
  Developer or Intake endpoint to request short-lived broker access tokens.
- **Device release:** one signed, compatibility-tested component set containing
  the local manager, supervisors, and both role binaries for one platform and
  architecture.

Identifiers are opaque and never derived from hostnames or hardware values:

- Device IDs use `dvc_` plus a random identifier.
- Existing endpoint/agent IDs remain valid during migration; newly created IDs
  use the existing role-specific convention until a protocol-wide identifier
  migration is independently justified.
- Pairing-key records use `pkey_`; enrollment transactions use `enr_`;
  decommission requests use `dcm_`; Device releases use `drel_`.

## 16. Shared contracts and state machines

All schemas live in `packages/contracts`, use Zod validation, carry
`schemaVersion`, and reject unknown state transitions. Broker-owned records
carry `organizationId`.

### 16.1 Device and endpoint records

`DeviceRecord` contains:

- `deviceId`, `organizationId`, `hostname`, `friendlyName`;
- `platform`, `architecture`, `osVersion`;
- `assuranceLevel` (`hardware_bound` or `reduced`);
- `assuranceProvider` (`windows_tpm`, `linux_tpm`, `macos_secure_enclave`, or a
  named software fallback);
- safe assurance evidence metadata, reduced-assurance acknowledgment, and
  binding-key public JWK;
- `lifecycleState`, `healthState`, heartbeat-derived `lastSeenAt`;
- installed role IDs;
- current, desired, previous, and pending Device-release versions;
- rollout ring and update/rollback status; and
- enrollment, replacement, decommission, and audit references.

`AgentInventory` remains the endpoint wire record and gains:

- required `deviceId`;
- `role` equivalent to the current `type`;
- independent credential metadata;
- `lifecycleState`, `healthState`, and `readinessState`;
- owning-user safe identity label for Developer, without a password, token,
  home-directory dump, or other credential material;
- installed component version and capability report; and
- decommission and pending-update state.

Lifecycle, health, and readiness are separate fields so combinations such as
`active + offline + not_ready` remain representable:

- Device/endpoint lifecycle:
  `setup`, `active`, `decommission_pending`, `decommissioned`, `revoked`.
- Health:
  `unknown`, `healthy`, `degraded`, `unhealthy`, `offline`, `stale`.
- Endpoint readiness:
  `ready`, `not_ready`, `not_applicable`.

`identity_mismatch` is a terminal local enrollment/connection error, not a
health synonym. An installation in that state cannot authenticate as the old
Device and must re-enroll.

### 16.2 Pairing-key and enrollment records

`PairingKeyRecord` contains:

- `pairingKeyId`, `organizationId`, role set, creation and expiration times;
- creating tenant administrator and audit reason;
- optional existing `deviceId` for add-role authorization;
- status: `available`, `reserved`, `consumed`, `revoked`, or `expired`;
- a slow secret hash used for validation;
- an envelope-encrypted copy used only to satisfy the requirement that an
  authorized administrator can display/copy the key again before terminal
  state; and
- reservation, consumption, and revocation references.

The encryption key for the displayable secret is supplied to the broker through
its secret-management environment and is not stored in PostgreSQL. The sealed
secret is destroyed when the key is consumed, revoked, or expires.

`EnrollmentTransactionRecord` contains:

- transaction and pairing-key IDs, organization, requested roles, and optional
  existing Device ID;
- state:
  `reserved`, `installing`, `verifying`, `finalizing`, `completed`,
  `cancelled`, or `abandoned`;
- reservation owner, lease expiry, last renewal, and idempotency key;
- platform, architecture, hostname, proposed friendly name, installer version;
- Device binding public key and privacy-preserving machine commitment;
- assurance provider, safe evidence metadata, and any required acknowledgment;
- one setup-step result per requested role;
- generated endpoint public keys and health proofs;
- safe failure code/detail; and
- completion, cancellation, and audit timestamps.

A failed setup step does not require a distinct terminal transaction state. The
transaction remains resumable while its lease is valid and records the failed
step. `abandoned` means the setup lease lapsed and can no longer be renewed.

### 16.3 Enrollment transitions

Legal enrollment transitions are:

| From | To | Trigger |
| --- | --- | --- |
| none | `reserved` | Valid unexpired key wins an atomic reservation |
| `reserved` | `installing` | Setup-scoped session proves the binding key |
| `installing` | `verifying` | Every requested role reports installed |
| `verifying` | `finalizing` | Role and whole-Device health checks pass |
| `finalizing` | `completed` | Broker atomically consumes key and activates Device/endpoints |
| `reserved`/`installing`/`verifying` | `cancelled` | Installer or tenant administrator cancels |
| `reserved`/`installing`/`verifying` | `abandoned` | Renewable lease expires without progress |

The pairing key's 24-hour expiration is checked only on the transition to
`reserved`. An active transaction uses a separate short-lived setup credential
and renewable setup lease. Expiration of the original key does not terminate a
progressing transaction. If the transaction becomes cancelled or abandoned
after key expiration, a new pairing key is required.

Finalization is one PostgreSQL transaction that:

1. locks the pairing-key and enrollment rows;
2. verifies state, lease, binding-key proof, endpoint health proofs, and role
   equality;
3. creates or updates the Device;
4. creates all requested endpoint identities and credential metadata;
5. marks the transaction completed and key consumed;
6. deletes the sealed display secret;
7. appends outbox and audit records; and
8. commits before returning active endpoint bootstrap material.

No endpoint becomes active if any requested role fails validation.

### 16.4 Decommission transitions

`DecommissionRequest` contains:

- request ID, organization, Device ID, optional endpoint ID;
- mode: `force` or `drain`;
- cleanup options:
  `removeWorktrees` default `false` and
  `removeMetadata` default `true`;
- state:
  `requested`, `draining`, `ready_for_revocation`, `cancelled`,
  `revoked`, or `failed`;
- requester, timestamps, safe progress, and audit references.

Legal behavior:

- `force` stops active operations and advances directly toward
  `ready_for_revocation`.
- `drain` sets Device/endpoints to `decommission_pending`, makes them
  ineligible for all new operational work, and waits only for current work.
- `device.decommission.cancel` is accepted only while `draining`; it restores
  eligibility and terminally marks the request `cancelled`.
- At `ready_for_revocation`, the agent reports that local cleanup is staged.
  The broker revokes the affected endpoint credentials, marks the Device or
  role decommissioned, retains the tombstone, and replies with authorization to
  start best-effort local cleanup.
- The broker does not claim to verify physical deletion after revocation.

### 16.5 Device-release state

`DeviceReleaseState` contains:

- desired, current, previous, and staged version;
- platform, architecture, release-manifest hash, rollout ring;
- state:
  `current`, `pending`, `downloading`, `staged`, `draining`, `installing`,
  `verifying`, `healthy`, `rolling_back`, `rolled_back`, or `failed`;
- per-component health;
- requested, started, completed, and reported timestamps; and
- safe failure/rollback detail.

A Device with Developer installed cannot begin a normal whole-Device switch
while the owning user is logged out because that endpoint cannot complete its
health check. It remains `pending`. Intake continues on the previous compatible
release until the entire installed component set can switch together.

## 17. Broker API contract

New production APIs are versioned under `/api/v1`. Existing prototype routes
remain compatibility-only during migration and are disabled in production once
all packaged agents use the new protocol.

### 17.1 Tenant-admin APIs

- `POST /api/v1/pairing-keys` — create a 24-hour key for Developer, Intake, or
  both, optionally as add-role authorization for an existing Device.
- `GET /api/v1/pairing-keys/:id` — return status and the displayable secret only
  to an authorized tenant administrator while the key is available/reserved;
  every reveal is audited.
- `POST /api/v1/pairing-keys/:id/revoke` — revoke an unconsumed key.
- `POST /api/v1/enrollment-transactions/:id/release` — release a stuck
  reservation and cancel setup authorization.
- `GET /api/v1/devices` and `GET /api/v1/devices/:id` — Device and child
  endpoint inventory.
- `PATCH /api/v1/devices/:id` — rename the friendly name only; hostname remains
  agent-observed.
- `POST /api/v1/devices/:id/decommission` — create force/drain removal with
  cleanup choices.
- `POST /api/v1/decommission/:id/cancel` — cancel only a draining request.
- `POST /api/v1/devices/:id/force-remove` — revoke and tombstone a stale Device
  without local confirmation.
- Existing release-stage/promote APIs evolve from an endpoint version to a
  Device-release version and designated canary Device.

Every mutation requires the existing idempotency-key mechanism and creates an
append-only audit event.

### 17.2 Setup-scoped APIs

- `POST /api/v1/device-enrollment/begin` accepts the pairing key, requested
  role set, Device binding public JWK, platform facts, hostname/friendly name,
  binding commitment, assurance evidence metadata, and reduced-assurance
  acknowledgment when applicable.
- `POST /api/v1/device-enrollment/:id/prove` verifies a broker-nonce-bound
  signature from the Device binding key and returns a short-lived,
  transaction-scoped setup token.
- `POST /api/v1/device-enrollment/:id/renew` renews the setup lease only after
  proof of the binding key and meaningful recent progress.
- `PUT /api/v1/device-enrollment/:id/steps/:step` reports idempotent typed setup
  results without arbitrary log text.
- `POST /api/v1/device-enrollment/:id/finalize` supplies endpoint public keys,
  binding proofs, installed versions, supervision checks, and local health
  results.
- `POST /api/v1/device-enrollment/:id/cancel` cancels the transaction and
  releases an unexpired key when policy permits.

Setup tokens authorize only these transaction routes and safe release download
routes. They cannot read desired operational state, claim jobs or commands,
send telemetry, create provider objects, or mint endpoint access tokens.

### 17.3 Active endpoint authentication

The existing short-lived endpoint access-token model remains, with these
changes:

- Public-key schemas become algorithm-tagged and accept hardware-compatible
  P-256 (`ES256`) keys plus the existing Ed25519 (`EdDSA`) compatibility form.
- New packaged endpoints use a non-migratory P-256 credential when their
  platform provider supports it.
- Token-mint requests contain endpoint ID, timestamp, one-time broker nonce,
  key ID/algorithm, and signature.
- Endpoint credential rotation requires old-key proof, new-key proof, Device
  association, and an audited bounded overlap.
- Revocation closes active WebSocket sessions and denies token minting,
  long-poll, telemetry, status, and command access.

Raw pairing keys, setup tokens, private keys, access tokens, engine credentials,
provider credentials, environment maps, and hardware serial values never enter
logs, audit details, analytics, or support bundles.

## 18. Persistence and transaction boundaries

The PostgreSQL implementation adds:

- `faultline_devices`;
- `faultline_pairing_keys`;
- `faultline_enrollment_transactions`;
- `faultline_device_endpoints` or a `device_id` migration on
  `faultline_agents`;
- `faultline_decommission_requests`;
- `faultline_device_release_states`; and
- compatible outbox and audit rows for every state transition.

The repository abstraction in `services/broker/src/store.ts` receives one
method per domain transition rather than exposing direct collection mutation.
The JSON development backend implements identical invariants for tests, but
PostgreSQL uses row locks and a transaction for:

- first-writer pairing reservation;
- lease renewal;
- atomic all-role finalization;
- reservation release/revocation races;
- decommission cancellation versus revocation; and
- release promotion after canary health.

Pairing secrets are validated by hash. Their redisplay copy is envelope
encrypted at rest and is deleted in terminal state. Setup/access tokens are
stored only as hashes or sealed server-side records according to the existing
token service. Device/endpoint private keys never enter broker storage.

Device tombstones and enrollment/decommission audit records use the high-level
retention tier. Detailed setup logs, health attachments, support bundles, and
component diagnostics use the detailed tier.

## 19. Platform key provider

`packages/platform-crypto` exposes one Node interface:

- `probe(): AssuranceCapability`;
- `createKey(scope, label): KeyDescriptor`;
- `sign(keyId, challenge): Signature`;
- `deleteKey(keyId): void`; and
- `bindingCommitment(challenge): BindingCommitment`.

No method exports private-key bytes.

The implementation uses a packaged platform helper behind one Node interface,
built per platform and architecture, because Node's portable crypto APIs cannot
guarantee use of these OS hardware key providers:

- Windows: CNG Microsoft Platform Crypto Provider / TPM, with user scope for
  Developer and machine scope for Intake where supported.
- Linux: TPM 2.0 through the TSS ESAPI, with packaged native dependencies so a
  user does not install `tpm2-tools`.
- macOS: Security.framework/CryptoKit Secure Enclave P-256 keys stored as
  non-synchronizing application identities.

Linux, macOS, and Windows x64 use the N-API bridge. Windows ARM64 uses a
self-contained ARM64 helper that calls the same CNG platform provider over a
bounded stdin/stdout protocol; challenges and labels never appear in process
arguments, private key bytes never leave CNG, and helper responses are validated
before entering the common provider interface. Packaged users receive the
architecture-specific binary and bundled Node runtime and do not install a
compiler or managed runtime.

Fallbacks are:

- Windows software CNG key protected to the applicable DPAPI scope;
- macOS non-synchronizing Keychain key;
- Linux a randomly generated key in the role's restricted data directory,
  protected by owner/root permissions and the strongest available OS credential
  facility.

Fallback use sets `assuranceLevel=reduced`, requires the agreed installer
warning and acknowledgment, and causes the shared reduced-assurance identity
indicator everywhere in the hub.

The binding commitment is a keyed derivation over stable platform attributes
and a broker challenge. The broker never receives raw serial numbers, platform
UUIDs, disk identifiers, or MAC addresses. Hostname is not part of the security
commitment.

## 20. Installed process and storage architecture

The packaged application contains these logical components:

- **Local manager shell:** Windows tray/full UI, macOS menu-bar/full UI, or
  Linux TUI/CLI.
- **Developer supervisor and endpoint:** user-scoped and present only when that
  role is installed.
- **Intake supervisor and endpoint:** machine-scoped and present only when that
  role is installed.
- **Lifecycle runner:** signed, short-lived maintenance executable invoked by a
  role supervisor for install, repair, update, rollback, or removal. It is not a
  third persistent service.

Local management uses operating-system IPC, not a new externally listening
port:

- Windows named pipes with user/SYSTEM/Administrators ACLs.
- macOS and Linux Unix-domain sockets or protected status files in
  owner-scoped runtime directories.

Development health endpoints may continue using assigned ports `9682` and
`9683` on loopback. No packaged manager or agent opens a new LAN listener.

Private role data is separated from shared non-secret Device status:

- Developer data and credentials are readable only by the owning user.
- Intake data and credentials are readable only by the machine service identity
  and administrators/root.
- The local manager reads a deliberately safe status projection; it does not
  obtain endpoint private keys or engine/provider tokens.
- Main source checkouts are never under an installer-owned deletion root.
- Worktree deletion resolves and validates every exact recorded worktree path,
  rejects symlink/reparse escapes, and never uses a recursive broad root.

The first-release layout uses:

- Windows user components beneath `%LocalAppData%\Faultline`, machine
  components beneath `%ProgramFiles%\Faultline` and
  `%ProgramData%\Faultline`;
- macOS user UI/state beneath the owning user's application and Library
  locations, with Intake beneath `/Library/Application Support/Faultline`; and
- Linux user components beneath XDG user locations, with Intake beneath
  `/opt/faultline`, `/etc/faultline`, and `/var/lib/faultline`.

Exact leaf paths are centralized in one platform-path module and covered by
tests; individual services do not assemble installation paths independently.

## 21. Installer and local-manager implementation

### 21.1 Shared installer core

`packages/installer-core` owns a resumable journaled step engine. Every step has
`check`, `apply`, and `rollback` behavior and writes an atomic local journal
containing only non-secret state.

The ordered steps are:

1. Verify platform, architecture, OS support, package signature, and bundled
   component manifest.
2. Collect the pairing key through GUI/TUI secret input.
3. Probe hardware binding; show and record reduced-assurance acknowledgment if
   required.
4. Create the Device binding key and call enrollment `begin`/`prove`.
5. Resolve the requested roles from the broker-authorized pairing record.
6. Install user-scoped components without elevation.
7. Request native elevation only if Intake is authorized and not already
   installed.
8. Create each endpoint credential and register startup/supervision.
9. Start endpoints in setup-only mode and run local health checks.
10. Finalize atomically with the broker.
11. Switch endpoints from setup-only to active and show readiness/account
    follow-up separately.

The journal never stores the pairing key or setup token. A platform credential
record stores the setup token while the transaction is active. Cancel removes
staged components and that token. Resume proves the binding key and renews the
setup lease.

### 21.2 Application packages

- `apps/desktop` evolves from a portal wrapper into the Windows/macOS local
  manager shell. The hosted portal remains `apps/console` plus
  `services/portal-host`.
- A new `apps/agent-cli` package provides the Linux TUI and scriptable commands.
- A shared `packages/local-manager` package supplies status, diagnostics,
  repair, update, role-add, removal, support-bundle, and IPC clients to both
  shells.
- `scripts/install-agent.ts` remains only as a compatibility/developer harness
  until the packaged flows pass acceptance, then is removed from user-facing
  documentation.

Windows uses electron-builder/NSIS for the signed interactive `.exe`. macOS
uses a signed/notarized `.pkg` to place the manager, after which first-run setup
collects the pairing key and requests administrator authorization only if
Intake is included. Linux uses a signed shell bootstrap with an appended
compressed payload and bundled Node runtime to produce the `.run`.

The protected macOS builder runs natively on the target architecture. It signs
the bundled Node runtimes and native identity providers before the Device
manifest is calculated, then preserves those exact bytes while the surrounding
Electron application is signed. Publication fails unless the application and
installer have the expected Developer ID team, hardened-runtime validation,
Gatekeeper assessment, notarization and stapling all pass, the packaged
application executable matches the declared architecture, and the payload
expanded from the final `.pkg` matches the signed source payload byte for byte.
The mandatory macOS pre-package runtime, signed-upgrade, prompt, quarantine, and
release-evidence gates are defined in
[`macos-agent-testing-constitution.md`](macos-agent-testing-constitution.md)
and apply in addition to these package-integrity checks.

All packages embed:

- production broker and release URLs;
- the release-manifest verification public key/trust root;
- product and protocol versions; and
- no tenant, pairing, engine, provider, or API secret.

### 21.3 Local command behavior

The local API/TUI/CLI implements:

- `status`: Device, role, readiness, assurance, connection, and release state.
- `logs`: bounded Faultline component logs only, with role selection.
- `doctor`: read-only platform, permission, service, key-provider, broker,
  certificate-trust, disk, and capability checks.
- `repair`: the identity-preserving workflow from section 10.1.
- `update`: display/request reconciliation to broker desired release; it cannot
  select an unsigned arbitrary artifact.
- `remove`: emergency local removal with the two cleanup choices.
- `enroll`: initial pairing, re-enrollment after identity mismatch, or add-role.

Privileged actions invoke native UAC/Authorization Services/`sudo` flows.
Ordinary status and logs do not elevate. Windows and macOS shell autostart can
be disabled independently from endpoint supervision.

## 22. Whole-Device release implementation

`DeviceReleaseManifest` is signed over canonical JSON and contains:

- release ID/version, build timestamp, platform, architecture;
- protocol and broker compatibility bounds;
- component list with name, version, path, size, SHA-256 hash, and role
  applicability;
- updater/lifecycle-runner version;
- rollback compatibility and minimum retained version; and
- signature key ID and signature.

CI produces six platform/architecture release sets. It additionally applies the
platform distribution signature:

- Authenticode for Windows `.exe`;
- Developer ID Installer signing, notarization, and stapling for macOS `.pkg`;
- release-manifest signature for Linux `.run`.

The protected Windows ARM64 release builder may run on a Windows x64 build
station. It must assemble ARM64 Electron, an official checksum-bound ARM64 Node
runtime, the ARM64 DPAPI dependency, a self-contained ARM64 CNG/TPM helper, and
a self-contained ARM64 Intake service host. It reads each portable executable's
PE machine field and refuses a missing, unsupported, or x64 substitute before
manifest or catalog publication. The `.exe` installer still has the same
fail-closed Authenticode and RFC 3161 timestamp requirements as Windows x64.
Cross-building proves package composition only; install, TPM, service, UAC,
repair, update, and uninstall acceptance runs on a clean Windows-on-ARM64
machine and is tracked independently.

The update sequence is:

1. Reconcile a broker-selected canary/stable Device release.
2. Download into a non-active staging directory.
3. Verify TLS through OS trust, manifest signature, every hash, platform,
   architecture, and compatibility bound.
4. Wait for the owning user when Developer is installed but logged out.
5. Drain Developer and pause/flush Intake into its bounded buffer.
6. Persist the previous release pointer and atomically switch component
   pointers through the lifecycle runner.
7. Start and health-check every installed role plus the local manager contract.
8. Commit `healthy`, or restore every prior component pointer and report
   `rolled_back`.

The lifecycle runner is updated last and retains enough previous code to perform
one rollback. The broker cannot alter the embedded verification trust root,
install an unsigned release, or weaken TLS validation through desired state.

## 23. Security and failure cases

Implementation is blocked until automated or exercised evidence exists for:

- Two machines race one pairing key: exactly one transaction reserves it.
- A key expires after reservation: progressing setup completes; a lapsed
  transaction cannot restart with it.
- A pairing key, setup token, or access token is replayed, logged, supplied in a
  command line, or submitted cross-tenant: reject and audit safely.
- A transaction requests roles different from the pairing authorization:
  reject with no activation.
- One role in a two-role install fails: neither endpoint activates; resume works
  after reboot.
- A copied installation cannot sign the fresh binding challenge on different
  hardware.
- Reduced-assurance fallback cannot omit its acknowledgment or universal hub
  indicator.
- The broker attempts to direct an unsigned update or disable TLS validation:
  reject locally.
- Package, manifest, component, architecture, or rollback metadata is tampered:
  keep the running release.
- Developer owner logs out during work or update: stop/mark offline safely and
  recover without assigning new work.
- Drain uninstall receives a normal job: broker and endpoint both reject it.
- Cancel uninstall races revocation: one transaction wins; cancellation is
  impossible after `ready_for_revocation`.
- Force uninstall interrupts active work without publishing an unverified
  result.
- Worktree cleanup receives a symlink, reparse point, primary checkout, broad
  root, or unrecorded path: refuse deletion.
- Metadata is retained after decommission: credentials remain revoked and
  cannot mint a session.
- A stale Device reconnects after force removal: deny and require a new key.
- Custom/private hub certificate is absent from OS trust: fail closed with no
  product override.
- Proxy-only or restricted network: report unsupported connectivity rather
  than silently changing transport trust.
- Faultline support bundles contain redacted source evidence but no credential,
  protected key, token, raw environment map, or authentication header; when the
  redaction provider is unavailable, source evidence is omitted rather than
  included raw.

## 24. Verification and release matrix

### 24.1 Automated layers

- Contract tests for every schema, state transition, role set, algorithm, and
  backward-compatibility fixture.
- Store tests for row-lock races, idempotency, lease expiry/renewal, atomic
  finalization, decommission cancellation, and tombstones.
- Platform-crypto conformance tests using real hardware in protected CI runners
  plus deterministic fake providers for ordinary CI.
- Installer-core unit tests for every check/apply/rollback/resume branch.
- Package smoke tests in clean VMs for all six OS/architecture combinations.
- UI tests for keyboard, screen-reader labels, theme, scaling, errors, progress,
  cancellation, and reduced-assurance warnings.
- End-to-end broker tests proving setup-scoped clients cannot reach operational
  APIs.
- Signed update tests covering drain, logged-out pending state, tamper
  rejection, component failure, and whole-Device rollback.
- Destructive-path tests proving no removal escapes exact installer-owned or
  recorded worktree targets.

### 24.2 Platform scenarios

For every concrete OS version in the rolling release matrix:

- clean Developer, Intake, and combined install;
- add each missing role later;
- repair each role and the manager;
- GUI Windows/macOS and headless Linux setup;
- owning-user lock and logout;
- broker outage during each enrollment phase;
- reboot during install, update, rollback, and uninstall drain;
- normal and reduced-assurance hardware;
- live update from previous supported release;
- emergency local removal, online Hub drain/force removal, and stale force
  removal; and
- custom CA trusted at OS level plus an untrusted-certificate failure case.

Windows Server Core is excluded. Thirty-two-bit platforms are excluded. Proxy
and restricted-network scenarios are explicitly unsupported rather than
untested promises.

### 24.3 Release gates

A platform artifact cannot publish unless:

- `npm run check` passes;
- native platform-crypto conformance passes for its platform/architecture;
- the package signature/notarization check passes;
- a clean-install smoke test reaches active broker state;
- secret-scanning finds no embedded tenant or enrollment material;
- upgrade and automatic rollback pass from the previous stable version; and
- the signed manifest and published archive hashes match the exact CI-produced
  source revision.
- the live-hub production-realness verifier rejects enabled prototype identity,
  persistence, mail, agent, adapter, demo, seed, or fake-success paths.

For macOS, every gate in
[`macos-agent-testing-constitution.md`](macos-agent-testing-constitution.md)
must also have current evidence. A passing suite, notarized package, or
successful Installer exit cannot replace its runtime acceptance gates.

## 25. Implementation work packages and repository map

Work proceeds in this dependency order after explicit implementation
authorization. Each work package should land as a reviewable change with its
own tests; compatibility shims remain until the dependent package is complete.

### WP1 — Contracts and ADR baseline

Files:

- `packages/contracts/src/index.ts`
- contract fixtures/tests
- `docs/broker-controlled-agent-fabric.plan.md`
- `docs/adr/0018-*.md` through `0021-*.md`

Deliver Device, endpoint linkage, pairing, transaction, decommission,
Device-release, key-algorithm, and setup-scope schemas plus transition helpers.

### WP2 — Persistence and broker domain

Files:

- `services/broker/src/store.ts`
- `services/broker/src/state-backend.ts`
- new broker domain modules and migrations

Deliver durable records, row-lock transitions, sealed pairing-key redisplay,
audit/outbox behavior, and migration of existing Agent rows to endpoint records.

### WP3 — Broker APIs and authorization

Files:

- `services/broker/src/index.ts`
- `services/broker/src/agent-token-service.ts`
- broker authentication/RBAC tests
- `packages/broker-client/src/index.ts`

Deliver `/api/v1` tenant-admin/setup/endpoint routes, setup-token scope,
algorithm-agile endpoint proof, Device targeting, decommission commands, and
real-time events.

### WP4 — Platform crypto

Files:

- new `packages/platform-crypto`
- new native N-API source/build configuration
- protected hardware CI workflows

Deliver TPM/Secure Enclave providers, software fallbacks, binding commitments,
key deletion, safe capability reports, and conformance tests.

### WP5 — Installer core and lifecycle runner

Files:

- new `packages/installer-core`
- new `packages/device-lifecycle`
- migration of `scripts/install-agent.ts`
- platform service/launch templates under `deploy`

Deliver the resumable journal, role installation, health verification, repair,
add-role, cleanup, decommission, and privilege-separated lifecycle operations.

### WP6 — Agent runtime and supervisors

Files:

- `packages/agent-runtime`
- `services/agent-host`
- `services/developer-agent`
- `services/monitor-agent`

Deliver setup-only mode, Device/endpoint reporting, logged-in Developer
lifetime, decommission drain/force/cancel handling, safe local status
projection, and release coordination.

### WP7 — Local manager shells

Files:

- `apps/desktop`
- new `apps/agent-cli`
- new `packages/local-manager`

Deliver tray/menu UI, full local UI, Linux TUI/CLI, IPC, notifications,
diagnostics, support bundles, repair, add-role, update history, and emergency
removal.

### WP8 — Hub Device experience

Files:

- `apps/console/src/screens/DevicesScreen.tsx`
- shared console components/API clients
- broker real-time subscriptions

Deliver platform download selection, pairing-key create/copy/reveal/revoke,
transaction progress/release, Device/endpoint hierarchy, hostname/friendly-name
editing, assurance indicators everywhere, update state, decommission modes,
cleanup choices, stale force removal, and audit history.

### WP9 — Whole-Device release and packaging

Files:

- `packages/agent-runtime/src/updater.ts`
- `services/agent-host/src/index.ts`
- `scripts/build-agent-release.ts`
- `apps/desktop/package.json`
- new Windows/macOS/Linux packaging assets

Deliver component manifests, six signed release sets, staged switching,
all-component health, rollback, canary/stable Device rollout, Authenticode,
notarized `.pkg`, and Linux `.run`. Release verification and signing automation
must run locally or in a separately managed protected build environment; this
repository must not contain GitHub Actions workflows.

### WP10 — Migration, acceptance, and operations

Files:

- integration scripts under `scripts`
- `docs/operations.md`
- `docs/acceptance-evidence.md`
- release/support runbooks

Deliver old-agent compatibility, Device backfill, clean-VM test evidence,
operator procedures, OS trust-store guidance, rollback/recovery drills, and
removal of one-step production enrollment after cutover.

### WP11 — Live hosted hub, deterministic deployment, and real-system proof

Files:

- `deploy/ubuntu` bootstrap, Apache, Compose/system-service, and update assets
- `scripts/deploy-hub.ts`
- deployment and production-readiness verification scripts
- `docs/deployments/hub.md`
- `docs/production-readiness.md`
- `docs/acceptance-evidence.md`

After the production broker dependencies from WP2–WP3 and packaged clients from
WP9 are available, deploy `faultline.example.com` to
`ubuntu@hub.example.com`. Deliver one public `443` origin, Certbot renewal,
loopback-only upstreams, SMTP delivery, immutable SSH-driven updates,
health-gated rollback, and the systematic retirement or production exclusion
of every stub and simulation. Execute WP11 before final live client acceptance;
it is not an authorization to deploy during requirements work.

## 26. Migration and compatibility sequence

1. Add schemas and storage while continuing to read existing Agent records.
2. Backfill one Device per existing Agent and link the endpoint. Do not infer
   that two existing agents share hardware; a tenant administrator may
   explicitly consolidate or re-enroll them later.
3. Add `/api/v1` setup while retaining current one-step
   `/api/agent-enrollment` only under an explicit compatibility/development
   policy.
4. Ship runtime support for Device IDs and algorithm-agile credentials before
   making packaged installers available.
5. Ship the Hub pairing/Device UI and local installer packages behind a tenant
   feature flag.
6. Enroll canary Devices, exercise update/rollback and decommission, then make
   transactional pairing the production default.
7. Reject new production one-step enrollments, but continue authenticated
   sessions for already enrolled compatible endpoints through a declared
   migration window.
8. Re-enroll or migrate remaining endpoints, then remove the old production
   route and per-agent release policy.

Migration never silently changes publication mode, repository authority,
concurrency, engine/provider credentials, or the first-release adapter scope.

## 27. Implementation-ready gate

This plan is ready for implementation when all of the following remain true:

- Q1–Q41 in `user-installer.qna.md` have no unresolved product decision.
- The fabric plan and accepted ADRs contain the same Device, enrollment,
  assurance, supervision, update, and decommission model.
- Section 2.5 of the fabric plan is unchanged.
- Every new broker mutation and state transition above has an owner, schema,
  persistence boundary, idempotency rule, and planned test.
- Platform signing identities, notarization credentials, release-signing
  authority, and protected hardware CI runners are available before WP9; their
  absence blocks packaging, not WP1–WP8.
- The working name may be used through WP8, but the public product name,
  publisher identity, bundle/application IDs, and package metadata are finalized
  before WP9 signs public artifacts.
- WP11 follows
  [`deployments/hub.md`](deployments/hub.md) and
  cannot declare the live system healthy while a production request can reach a
  stub, simulation, fake-success path, or prototype storage/identity fallback.
- The user explicitly authorizes implementation. This document alone does not.
