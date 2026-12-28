# First-release acceptance evidence

This matrix maps the normative criteria in section 20 of
`broker-controlled-agent-fabric.plan.md` to executable implementation evidence.
It is an operational index, not a replacement for the normative plan.

| Criterion | Implementation evidence | Verification evidence |
| --- | --- | --- |
| 1. Outbound-only enrollment | Transactional Device pairing/finalization, short-lived device-key tokens, broker socket routes, and platform service definitions; one-step enrollment is non-production compatibility only | `npm run test:integration:agent` proves compatibility enrollment, fabric-only restart, route removal, and continued authenticated migration; Device lifecycle/package suites prove current enrollment |
| 2–3. Versioned monitor configuration | Broker desired-state revisions, `/api/v1/configuration`, monitor reconciliation and observed state | `npm run test:integration:monitor`; live portal API capture |
| 4. Triage and recurrence | Broker triage queue, Codex nano/mini classifier adapter, recurrence/fatal promotion state machine | Broker store and triage-worker tests |
| 5. Applied policy authorization | Agent command validation plus station repository-policy lookup | Agent-runtime and developer-worker tests |
| 6. User-directed checkout | Checkout discovery state, broker clone command, portal destination dialog, provider clone adapter | Repository-service path/clone tests |
| 7. Claim-time duplicates | Provider-neutral tracker gate with GitHub Issues and Jira implementations; possible-duplicate hold | Provider conformance and worker tests |
| 8. Isolated investigation | Thin Git worktree harness, Codex SDK adapter, independent verification gate, dry-run default | Worktree, Codex runner, verification, and worker tests |
| 9. Pre-publication manifest | Worktree manifest capture and standalone pull-request body generation | Worker and verification tests |
| 10. Broker-owned progress | Durable job/command state, portal SSE, mobile broker client | Broker store/client tests and live route smoke |
| 11. Offline recovery | PostgreSQL leases/outbox, agent idempotency journal, monitor disk buffer | PostgreSQL integration plus both protocol harnesses |
| 12. Revocation | Broker token revocation and authenticated session rejection | Agent protocol integration |
| 13. Tenant isolation | Organization-scoped store/API/subscription/artifact operations and PostgreSQL tenant keys/RLS | Cross-tenant negative store/API fixtures |
| 14. Indefinite investigation queue | Unexpired investigation records, administrative queued-item removal, eligibility-aware claims | Broker store tests and portal activity controls |
| 15. Priority ordering | Manual-priority override, severity/recurrence/impact scoring, non-zero cleanup priority, age tie-break | Broker priority tests |
| 16. Station capacity | Default-one concurrency, broker-configurable maximum, resource admission and observed capacity | Contract/store/worker tests |
| 17. Publish but never merge | Provider adapter exposes issue/branch/request publication only; no merge capability exists | Provider conformance tests and static API audit |
| 18. Actual Codex limits | App-server-first probe and update listener, station-local auth fallback, safe multi-account registry, detailed-tier snapshot publisher, unavailable-not-stale behavior | Limit parsing, notification, account-registry, and snapshot-publisher tests plus local authenticated app-server probe |
| 19. Signed canary update | Protected-CI signing key, signed manifest, pinned verifier, canary/stable desired state, supervisor rollback | Updater tests, native signed-package installer smoke, and per-platform release-workflow installer gates |

## Release verification commands

Run the repository-wide gate and distributed protocol harnesses on Node.js 22 or
newer:

```powershell
npm run check
npm run verify:production-readiness
npm run test:integration:agent
npm run test:integration:developer
npm run test:integration:monitor
```

Set `FAULTLINE_TEST_DATABASE_URL` to include the PostgreSQL integration suite.
Signed native installer verification is enabled by the
`FAULTLINE_INSTALLER_SMOKE_*` variables used by
`scripts/installer.integration.test.ts`. Protected local release tooling and
the deterministic deployment path repeat the applicable platform-sensitive
checks on Windows, Linux, and macOS. Faultline does not use GitHub Actions.

The maintained non-production-surface classification and secret-safe
deployment preflight are in
[`production-readiness.md`](production-readiness.md). The preflight must run
before any remote deployment mutation; live Apache, OIDC, SMTP, PostgreSQL,
artifact, and rollback acceptance remains in the separately tracked WP11
tasks.
