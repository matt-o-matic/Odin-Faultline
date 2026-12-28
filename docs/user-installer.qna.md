# Faultline user installer requirements Q&A

Status: requirements resolved; implementation mapping complete\
Last updated: 2026-07-23

This log records the installer and local-client requirements conversation.
Confirmed answers are normative inputs to
[`user-installer.plan.md`](user-installer.plan.md). Unanswered items are kept
separate at the end and must not be treated as approved requirements.

## Confirmed decisions

### Q1. What local experience remains after installation?

**Answer:** The product is cross-platform from the first release.

- Windows uses background services and a system-tray app that opens a full local
  UI.
- macOS uses background agents and a menu-bar app that opens a full local UI.
- Linux is daemon-first and cannot require X11 or Wayland. It has an interactive
  TUI and a scriptable CLI for status, logs, diagnostics, updates, repair,
  removal, and enrollment.

Windows, macOS, and Linux support out of the box is non-negotiable.

### Q2. Are Developer and Intake separate products or one installation?

**Answer:** One installer, one local management experience, and two distinct
services. The user can install Developer, Intake, or both.

### Q3. Which component runs with which privilege?

**Answer:** Developer runs as the installing/owning operating-system user so it
can use that user's existing Codex and provider logins. Intake runs as a
machine-level service. The installer starts unprivileged and requests native
elevation only when installing Intake or performing another machine-level
operation.

### Q4. What may the local interface configure?

**Answer:** It manages only the machine: enrollment, connectivity, local
folders and permissions, account readiness, logs, updates, repair, and removal.
The hub exclusively configures sources, repository mappings, investigation
policy, concurrency, and other operational desired state.

### Q5. Should each download contain an embedded enrollment secret?

**Answer:** No. That approach was considered and deliberately abandoned because
per-download package mutation and signing add fragile moving pieces. Faultline
uses immutable, platform-signed generic installers.

The standard production installer contains the production hub address and asks
only for a pasted pairing key. Custom hub addresses are advanced
development/staging/private-deployment functionality, not part of the ordinary
production path.

### Q6. How is a pairing key created and entered?

**Answer:** A tenant administrator creates it in the hub for Developer, Intake,
or both. It remains visible with a clear Copy action until consumed, revoked, or
expired. The installer asks the user to paste it. TUI entry is hidden. The key
must not be supplied through command-line arguments or environment variables.

### Q7. How long is the pairing key valid?

**Answer:** Exactly 24 hours. The hub does not offer alternative lifetimes.

### Q8. When is a pairing key consumed?

**Answer:** Only after the selected application roles are fully installed,
supervised, healthy, securely bound to the Device, and communicating with the
hub. Starting setup merely reserves the key.

If setup fails before finalization, the key remains usable for a retry until it
expires or is revoked. Setup-stage clients cannot accept tasks or perform
meaningful operational work.

### Q9. Can one copied pairing key install several machines?

**Answer:** No. The first eligible machine reserves it exclusively. The
reservation binds both the machine identity and the installation key. Other
machines fail. The reservation is renewable while setup progresses, and a
tenant administrator can release a stuck reservation.

### Q10. Is possession of the installation private key sufficient device proof?

**Answer:** No. The Device must also be tied to the actual machine. An
exportable key copied to a second machine is not an acceptable proof of device
identity.

### Q11. What device-assurance model is required?

**Answer:** Tiered assurance.

- Prefer a non-migratory, hardware-bound Device key using the strongest usable
  platform hardware and OS facilities: TPM on Windows and Linux, or Secure
  Enclave on macOS.
- Fall back to a protected key plus an OS-bound composite device identity when
  usable hardware-bound key storage is unavailable.
- A MAC address may contribute to the composite but is not authoritative by
  itself.
- Raw hardware serials and identifiers are not stored at the broker; the client
  sends a scoped derivation using an invitation nonce or equivalent challenge.

Vendor attestation is optional evidence rather than a prerequisite for normal
hardware-bound assurance.

### Q12. What happens when hardware-backed assurance is unavailable?

**Answer:** Installation can continue only after a blocking, explicit warning
that plainly describes the weaker security and recommends upgrading the
hardware. The language should be stern but professional.

No second hub approval is required. The acknowledgment and assurance tier are
audited.

### Q13. How is a reduced-assurance endpoint shown in the hub?

**Answer:** Every mention of that Device or endpoint has a visible insecure or
reduced-assurance icon, analogous to a browser's untrusted-certificate
indicator. It cannot be buried on a details page. The indicator must be
accessible, cannot rely on color alone, and must explain that transport remains
encrypted while physical-device identity has lower confidence.

### Q14. Must Codex, GitHub, Claude, or another secondary account be linked
before enrollment completes?

**Answer:** No. Secure Device enrollment and service installation come first.
Engine/provider linking is secondary readiness. Developer cannot claim work
whose required capabilities are missing, but missing secondary accounts do not
prevent installation from finalizing.

### Q15. Does the local client require its own Faultline password?

**Answer:** No. Ordinary local access trusts the current operating-system
session. Privileged operations use native elevation. The hub remains
OIDC-protected.

### Q16. How does the administrator select a download?

**Answer:** The hub shows a platform-selection dialog defaulted to the detected
operating system and architecture. It allows manual selection so an
administrator can download on one machine and transfer the artifact to another.

### Q17. What Linux installer format is preferred?

**Answer:** A self-contained `.run` installer.

### Q18. How are a Device and its two services represented?

**Answer:** One top-level Device represents the physical installation,
assurance, platform, and update history. Developer and Intake are child
endpoints with independent credentials, health, versions, capabilities, and
task eligibility.

Version one has at most one Developer endpoint and one Intake endpoint per
Device. Developer belongs to the installing OS user. Multi-user developer
stations may be modeled for future extension but are not first-release scope.

### Q19. How is a missing role added later?

**Answer:** The hub creates a new 24-hour pairing key tied to the existing Device
identity and only the missing role. The installed manager or generic installer
proves the Device identity, installs the role using the correct privilege, and
adds the child endpoint. The key cannot be used on another machine.

### Q20. Do generic installers remain available?

**Answer:** Yes. They remain available for initial installation, repair,
add-role, re-enrollment, and an explicit identity-preserving Linux offline
upgrade through `<signed.run> --upgrade`. They do not self-delete.

### Q21. How are the local manager and agent services updated?

**Answer:** They follow the same broker-controlled automatic signed release
process.

- The hub selects releases using canary and stable rollout rings.
- Developer drains or safely checkpoints an active investigation.
- Intake buffers telemetry during restart.
- The tray/menu/TUI, supervisors, and both services update as one
  compatibility-tested Device release.
- Each required component performs a health check; a failure rolls the whole
  Device back.
- The local user sees progress and history but does not approve routine updates.
- Emergency updates are explicit tenant-administrator actions.

### Q22. How are hostname and Device friendly name represented?

**Answer:** They are separate attributes. The agent reports the machine hostname.
The Device friendly name defaults to that hostname, but the installer can edit
it during setup and a tenant administrator can edit it later from the hub.
Changing the friendly name does not alter the reported hostname or the Device's
security identity.

### Q23. Where does Device or role removal normally begin?

**Answer:** In the hub. A tenant administrator normally chooses to remove a role
or uninstall a Device, and the broker sends an authenticated decommission
command to the agent. The agent stops taking new work, reaches a safe shutdown
boundary, acknowledges the command, and a local maintenance helper removes the
affected software after the broker revokes its credentials.

The hub retains an audit tombstone. A confirmed uninstall means the agent
authenticated, acknowledged decommissioning, and had its credentials revoked;
it is not a claim that the hub can prove every local file was erased.

If the agent is offline, it becomes stale and a tenant administrator can
force-remove it. Force removal revokes its credentials, removes it from active
inventory, and prevents the old installation from resuming if it reconnects.
This is the recovery path for OS reinstalls, manually deleted installations,
lost machines, and similar abandoned state.

An OS-standard local uninstall remains available as an emergency path. It tries
to notify and revoke itself at the hub. If the hub is unreachable, it warns the
user and removes the software locally, leaving a stale entry for a tenant
administrator to force-remove later.

### Q24. What does Repair do?

**Answer:** Repair preserves the existing Device identity, enrollment, local
engine/provider logins, and valid local configuration. It verifies the signed
installed release, restores missing or corrupted components from a trusted
signed release, repairs service registration, automatic startup, supervision,
and permissions, and then runs local and broker-connectivity health checks.

Repair does not silently replace the Device identity. Re-enrollment is required
only when the protected Device key is unusable or the broker has revoked the
Device.

### Q25. May support bundles include monitored application logs?

**Answer:** Yes. Design the target support-bundle experience as though the
platform redaction system is available, even if that system is implemented
later. A useful support bundle may include redacted monitored-log samples along
with Faultline logs, versions, service state, health results, enrollment and
update history, connection diagnostics, and non-secret configuration
summaries.

The bundle design must not be permanently constrained by v1's temporary lack of
redaction. Credentials, tokens, protected keys, and authentication material
remain prohibited.

### Q26. Which first-release package formats are required?

**Answer:** A signed interactive `.exe` for Windows, a signed and notarized
`.pkg` for macOS, and the previously selected self-contained `.run` for Linux.
Enterprise MSI, MDM, or similar managed-deployment formats may be added later
without changing the pairing and enrollment model; they are not first-release
requirements.

### Q27. What happens when one role fails during a combined installation?

**Answer:** A pairing key authorizing both roles uses all-or-nothing activation.
A successfully installed role remains setup-only if the other role fails and
cannot accept work. Successful setup steps are retained across installer
restarts and operating-system reboots so the failed role can be retried without
starting over.

The broker activates both roles atomically only after both pass their health
checks. Canceling removes staged components and releases the reservation.
Changing the requested role set requires canceling and obtaining a new
role-specific pairing key; the installer cannot silently narrow the original
authorization.

### Q28. Does Device identity survive restoration, cloning, or replacement?

**Answer:** Only a same-physical-machine restore may retain identity, and only
when the protected Device key remains usable and the current device-binding
proof still validates.

A clone, replacement machine, or operating-system reinstall that loses or
invalidates that proof enters **Identity mismatch** and cannot accept work or
reconnect as the original Device. It must enroll as a new Device with a new
pairing key. The old Device becomes stale and can be force-removed. The hub may
link the records as a historical replacement, but the new Device receives a new
security identity.

### Q29. Which events generate local desktop notifications?

**Answer:** Only actionable local conditions:

- enrollment or repair failure;
- a reduced-assurance acknowledgment or other local security decision;
- unhealthy agent services;
- lost engine or provider authentication;
- a required checkout-folder or local-permission decision;
- Intake buffer or disk pressure that risks data loss;
- update failure or rollback; and
- Hub-initiated decommissioning beginning or completing.

Routine investigations, healthy reconnects, heartbeats, and successful
automatic updates remain quiet and are available in local history.

### Q30. Does the local management shell start automatically?

**Answer:** The Windows tray app and macOS menu-bar app start automatically when
the owning user logs in. A local preference may disable only that UI autostart;
it does not stop or disable Developer or Intake. On Linux, the agent daemons
start automatically while the TUI and CLI remain on-demand.

### Q31. Which processor architectures are supported?

**Answer:** The first release provides native `x64` and `arm64` installers for
Windows, macOS, and Linux. No 32-bit support is required.

### Q32. Which operating-system versions are supported?

**Answer:** Use a rolling support policy rather than freezing version numbers in
the requirements:

- Windows editions that still receive vendor security updates, including
  supported Windows Server and Enterprise LTSC releases;
- the current macOS major release and the previous two; and
- supported Ubuntu LTS, Debian stable, and RHEL-compatible Linux releases.

Other modern `systemd`/`glibc` Linux distributions are best-effort. CI and each
release's documentation maintain the explicit tested-version and architecture
matrix under this policy.

### Q33. Must macOS use App Attest to receive standard assurance?

**Answer:** No. Faultline needs to prevent copied pairing or installation state
from operating as the enrolled Device; it does not require an Apple service to
certify every Mac to the hub.

The platform baseline is:

- TPM-backed, non-migratory keys on Windows and Linux;
- a Secure Enclave-backed, non-migratory key on macOS; and
- an OS-protected software key plus the machine-attribute commitment only as
  the reduced-assurance fallback.

The broker registers the Device public key during the exclusive pairing
reservation. Finalization and later sessions require signatures over fresh
broker challenges, and the Device identity also includes the privacy-preserving
machine-attribute commitment. Another machine cannot use a copied
hardware-bound private key.

Vendor or TPM attestation evidence may be recorded when available, but it is
not required for standard assurance. Faultline does not require App Attest,
MDM, ACME, or an Apple-server dependency. A Mac with a working Secure Enclave
key is not reduced assurance merely because App Attest is absent.

### Q34. Is headless Windows supported?

**Answer:** No. Supported Windows installations require a graphical Desktop
Experience. Windows uses its tray/full UI and does not receive the Linux
headless CLI management surface. Windows Server Core is not supported.

### Q35. Does Developer run after its owning user logs out?

**Answer:** Not in the first release. Developer runs while its owning user has
an active login session; locking the session is fine, but logging out stops it.
The broker then reports it offline and assigns it no work. Intake continues
independently at machine scope.

### Q36. What happens if the 24-hour pairing key expires during installation?

**Answer:** Key validity is checked when installation begins its exclusive
reservation. If it is valid then, the setup-scoped transaction may continue
past the key's expiration while installation keeps making progress. If that
reservation is canceled, released, or lapses after expiration, a new key is
required to begin again.

### Q37. How does Hub-initiated uninstall handle active operations?

**Answer:** The tenant administrator chooses:

- **Force uninstall now**, which interrupts active operations; or
- **Finish active operations**, which stops all new job assignment, completes
  work already in progress, and runs the queued uninstall immediately
  afterward.

While uninstall is pending, the agent accepts no new operational jobs. The only
work-control command it accepts is **Cancel uninstall**, provided cleanup and
credential revocation have not started. Heartbeat, status, and audit reporting
continue.

### Q38. Which local data does uninstall remove?

**Answer:** It presents two independent choices:

- remove Faultline worktrees, default **no**; and
- remove all other Faultline-owned metadata, default **yes**.

The second choice covers Faultline configuration, state, logs, caches, buffers,
and Device material. Retained Device keys remain revoked. Faultline never
removes main repository checkouts or engine/provider credentials.

### Q39. Which constrained-network features are in the first release?

**Answer:** Agents connect directly to the hub. There is no explicit proxy
support, Faultline-managed custom-CA workflow, restricted-network relay, or
offline command transport in the first release.

### Q40. May Faultline override validation of the hub's TLS certificate?

**Answer:** No. The agent always validates the hub certificate through the
operating-system trust store. Faultline provides no validation bypass or
accept-any-certificate option, and the broker cannot command an agent to weaken
that validation.

Administrators using a private or custom certificate authority must configure
the operating system to trust it outside the Faultline installer.

### Q41. What live hub do the packaged clients use for acceptance?

**Answer:** The first live hub is
`https://faultline.example.com`, deployed to
`ubuntu@hub.example.com`. It exposes one public application origin on port
`443`: `/` serves the authenticated portal, `/api/*` routes to the broker, and
signed release downloads use the same origin. Apache performs routing, Certbot
manages the publicly trusted certificate, and internal Node/PostgreSQL/object
storage ports are not public.

The deployment uses real OIDC, PostgreSQL, durable artifacts, and the existing
configured SMTP service through server-side secrets. It must systematically replace
or production-disable all prototype stubs, simulations, demo/seed behavior,
fake-success adapters, and compatibility fallbacks. A deterministic,
health-gated, rollback-capable script must deploy an immutable repository
revision over SSH from Windows or macOS. This live deployment executes only at
the Phase 8/WP11 acceptance point described in
`deployments/hub.md`, not during requirements documentation.

## Open questions

No unresolved installer product decisions remain from Q1 through Q41.
