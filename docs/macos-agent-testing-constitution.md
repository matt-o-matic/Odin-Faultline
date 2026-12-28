# macOS Agent Testing Constitution

Status: mandatory repository policy.

For internal pre-1.0 fixes, the iteration policy in `../Deploy.md` takes
precedence. Use relevant checks for the changed platform; Linux and Hub fixes
do not require recertifying or releasing an unchanged Mac package. The full
certification below applies to an explicitly requested stable Mac release.

This constitution extends the common Device-release deployment contract in
[`deployments/device-release.md`](deployments/device-release.md), the
[`Device release versioning policy`](deployments/device-versioning.md), and the
macOS playbook in [`deployments/macos.md`](deployments/macos.md). Read all four.

This constitution governs every Faultline change that can affect a macOS Device
release, including Developer, Intake, agent-host supervision, lifecycle and
update code, repository discovery, broker-fabric behavior, native platform
code, installer scripts, packaging, signing, notarization, and publication.
Shared code changed for Linux or Windows is in scope when that code is also
shipped or executed on macOS.

These gates are cumulative. `npm run check`, package construction, successful
notarization, or a successful Installer exit does not replace any other gate.
No agent may waive a gate because a change appears small or because an earlier
version worked.

## 1. Non-negotiable rules

1. Do not create a signed or notarized `.pkg` until the exact macOS agent code
   intended for that package passes the pre-package runtime gates in section 4.
2. Do not call a release healthy merely because Installer succeeded. Developer,
   Intake, their supervisors, broker connections, identities, process behavior,
   and sustained health must also pass.
3. Every escaped defect requires a focused regression test that fails for the
   original defect. Existing tests continuing to pass is not regression proof.
4. Test production-shaped behavior. Mocks and small fixtures cannot be the only
   evidence for filesystem traversal, child processes, service supervision,
   networking, credentials, launchd, or upgrade behavior.
5. Do not publish a macOS Device release until the signed package has passed a
   local identity-preserving upgrade from a declared compatible version.
6. A failed attempt's artifacts are quarantined. Preserve its bytes and
   evidence separately, correct the defect, and reuse the intended candidate
   version under `deployments/device-versioning.md`. Do not distribute failed bytes.
7. Never surprise the user with administrator prompts. Immediately before an
   action that will prompt, state the exact expected prompt count and purpose.
   If more prompts become necessary, stop and explain before invoking them.
8. Preserve credentials and private signing material. Never print identity
   files, tokens, raw environments, Keychain secrets, or private keys.

## 2. Required change classification

Before testing, record which surfaces the revision can affect:

- Developer agent or repository operations;
- Intake agent or source ingestion;
- agent-host supervision, signals, shutdown, or child reaping;
- launchd, lifecycle, installer, updater, rollback, or ownership;
- broker fabric, authentication, connection, or desired state;
- macOS native code, Electron payload, signing, or notarization; and
- shared code used by any of the preceding surfaces.

Run every common gate below. Also run each conditional gate whose surface is
selected. When uncertain, classify the change as affecting the broader surface.

## 3. Source and regression gate

Operator-guided or assistant-led work must use the primary checkout; do not
create or use a Git worktree. Unattended Faultline product automation continues
to make its automated code changes in isolated Git worktrees. Before runtime
testing, confirm the primary checkout is at the exact committed revision under
test and is clean, then:

- add or update a focused test for the changed behavior;
- for an escaped defect, prove the new test fails against the defective logic
  or otherwise demonstrate that its assertion directly detects that defect;
- run the narrowest relevant tests while iterating;
- run `npm run test:macos:package`;
- run `npm run check`; and
- ensure `git diff --check` passes.

Tests for filesystem discovery or child processes must assert resource behavior,
not only returned values. They must cover realistic directory breadth, bound
child-process concurrency, reject non-repositories without spawning Git, and
verify cleanup after completion or cancellation.

Tests for supervisors or lifecycle changes must cover termination, forced
termination after the bounded grace period, child reaping, port release,
restart, health timeout, and rollback behavior.

## 4. Pre-package macOS runtime gate

This gate occurs before `npm run release:device -- <version>`.

Run the exact source-built Developer, Intake, and supervisor code intended for
the release on the target Mac architecture, using production-shaped local
configuration. Do not use a reduced mock directory tree when the change can
affect repository discovery. Use the actual configured source roots or a
fixture of comparable breadth and depth.

Sign the source-built native addon with the real Developer ID Application
identity from the login Keychain. Ad-hoc signing is not valid for this gate:
its missing Team ID does not match the hardened Node runtime. Pre-authorize
`codesign` access once so development does not trigger repeated interactive
Keychain prompts. Do not export the identity or create a separate signing
Keychain.

Before starting, record:

- target commit and architecture;
- configured roles and source roots;
- owners of ports `9682` and `9683`; and
- any installed or source agent processes.

The pre-package candidate passes only when:

- exactly one intended Intake and one intended Developer process tree run;
- no unrelated source agent or stale release owns either port;
- both health endpoints respond within five seconds after startup has
  stabilized;
- both roles establish their broker WebSocket connections without a reconnect
  loop;
- repository discovery and reconciliation complete against the
  production-shaped roots;
- child-process concurrency remains bounded and no command storm, zombie, or
  orphan appears;
- health remains responsive through at least one complete discovery or
  reconciliation cycle;
- at least five steady-state health probes pass over at least three minutes;
  and
- stopping each supervisor releases its endpoint port and reaps its children.

When lifecycle or supervisor code changed, also prove launchd can restart the
service after an unexpected child exit. This test may not use the signed
installer as its first validation of the behavior.

If any check fails, stop. Fix the defect, add or strengthen its regression test,
and restart at section 3. Packaging is not authorized.

## 5. Package construction and cryptographic gate

Only after sections 3 and 4 pass may the protected release command run:

```text
npm run release:device -- <version>
```

Use the repository-supported builder and protected local credential stores.
Do not invoke electron-builder directly. Independently verify:

- SHA-256 hashes for the `.pkg` and update archive;
- the expected Developer ID Installer certificate and team;
- trusted timestamp and Apple notarization;
- Gatekeeper installer assessment;
- the stapled notarization ticket;
- architecture and hardened-runtime checks;
- byte equality between the signed source payload and expanded package payload;
  and
- the signed release coordinate, compatibility list, and artifact hashes.

Record the application and package notarization submission IDs and final
statuses without exposing credentials.

## 6. Signed-package upgrade gate

Before invoking Installer, restore a clean, supported baseline and record:

- installed version;
- Device ID and endpoint IDs;
- SHA-256 hashes of the Developer and Intake identity files;
- launchd service paths and process trees;
- owners of ports `9682` and `9683`; and
- current broker and WebSocket state.

Tell the user the exact number of administrator prompts expected and what each
prompt authorizes. Use one Installer invocation. Do not run multiple concurrent
or repeated authorization requests. If that invocation fails, stop and
diagnose without automatically prompting again.

After Installer reports success, verify:

- the install log and package receipt show the intended version;
- the Device ID, endpoint IDs, and identity-file hashes are unchanged;
- launchd paths and running binaries point only to the new release;
- no prior-release or source-built agent remains;
- Developer and Intake report the intended version;
- both roles have stable broker WebSocket connections;
- both health endpoints respond within five seconds;
- repository discovery completes without unbounded Git or other child
  processes;
- at least five health probes pass over at least three minutes, including
  during a complete discovery or reconciliation cycle; and
- a role restart preserves identity, releases/reclaims its port, and returns to
  healthy state.

When lifecycle, updater, or rollback code changed, also test the applicable
failure and rollback path before publication.

## 7. Prompt discipline

Development signing may require one interactive Keychain authorization while
`codesign` access is being configured. After that one-time setup, repeated
interactive prompts during development are a failed test. Signing,
notarization, hashing, Gatekeeper checks, and read-only inspection must not
generate administrator prompts.

Before any expected prompt, communicate in this form:

> The next action creates exactly N macOS administrator prompt(s), solely for
> PURPOSE. No other prompts are expected.

Do not invoke the action until that warning is visible to the user. An
unexpected prompt is a failed test. Stop the operation and investigate before
any retry.

## 8. Quarantine and version integrity

Quarantine a candidate when any pre-package, cryptographic, installation,
identity, service, connection, sustained-health, rollback, or publication check
fails.

For a failed attempt:

- do not publish or recommend it;
- preserve enough local evidence for diagnosis;
- archive its signed bytes separately before rebuilding the same candidate;
- add a regression test for the failure;
- repeat the pre-package runtime gate with the corrected code; and
- keep the intended candidate version until verification and successful Hub
  publication establish the release. A Linux correction does not require a
  new Mac package or repeating acceptance for unchanged accepted Mac bytes.

## 9. Publication gate

Publication is authorized only after every applicable checkbox in section 10 is
supported by current evidence. Follow the repository's production-safety
instructions before any remote operation.

An authenticated Device-scoped private canary is not publication. It may be
staged before upgrade acceptance only when:

- it is stored outside the public release catalog;
- only enrolled endpoints bound to the selected Device can download it;
- the signed update archive is byte-identical to the locally verified
  candidate;
- the existing whole-Device updater performs compatibility, identity, health,
  and rollback checks; and
- no stable station or other Device receives the requested version.

After that Device passes upgrade acceptance, retain the exact accepted bytes
and their digests. Do not rebuild an accepted candidate before an authorized
publication. Use the existing per-platform publisher; separate build IDs and
coordinated three-platform promotion are future tooling, not rollout gates.

After authorized stable publication, verify that the public release URL
returns the accepted artifact's length and digest. Publication must not
restart the Hub or mutate enrolled Devices unless separately requested.

## 10. Required evidence and sign-off

Do not state that a macOS release is ready unless the handoff contains:

- [ ] source commit and clean primary-checkout status;
- [ ] focused regression test and result;
- [ ] `npm run test:macos:package` result;
- [ ] `npm run check` result;
- [ ] pre-package runtime duration and health-probe results;
- [ ] WebSocket state for Developer and Intake;
- [ ] process/port evidence, including bounded child behavior;
- [ ] package and update-archive hashes;
- [ ] signature, Gatekeeper, notarization, and staple results;
- [ ] baseline and upgraded versions;
- [ ] preserved Device/endpoint IDs and identity-file hashes;
- [ ] sustained post-install health and restart evidence;
- [ ] rollback evidence when applicable;
- [ ] exact administrator-prompt count actually used; and
- [ ] accepted platform, architecture, candidate version, and source revision; and
- [ ] published URL and remote digest, if publication was requested.

Missing evidence means the release is not ready. Say which gate remains instead
of substituting confidence, test-suite size, or package-signing success.
