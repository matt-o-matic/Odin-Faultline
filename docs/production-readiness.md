# Production readiness inventory

Status: enforced baseline\
Owner: `OPS-REALNESS-001`\
Machine-readable inventory:
`scripts/production-surface-inventory.ts`\
Runtime verifier: `npm run verify:production-readiness`

This inventory is the fail-closed boundary between Faultline's development and
test support and a production deployment. A mock, simulation, compatibility
fallback, demo seed, prototype store, fake-success adapter, or unsigned release
must never become production behavior merely because a setting is missing or
an external provider is unavailable.

Provider `dry-run` is an intentional safety policy. An adapter that reports
unsupported, unavailable, or failed is also behaving correctly. The prohibited
case is claiming that work succeeded when no production implementation did it.

## Gate behavior

`npm run check:production-inventory` validates the inventory without requiring
production secrets. It is part of the repository-wide `npm run check` gate.

`npm run verify:production-readiness` validates both the inventory and the
current process environment. The deterministic deploy workflow must execute it
before any remote mutation. It exits nonzero when:

- `NODE_ENV` is not `production`;
- PostgreSQL is missing or ambiguously configured;
- compatibility/file state is selected;
- OIDC, the public origin, or its callback is missing, insecure, or
  cross-origin;
- required session or pairing-display secret configuration is missing;
- Node certificate validation is disabled;
- release signing private material is present in the broker runtime;
- a configured push-provider endpoint is not HTTPS;
- a product setting attempts to enable an insecure, TLS-skipping, unsigned,
  fake, mock, simulation, demo, or seed mode.

The verifier reports setting names and reason codes, never setting values. The
broker also runs the environment assertion during production startup, after
loading supported secret-file references and before binding a listener.

## Classified production surfaces

| Surface | Classification | Production behavior and containment |
|---|---|---|
| Broker state and durable queue | Production-real | `PostgresStateBackend` is mandatory. Forced RLS, transactional claims, restart, and migration tests provide the evidence. |
| JSON/file broker state and file backup/restore | Non-production-only | Production startup requires PostgreSQL and rejects `FAULTLINE_DATA_FILE`. Compatibility backup/restore remains an explicit local migration tool. |
| Portal/client identity | Production-real | One OIDC identity protects the hosted portal and native clients. Production requires same-origin HTTPS configuration and durable opaque sessions. |
| Local password identity | Non-production-only | The broker does not construct `PortalAuth` or register setup/login routes in production. |
| Transactional Device enrollment | Production-real | `/api/v1` pairing reserves the key, binds Device proof, installs roles, finalizes endpoints, and only then consumes authorization. |
| One-step Agent enrollment | Non-production-only | Broker routes, endpoint token use, and `scripts/install-agent.ts` all require explicit non-production compatibility mode. |
| Authenticated agent fabric | Production-real | Device endpoints use short-lived access tokens, event-driven outbound WebSocket push, durable endpoint-local command queues, and broker desired state. Broker polling endpoints are retired. |
| Internal-token loopback Agent APIs | Non-production-only | Developer and Intake loopback control routes are registered only when explicit compatibility mode owns the process. |
| PM2, flat-file, and App Insights sources | Production-real | Each adapter performs real bounded collection and reports degraded/unavailable states without manufacturing events or success. |
| systemd, Windows Event Log, macOS unified log, and container sources | Unsupported | The Hub labels these deferred and desired-state validation prevents publishing them as active adapters. |
| GitHub, Jira, and Codex adapters | Production-real | Provider and engine failures remain failures. GitHub dry-run is a deliberate no-write policy and is never reported as a live provider write. |
| Artifact storage | Production-real | Local or S3-compatible storage performs real writes, hashes content, and uses durable two-phase deletion. |
| Signed Device releases | Production-real | The broker serves only catalog-valid immutable artifacts. Agents verify the artifact against pinned release trust before swapping binaries. The signing key never belongs to the broker. |
| Per-Agent legacy releases | Non-production-only | These downloads return 404 outside explicit compatibility mode. |
| Synthetic incident seed | Non-production-only | `npm run seed` rejects `NODE_ENV=production` before reading the internal token or sending an event. |
| Tenant-admin validation event | Production-real | The authenticated operation writes a real event through the normal incident pipeline, labels it synthetic, and returns the actual incident identifier. |
| Test providers, mocks, and simulations | Non-production-only | Test files, disposable harnesses, and the local OIDC test provider are not production entrypoints and are absent from Device release manifests. |
| Native mobile push hints | Production-real | The Expo adapter checks provider responses and reports unavailable or invalid delivery. Native mobile controls remain product-priority deferred, but the preserved foundation does not fake delivery. |
| SMTP email | Unsupported until `DEPLOY-IDENTITY-MAIL-001` | No fake mailer or successful placeholder exists. Email remains unavailable until the live deployment task adds SMTP delivery and a real delivery acceptance test. |
| TLS validation | Production-real | Public/OIDC endpoints require HTTPS. The runtime and deployment verifier reject disabled certificate validation and permissive product toggles. Custom trust belongs in the operating-system trust store. |

The matching machine-readable entries include an accountable task owner and
evidence statement. A new non-production surface must be added there in the
same change that introduces it; an unsupported or non-production surface may
never be marked production-reachable.

## Production entrypoint inventory

- `services/broker/src/index.ts` is the production broker entrypoint. It invokes
  the production identity, durable-state, and production-readiness assertions
  before listener bind.
- `services/developer-agent/src/index.ts` and
  `services/monitor-agent/src/index.ts` require the authenticated fabric unless
  explicit non-production compatibility mode is active. Only that mode
  registers their legacy loopback APIs.
- `services/portal-host/src/index.ts` serves static Hub assets and proxies API
  requests; Apache owns public TLS in the hosted deployment.
- `scripts/build-device-release.ts` and the platform packaging helpers create
  signed artifacts. Placeholder signature fields exist only while assembling
  the canonical payload that is immediately signed.
- Test, UI-smoke, and disposable Docker entrypoints are verification tools, not
  release components.

## Deferred live requirements

This gate does not pretend that later deployment work is already complete:

- SMTP remains unsupported until `DEPLOY-IDENTITY-MAIL-001`.
- Apache, Certbot, immutable remote releases, SSH target confinement, and
  rollback are implemented by the WP11 deployment tasks.
- The live gate will additionally inspect the selected immutable release and
  run public-origin health, routing, transport, artifact, and mail acceptance.

Until those tasks close, a production-looking environment can pass the
configuration verifier, but it is not evidence that the live hosted Hub has
been accepted. The implementation ledger remains the authority for that
distinction.
