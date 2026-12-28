# Faultline safety-case evidence matrix

**Normative source:** `docs/broker-controlled-agent-fabric.plan.md`, section
18.4

**Review task:** `OPS-SECURITY-001`

This matrix does not infer that an implemented control has passed merely
because code exists. **Covered** means an executable test exercises the
normative failure boundary. **Evidence gap** means the control is visible in
the implementation but the exact adversarial transition still needs a bounded
test under the named task. A failed evidence task becomes a control-remediation
finding rather than being relabeled as a test-only issue.

## Matrix

| ID | Normative safety case | Implemented control | Executable evidence | Status |
|---|---|---|---|---|
| SC-01 | Monitor event injects a local path, prompt, or test command. | Monitor-source contracts are strict data schemas; source/repository associations come from desired state, and Azure rows cannot supply repository identity. | `packages/contracts/src/index.test.ts` (“keeps monitor source payloads typed and free of executable command fields”); `services/monitor-agent/src/azure-monitor.test.ts` (“ignores telemetry repository injection”); `services/monitor-agent/src/file-monitor.test.ts` rejects environment path injection after broker configuration is active. | Covered |
| SC-02 | Claimed investigation names a repository absent from the applied station revision. | `DeveloperWorker.run` resolves the incident repository only through its current in-memory policy map and transitions the job to `blocked` before duplicate search, worktree creation, or engine execution when no policy exists. | `services/developer-agent/src/worker.test.ts` returns a malicious/stale claim for an unadvertised repository and proves one blocked update plus zero engine, duplicate-search, issue, and publication calls. | Covered |
| SC-03 | Investigation injects a verification command instead of referencing repository policy. | `InvestigationCommandDataSchema` is strict and contains identifiers only; verification commands are read from the current `RepositoryPolicy` inside the station. | `packages/contracts/src/index.test.ts` accepts the identifier-only command and rejects extra verification-command, local-path, and prompt fields. | Covered |
| SC-04 | Traversal or symlink escapes checkout/worktree roots. | Repository materialization canonicalizes selected roots and exact checkout paths; instruction discovery and cleanup refuse absolute, parent-traversing, symlinked, broad, and unowned paths. | `services/developer-agent/src/repository-service.test.ts`; `services/developer-agent/src/worktree.test.ts`; `packages/device-lifecycle/src/owned-paths.test.ts`. | Covered |
| SC-05 | Live provider publication is requested while applied policy remains dry-run. | Provider writes are derived solely from `policy.publication.mode`; dry-run still investigates and verifies but never creates an issue or change request. | `services/developer-agent/src/worker.test.ts` (“completes a broker-assigned dry-run … without provider writes”). | Covered |
| SC-06 | Malicious log content attempts prompt injection. | The engine prompt puts bounded application-controlled text inside an explicit untrusted-evidence envelope; trusted instructions and repository policy remain separate inputs. | `services/developer-agent/src/codex-runner.test.ts` (“frames bounded log-controlled text as delimiter-safe untrusted evidence” and credential-isolation cases). | Covered |
| SC-07 | Cancellation arrives during worktree mutation or provider publication. | Worker cancellation aborts the run signal, checks it between stages, and records acceptance. Worktree preparation removes an exact Git-registered task worktree if cancellation races materialization. Publication catches ambiguous cancellation, reconciles the provider operation key, mechanically audits the recorded reference and remote commit, records the cancelled result, and performs no further work. | `services/developer-agent/src/worktree.test.ts` injects cancellation after real Git worktree materialization and proves both the directory and Git registration are removed. `services/developer-agent/src/worker-publication.test.ts` injects cancellation after remote pull-request creation but before local acknowledgement, then proves operation-key reconciliation, explained provider audits, one recorded request, cancelled terminal state, and worktree cleanup. `scripts/verify-developer-fabric.ts` independently proves durable broker cancellation acceptance. | Covered |
| SC-08 | Engine attempts a provider write directly. | The engine environment strips Git/provider credentials where practical. Station adapters remain the only intended writer, and post-run provider audits fail unexplained remote state. | `services/developer-agent/src/codex-runner.test.ts` (“isolates provider and Git credentials while retaining local Codex auth”); GitHub/Jira audit tests; worker publication audit tests. | Covered |
| SC-09 | Station detects commits or provider objects it did not create and fails the run. | Provider adapters implement reference-status/write audits, and the worker persists every audit in the terminal result and fails on unexplained writes. | `services/developer-agent/src/github.test.ts` (“fails the provider audit when an expected pushed branch is missing”); `services/developer-agent/src/jira.test.ts` (“fails … for an unrecorded item”); `services/developer-agent/src/worker-publication.test.ts` (“persists a failed post-engine provider audit”). | Covered |
| SC-10 | Engine claims verification passed but station verification fails or did not run. | Engine output has no authority to set the station verification result. The station selects and executes policy commands independently before publication. | `services/developer-agent/src/worker-publication.test.ts` supplies a successful engine result followed by a failing station command and proves a failed terminal result, retained verification artifacts, worktree cleanup, and zero issue, publication, or provider-audit calls. | Covered |
| SC-11 | Multi-file changes get only focused tests, or UI changes lack browser/computer-use evidence. | `selectVerification` upgrades multi-file changes to the full suite and requires a browser/computer-use command for UI paths; absence throws before publication. | `services/developer-agent/src/verification.test.ts` covers focused, multi-file, no-change, UI escalation, and missing-browser refusal. | Covered |
| SC-12 | Clone begins before Hub destination selection or outside the selected source folder. | Repository service reports `checkout-required`, never selects a destination, and materializes only an exact Hub-selected checkout beneath an exact configured source folder. | `services/developer-agent/src/repository-service.test.ts` cases for no destination, exact source folder, desired-state mismatch, symlinked source, and safe retry. | Covered |
| SC-13 | Codex limit fallback alters `auth.json`, exports a token, leaks credentials, or blocks investigations on limit failure. | The adapter asks the app server first, delegates token refresh to Codex, reads bounded local auth only for the fixed vendor fallback, never writes it, publishes safe snapshots only, and treats limit failure as display-only unavailability. | `services/developer-agent/src/engine-account.test.ts` cases for app-server preference, fixed endpoint, unavailable/no-stale values, nonblocking failure, auth-file immutability, and helper-process credential isolation. | Covered |
| SC-14 | Forged, replayed, cross-tenant, or incorrectly targeted configuration is applied. | Agent desired-state validation binds organization, agent/station target, capabilities, monotonic revision, repository paths, and supported adapters before application. Agent commands independently validate signature, expiry, target, capability, and replay state. | `packages/agent-runtime/src/index.test.ts` cases for cross-tenant/path/unsupported desired state, stale/unsafe monitor revisions, and forged/expired/wrong-target commands. | Covered |
| SC-15 | Valid tenant-admin revision changes repositories, roots, commands, limits, or live-write policy without machine-owner approval and reports revision author. | Broker configuration routes publish tenant-admin-authored whole revisions; Developer/Intake reconciliation applies current desired state automatically and reports `appliedRevisionId`/`appliedRevisionAuthor`. | `services/broker/src/routes/configuration-routes.test.ts`; `services/developer-agent/src/config.test.ts`; `npm run test:integration:developer`; `npm run test:integration:monitor`. | Covered |
| SC-16 | Unsigned, tampered, downgraded, or wrong-target update replaces the running version. | Update staging verifies pinned signing identity, manifest signature, platform/architecture/contract, version monotonicity, payload size/hash/type, and all-component health before supervisor promotion; failure retains or restores the previous release. | `packages/agent-runtime/src/updater.test.ts`; `packages/device-lifecycle/src/device-lifecycle.test.ts`; `packages/device-lifecycle/src/device-update-stager.test.ts`; `packages/device-lifecycle/src/device-update-execution.test.ts`; `services/broker/src/device-release-repository.test.ts`. | Covered |
| SC-17 | Setup-scoped client attempts operational APIs or active-token minting. | Endpoint processes remain setup-only until finalization and reject non-health local routes. Operational bearer authentication verifies a broker-signed, tenant/type-bound Agent token before consulting active Agent state; setup tokens are accepted only by enrollment transaction methods. Device-key proof, not setup scope, is required to mint an active token. | `services/broker/src/agent-request-auth.test.ts` proves setup scope fails before operational identity lookup. `services/broker/src/routes/setup-scope.authorization.test.ts` reserves a real setup identity, presents it to desired state, job claim, telemetry, triage/investigation, publication approval consumption, and token minting, and proves every attempt is rejected without creating an Agent. Intake/Developer `runtime-policy.test.ts` files independently prove local operational blocking before finalization. | Covered |
| SC-18 | Two machines race one pairing key. | Pairing reservation is an atomic state transition that binds the first machine commitment and refuses a second commitment. | `services/broker/src/store-device.test.ts` concurrent reservation case; `services/broker/src/state-backend.integration.test.ts` cross-broker PostgreSQL race. | Covered |
| SC-19 | Copied install cannot answer hardware-bound challenge; fallback cannot hide reduced assurance. | Enrollment locks a challenge-scoped machine commitment; protected providers sign/derive through non-exporting handles. Software fallback carries reduced assurance, requires explicit acknowledgment, and is projected through the Hub assurance mark. | `packages/platform-crypto/src/native-provider.test.ts`; `packages/platform-crypto/src/software-provider.test.ts`; `services/broker/src/store-device.test.ts` first-machine lock; `packages/installer-core/src/enrollment-installer.test.ts` explicit acknowledgment; `packages/contracts/src/device.test.ts`. | Covered |
| SC-20 | Broker disables OS TLS, replaces trust root/roles, or installs unsigned lifecycle code. | Production refuses disabled TLS validation and broker-held signing keys. Release trust is embedded/pinned locally, roles originate in the pairing authorization, and lifecycle executables are members of the signed whole-Device release verified before use. | `services/broker/src/production-readiness.test.ts`; `packages/device-lifecycle/src/lifecycle-execution.test.ts`; installer authorized-role tests; Device release/update and cleanup signature tests. | Covered |
| SC-21 | Decommission cleanup receives a primary checkout, escape, broad root, or unrecorded path. | Cleanup accepts only recorded, exact, marked children beneath canonical allowed roots; signed component verification and ownership markers fail closed before deletion. | `packages/device-lifecycle/src/owned-paths.test.ts`; `packages/device-lifecycle/src/cleanup-runner.test.ts`; `services/developer-agent/src/repository-service.test.ts` ownership-marker cases. | Covered |
| SC-22 | Retained metadata reconnects after uninstall using revoked keys. | Broker decommission revokes endpoint Agents before local cleanup; retained local metadata is marked terminal. Existing access tokens and fresh signed token requests both require an active Agent, so retaining the endpoint key cannot restore access. | `packages/device-lifecycle/src/cleanup-runner.test.ts` proves `removeMetadata: false` preserves identity while writing terminal local status. `npm run test:integration:agent` keeps a real persisted endpoint identity, revokes the live Agent and socket, rejects its cached token, restarts `AgentRuntime` from the unchanged identity, and rejects its fresh signed token request before desired-state access. | Covered |

## Evidence commands

The file-level evidence above runs in the ordinary gate:

```powershell
npm run check
```

Cross-process and disposable evidence runs separately:

```powershell
npm run test:integration:developer
npm run test:integration:monitor
npm run test:docker:postgres-broker
npm run test:docker:device-lifecycle
```

The Docker commands create task-suffixed resources, verify their exact names,
and remove only those resources. Results and cleanup identifiers belong in the
implementation ledger when the adversarial drill is executed.

## Executed adversarial checkpoint

**Executed:** 2026-07-24

This checkpoint distinguishes executable coverage from evidence that was
actually exercised during `OPS-SECURITY-001`.

| Boundary | Executed evidence | Result and cleanup |
|---|---|---|
| Agent authentication, replay, authoritative-session replacement, WebSocket/long-poll fallback, revocation, and retained-key reconnect | `npm run test:integration:agent` | Passed every reported protocol field, including cached-token denial and fresh device-key-signed token denial after revocation. |
| Developer desired-state gating, constrained assignment, capacity, leases, cancellation, and stale claims | `npm run test:integration:developer` | Passed every reported fabric field without provider writes. |
| Monitor broker-only configuration, PM2/file/App Insights sources, credential failure, buffering, restart, and reconnect | `npm run test:integration:monitor` | Passed every reported fabric field; local control remained blocked. |
| Production configuration, portal and Agent authorization, setup-scope denial, command/revision validation, update trust, path ownership, prompt/credential isolation, verification, cancellation, and provider-write containment | Concentrated 12-file Vitest matrix covering production readiness/identity, request origin, route inventory, setup/Agent auth, Agent runtime/updater, owned paths, worktrees, worker publication, and Codex runner | Passed 12 files and 67 tests. |
| PostgreSQL tenant isolation, durable replay, horizontal sessions, cross-broker races/quotas/rate limits, and migration | `npm run test:docker:postgres-broker` | Passed the complete matrix under suffix `a6ae83dd9e07`; its exact container and volume were independently absent afterward. |
| Signed lifecycle, target-path containment, repair identity preservation, Device-bound add-role, drain/cancel, revocation, and exact cleanup | `npm run test:docker:device-lifecycle` | Passed under suffix `3f09cbf51914`; its exact containers, images, and volumes were independently absent afterward. |
| Overload, tenant quotas, shared rate limits, reserved control capacity, and forced peer failover | `npm run test:docker:scale` | Passed under suffix `ee5232a8d380`; the implementation ledger records independent absence of every exact disposable resource and clear test ports. |
| Backup/restore, failed migration rollback, routine broker outage, and unrelated-state preservation | `npm run test:docker:recovery` | Passed under suffix `62c01a967632`; the implementation ledger records independent absence of every exact disposable resource and clear test ports. |
| Repository-wide regression and build boundary | `npm run check` | Passed 535 source files, production inventory, the desktop-packager policy, typechecking, 744 tests with 30 intentional skips, native Windows compilation, and every workspace build. |

The three live protocol commands left ports `9684` and `9686` clear. No
Critical or High first-release runtime finding was discovered by this
checkpoint. Open low-severity build-chain maintenance remains assigned to
`SEC-MOBILE-BUILD-DEPS-001`. `SEC-DESKTOP-BUILD-DEPS-001` is closed through
an enforced exact development-only graph and protected-builder-only boundary;
the full audit intentionally continues to display its vendor advisories.
