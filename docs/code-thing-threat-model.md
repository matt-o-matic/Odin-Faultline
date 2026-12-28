# Faultline threat model

## Executive summary

Faultline's highest-risk boundary is the internet-facing, multi-tenant broker because an authorization defect could disclose retained production logs or send privileged desired state to the wrong tenant's machines. The next most important boundaries are transactional Device enrollment, the developer station's execution environment, privileged lifecycle/removal operations, and the signed whole-Device update channel. The implementation uses tenant-bound OIDC/Device/endpoint identities, setup-scoped pairing, hardware-bound keys, strict schemas, broker-owned path and command policy, isolated worktrees, an offline coding-engine sandbox, independent verification, provider-write audits, quotas, and signed all-component updates. Those controls have direct internal adversarial evidence. Protected production signing, clean-machine package acceptance, and the not-yet-deployed hosted ingress remain separately tracked release/acceptance gates.

## Scope and assumptions

- In scope: `services/broker`, `packages/contracts`, `packages/agent-runtime`, `packages/installer-core`, `packages/platform-crypto`, `packages/device-lifecycle`, `packages/local-manager`, `services/monitor-agent`, `services/developer-agent`, `services/agent-host`, `apps/console`, `apps/desktop`, `apps/agent-cli`, the mobile identity/push foundation, deployment and release workflows, and first-release GitHub, Jira, Codex, PM2, flat-file, and Application Insights adapters.
- Runtime assumption: the broker and hosted portal are internet reachable behind TLS; agents make outbound-only authenticated connections. PostgreSQL and object storage are private service dependencies.
- Identity assumption: production uses one OIDC provider for portal and mobile. Organization and role claims are administered by that provider. Local password authentication is compatibility-only and is refused when `NODE_ENV=production`.
- Data assumption: raw application error content may contain customer or personal data. V1 intentionally performs credential-only redaction, not general content redaction, and detailed records default to 30-day retention.
- Scale assumption: the pilot begins with one or two organizations, about two users, up to twelve monitors, two or three developer stations, and well under one event per second.
- Out of scope: deferred adapters, provider-platform account security, repository-side automatic merge policy, paying-tenant recovery/geography objectives, and compromise of the host operating system after an attacker already has equivalent local-user privileges.
- Deferred product decision: paying-tenant recovery/data-residency objectives remain intentionally unset; they do not change the application-security rankings below but block a paying-tenant production commitment.
- Confirmed review boundary: the repository-grounded review, executable safety-case matrix, disposable adversarial drills, and findings ledger close `OPS-SECURITY-001`. Independent third-party penetration testing is outside this implementation goal and is not a condition of this threat model's acceptance.

## System model

### Primary components

- The Fastify broker exposes portal/mobile APIs, Device enrollment, Agent sessions, commands, artifacts, release downloads, SSE, and WebSocket/long-poll transport through focused route families (`services/broker/src/index.ts`, `services/broker/src/routes`).
- The normative first-live Ubuntu ingress will use Apache/Certbot at `faultline.example.com`; it exposes only `80` for ACME/redirect and `443` for the single portal/broker origin, while the portal and broker bind to loopback ports `9680`/`9681`. This boundary is designed but not deployed (`docs/deployments/hub.md`).
- PostgreSQL stores tenant-partitioned broker state, leases, configuration revisions, audit records, a transactional outbox, and cross-instance real-time notifications. Every tenant table forces row-level security, while tenant-scoped transactions set the organization context and use tenant/row locks (`services/broker/src/state-backend.ts`). Large artifacts use tenant-prefixed local or S3 object keys (`services/broker/src/artifact-storage.ts`).
- Monitor agents ingest PM2, explicit files, and Azure Monitor sources, then persist a bounded delivery buffer before authenticated broker delivery (`services/monitor-agent/src/event-buffer.ts`).
- Developer stations use broker desired state, isolated Git worktrees, provider adapters, the Codex SDK, station-owned verification, and post-run provider audits (`services/developer-agent/src/worker.ts`, `services/developer-agent/src/codex-runner.ts`).
- The shared agent/runtime/lifecycle boundary owns setup-only transactional enrollment, Device binding, endpoint credentials, short-lived access tokens, typed commands, reconnect, idempotency, decommissioning, and observed state. The lifecycle runner installs only signed compatibility-tested Device releases and rolls every component back after required health failure (`packages/agent-runtime`, `services/agent-host`, `packages/installer-core`, `packages/platform-crypto`, and `packages/device-lifecycle`).
- The React portal and Expo mobile client communicate only with the broker (`apps/console/src/api.ts`, `apps/mobile/App.tsx`, `packages/broker-client/src/index.ts`).

### Data flows and trust boundaries

- Internet user → broker: OIDC codes/tokens, secure session cookie, tenant-scoped reads and commands over HTTPS; PKCE, issuer/audience/expiry validation, RBAC, mutation idempotency, rate limiting, and Zod schemas apply (`services/broker/src/oidc-auth.ts`, `services/broker/src/index.ts`).
- Internet/agent → Apache → portal/broker: public-PKI TLS terminates at Apache; exact `/api` and `/releases` routing reaches the loopback broker while portal paths reach the loopback portal host. WebSocket/SSE/long-poll semantics, request limits, forwarded-protocol handling, and non-public upstream bindings are deployment gates.
- Installer/agent host → broker: a 24-hour pairing key begins one row-locked setup transaction; binding/endpoint key proofs, setup progress, short-lived bearer tokens, desired/observed state, commands, events, and artifacts travel over OS-validated HTTPS/WSS. Setup scope, organization, Device/endpoint target, role set, lease, capability, and contract version are checked by both sides.
- Broker → PostgreSQL/object storage: tenant-owned records and artifact objects; parameterized SQL, organization keys, transactional writes/outbox, and tenant-prefixed object keys apply (`services/broker/src/state-backend.ts`, `services/broker/src/artifact-storage.ts`).
- Monitor source → monitor: attacker-influenced application logs and cloud log rows; typed parsing, central source/repository mapping, credential-only redaction, stable delivery IDs, and bounded disk buffering apply (`services/monitor-agent/src/parser.ts`, `services/monitor-agent/src/file-monitor.ts`).
- Broker desired state → station filesystem/processes: tenant-admin paths, exact verification argument arrays, concurrency, and publication policy; authenticated revision, target, capability, absolute/canonical path, and schema validation apply (`packages/agent-runtime/src/desired-state.ts`).
- Station → Codex: untrusted incident evidence and trusted repository instructions enter an offline workspace-write engine sandbox with a credential-minimized environment; output is independently inspected and verified (`services/developer-agent/src/codex-runner.ts`, `services/developer-agent/src/verification.ts`).
- Station → GitHub/Jira: duplicate queries and approved issue/PR writes use local provider CLIs; idempotency markers and post-run remote/reference audits detect unexplained writes (`services/developer-agent/src/github.ts`, `services/developer-agent/src/jira.ts`).
- Protected release builder → Device: a separately managed signing environment
  signs a platform/architecture Device manifest and distribution package; the
  lifecycle runner verifies every manager/supervisor/role component,
  compatibility/rollback metadata, and pinned trust root, then health-checks
  every installed component (`scripts/build-device-release.ts`,
  `packages/device-lifecycle/src/release-verifier.ts`, and
  `packages/device-lifecycle/src/device-update-execution.ts`). GitHub Actions
  are not part of this trust boundary.

#### Diagram

```mermaid
flowchart TD
U["Portal and mobile users"] --> B["Multi tenant broker"]
IDP["OIDC provider"] --> B
M["Monitor agents"] --> B
D["Developer stations"] --> B
B --> PG["PostgreSQL"]
B --> OS["Object storage"]
LOG["Production log sources"] --> M
B --> D
D --> ENG["T3 Code and native Codex execution"]
D --> SCM["GitHub and Jira"]
CI["Protected release builder"] --> REL["Signed release endpoint"]
REL --> M
REL --> D
```

## Assets and security objectives

| Asset | Why it matters | Security objective |
|---|---|---|
| Tenant identity and role claims | Decide every portal/mobile authorization and tenant boundary | C/I/A |
| Pairing keys, setup tokens, Device binding keys, endpoint keys, and access tokens | Authorize installation and endpoints without granting setup-stage operational access | C/I |
| Desired-state revisions | Can authorize repositories, paths, verification commands, concurrency, and live provider writes | I/A |
| Raw logs, incidents, engine streams, and patches | May contain sensitive application/customer data and unreleased source context | C/I |
| Investigation queue and command leases | Drive token/compute spend and autonomous station activity | I/A |
| Local Codex and provider credentials | Permit engine use and provider changes under the user's accounts | C/I |
| Git worktrees and verification results | Determine what code is proposed and whether publication is allowed | I/A |
| Release signing key and pinned public key | Preserve agent binary integrity even if the broker is compromised | C/I |
| Hub deployment secrets and immutable release manifest | Protect OIDC, PostgreSQL, SMTP, sessions, and the code executing behind the public origin | C/I/A |
| Audit and configuration history | Support attribution, rollback, and incident response | I/A |

## Attacker model

### Capabilities

- An unauthenticated internet attacker can reach public broker authentication, enrollment, health, release, and API routes and can send malformed or high-volume requests.
- A compromised low-privilege tenant user can submit operations allowed by that role and can attempt identifier guessing, cross-tenant requests, and ambiguous retries.
- An attacker who controls application input may place prompt-like text, credential-shaped text, oversized content, or path/command strings into production logs.
- A malicious or compromised tenant administrator can exercise the supported central control surface for that tenant. This is an explicitly trusted role, not a machine-local-policy bypass scenario.
- A compromised broker can select a signed agent version and send supported tenant commands, but should not be able to install an unsigned binary or make an agent accept another tenant's message.

### Non-capabilities

- A normal remote attacker cannot directly connect to agents, choose local paths through a monitor event, supply arbitrary shell commands, access station-local Codex/provider tokens through the portal, or merge provider requests through Faultline.
- The model does not assume a remote attacker already controls PostgreSQL, the OIDC signing authority, the release-signing identity, a developer's OS account, or GitHub/Jira accounts. Those compromises are considered when they form a realistic escalation path, but not treated as free prerequisites.

## Entry points and attack surfaces

| Surface | How reached | Trust boundary | Notes | Evidence |
|---|---|---|---|---|
| Portal/mobile API | HTTPS routes and SSE | Internet → broker | OIDC/session auth, RBAC, idempotency and tenant scoping | `services/broker/src/index.ts` / `requirePortalMutation` |
| Apache/Certbot and hosted-hub deploy path | Public `80`/`443` and operator SSH | Internet/operator → ingress/host | Public-PKI renewal, loopback upstreams, host-key checking, immutable artifacts, health-gated release switch and rollback | `docs/deployments/hub.md` |
| Device pairing/finalization and endpoint token minting | HTTPS POST | Unenrolled/setup/enrolled host → broker | 24-hour key, row-locked reservation, setup scope, TPM/Secure-Enclave P-256 proof, role equality, nonce replay protection | `/api/device-enrollment`; `services/broker/src/routes/device-routes.ts`, `services/broker/src/store-device.ts`, `services/broker/src/agent-token-service.ts` |
| Agent WebSocket/long poll | WSS/HTTPS | Agent → broker | Short-lived token, contract header, target/tenant leases | `packages/agent-runtime/src/index.ts` / `runWebSocketSession` |
| Error and artifact ingress | Authenticated HTTPS | Monitor/station → broker | Typed events, size/quota limits, tenant-owned references | `services/broker/src/index.ts` / `/api/agent/events`, `/api/agent/artifacts` |
| OIDC callback and bearer verification | HTTPS redirect/bearer | Identity provider → broker | State, nonce, PKCE, issuer, audience, subject, and expiry | `services/broker/src/oidc-auth.ts` |
| Desired-state application | Broker session | Broker → local machine | Schema/capability/tenant/path validation and revision ordering | `packages/agent-runtime/src/desired-state.ts` |
| Log parsers and classifiers | PM2/files/Azure rows | Production data → agent/model | Untrusted evidence, bounded persistence, structured classifier output | `services/monitor-agent/src/parser.ts`, `services/developer-agent/src/codex-classifier.ts` |
| Coding engine | Codex SDK | Station orchestrator → sandbox | No separate API key, network off, allowlisted environment, isolated worktree | `services/developer-agent/src/codex-runner.ts` |
| Provider adapters | Local CLI subprocesses | Station → GitHub/Jira | Exact adapter arguments, operation markers, dry-run default, post-run audit | `services/developer-agent/src/github.ts`, `services/developer-agent/src/jira.ts` |
| Signed Device update/archive extraction | HTTPS release | Protected builder/broker-selected release → lifecycle runner | Manifest/platform signature, all-component hashes, compatibility/path checks, whole-Device health rollback | `packages/agent-runtime/src/updater.ts`, `services/agent-host/src/index.ts`, `packages/device-lifecycle/src/release-verifier.ts`, `packages/device-lifecycle/src/device-update-execution.ts` |
| Installation, repair, and decommission cleanup | Hub command or local manager | Tenant admin/local OS user → filesystem/services | Typed force/drain command, revocation boundary, native elevation, exact path journal, cleanup defaults | `packages/installer-core`, `packages/device-lifecycle`, `packages/local-manager`, `apps/agent-cli` |

## Top abuse paths

1. Cross-tenant disclosure: attacker obtains a valid tenant-A session → guesses a tenant-B record ID → reaches a route/store method missing organization filtering → reads raw logs or artifacts. Impact: sensitive data breach; every query and object lookup must keep organization as a mandatory predicate.
2. Cross-tenant command execution: attacker creates or replays a command addressed to another tenant's agent → broker routing or local validation accepts it → foreign machine applies configuration. Impact: code/filesystem/provider integrity compromise. Broker target checks and agent-local organization/lease/target checks break this path.
3. Prompt-driven code manipulation: attacker places instructions in a production error → evidence reaches Codex → engine follows log text and makes unrelated changes → weak verification publishes them. Impact: malicious patch. Evidence framing, network-off sandboxing, worktree manifests, change-proportional station verification, approval, and provider audit provide layered controls.
4. Provider side effect outside Faultline: engine invokes a provider client or pushes directly → provider changes occur before the adapter gate. Impact: unauthorized issue/branch/PR. The engine receives no provider token environment, has network disabled, and remote-head/reference audits fail unexplained changes.
5. Broker-to-Device binary substitution: compromised broker points a Device at an attacker archive → lifecycle runner installs it. Impact: machine RCE. Signed all-component manifests, platform signatures, pinned verification keys, archive containment, compatibility/downgrade rejection, and whole-Device rollback prevent installation unless release signing is also compromised.
6. Pairing theft, race, or clone replay: attacker steals a visible 24-hour key, races reservation, copies setup state, or replays token-mint proof → activates or impersonates a Device. Impact: data/command access. OS-validated TLS, first-writer row lock, setup-only scope, non-migratory hardware keys, fresh nonces, role equality, short-lived tokens, rotation, and revocation constrain the path. Before reservation, possession of the key intentionally authorizes the first machine; preregistered hardware is not required.
7. Queue/artifact exhaustion: attacker or broken monitor submits many novel logs/artifacts → queues, storage, classifiers, or Codex spend saturate. Impact: tenant or shared-service outage/cost. Durable rate limits, quotas, load shedding, recurrence gates, station capacity, and bounded buffers constrain it.
8. OIDC claim confusion: token issued for a different audience/issuer or with an injected organization claim is accepted → attacker receives another tenant's privileges. Impact: control-plane takeover. JWT/introspection issuer, audience, subject, expiry and explicit organization/role claim validation are mandatory.

## Threat model table

| Threat ID | Threat source | Prerequisites | Threat action | Impact | Impacted assets | Existing controls (evidence) | Gaps | Recommended mitigations | Detection ideas | Likelihood | Impact severity | Priority |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| TM-001 | Authenticated tenant user or authorization bug | Valid session and a missing tenant predicate | Read/mutate/subscribe to another tenant's state | Log/source disclosure or foreign commands | Tenant data, desired state, agents | Organization IDs in contracts; scoped API/SSE/object lookups; forced PostgreSQL RLS; tenant-scoped transactions/locks; browser/mobile OIDC, RBAC, route-inventory, cross-tenant, and disposable PostgreSQL tests (`services/broker/src/state-backend.ts`, `services/broker/src/routes`) | Trusted broker maintenance/migration code retains an explicit global scope; broker-process compromise can still cross tenant boundaries | Keep forced-RLS, cross-tenant route, OIDC, migration, and multi-broker tests release-blocking; minimize and audit every global-scope operation | Alert on session organization differing from target organization, global-scope use outside maintenance, and rejected cross-tenant attempts | Medium | High | high |
| TM-002 | Compromised tenant admin or broker control plane | Admin identity or broker runtime compromise | Publish malicious but schema-valid paths/commands/live-write policy | Tenant station and provider integrity compromise | Desired state, local files, provider objects | OIDC RBAC, revision history/rollback/audit, typed commands, canonical path checks; monitor data cannot introduce trusted paths (`packages/agent-runtime/src/desired-state.ts`) | Central admin is intentionally authoritative; signed updates do not constrain supported desired state | Require phishing-resistant MFA and conditional access at the IdP; alert on live-write, root, command, and concurrency changes; preserve revision rollback drills | High-risk configuration-change alerts and device rejection metrics | Low | High | high |
| TM-003 | Attacker controlling application-log text | Input reaches a production log and a promoted incident | Inject model instructions that steer an unrelated patch | Malicious or behavior-changing PR | Source changes, engine spend | Log evidence explicitly framed as untrusted; network-disabled workspace sandbox; safe instruction discovery; independent manifest and verification (`services/developer-agent/src/codex-runner.ts`, `services/developer-agent/src/worktree.ts`) | Model behavior is probabilistic; repository tests may have blind spots | Maintain adversarial prompt fixtures and require UI/full-suite gates proportional to change; review generated PR content | Track unexpected file scope, provider-audit failures, and verification-tier mismatches | Medium | High | high |
| TM-004 | Compromised dependency, build job, broker, or release endpoint | Ability to replace advertised/downloaded artifact without signing authority, or compromise signing identity | Install altered, mixed-component, or downgraded Device release | Code execution on monitors/stations | Manager, endpoint binaries, Device credentials | Signed canonical manifest and platform package contracts; every component hash/platform/contract/rollback check; pinned key; safe extraction; all-component health rollback; build-only packager boundary (`scripts/build-device-release.ts`, lifecycle/updater tests) | Signing-key compromise remains catastrophic; production signing identities and clean-machine acceptance are external waits | Use organization-controlled hardware/keyless signing, provenance attestations, protected environment approvers, and periodic trust-root rotation drills; complete the named signing/acceptance waits before public client distribution | Alert on signature failures, downgrade attempts, rollback, component divergence, and canary/stable divergence | Low | High | high |
| TM-005 | Local malware or same-user attacker | Code executes as an endpoint's OS account | Use Device/endpoint signing operations, Codex auth, provider auth, or worktree artifacts | Account abuse and source/data disclosure | Local credentials, source, artifacts | TPM/Secure-Enclave non-migratory keys; DPAPI/Keychain/restricted-file marked fallback; short-lived tokens; credential redaction; engine environment allowlist | A locally privileged attacker may invoke an authorized process even without exporting a hardware key; provider CLIs share the user's account | Keep local IPC ACL-scoped; document endpoint hardening; require reduced-assurance visibility; preserve short token lifetime and rapid revocation | Report assurance fallback, unexpected signing/token minting, identity mismatch, and credential rotation | Medium | High | high |
| TM-006 | Remote attacker, compromised monitor, or noisy application | Reach ingress or control a valid monitor | Flood auth, error, artifact, or queue surfaces | Shared or tenant availability/cost impact | Broker, DB, storage, engine budget | PostgreSQL-backed rate limits, per-tenant quotas/load shedding, size limits, durable dedupe, recurrence gate, bounded disk buffer (`services/broker/src/rate-limit.ts`, `services/monitor-agent/src/event-buffer.ts`) | Fixed-window limits can burst at boundaries; global capacity limits require deployment tuning | Add ingress proxy limits, storage-byte quotas, classifier cost metrics, and tenant circuit breakers based on observed production load | Alert on 429/503, buffer drops, queue age/depth, artifact growth, and classifier failure | Medium | Medium | medium |
| TM-007 | Authenticated user or storage/database corruption | Artifact ID/key confusion or missing organization validation | Retrieve or delete another tenant's detailed artifact | Sensitive log/patch disclosure | Artifact content | Tenant-scoped metadata lookup; generated tenant-prefixed object keys; local path containment; S3 never accepts client object keys (`services/broker/src/artifact-storage.ts`, `services/broker/src/index.ts`) | Storage IAM policy is deployment-specific | Use a broker-only bucket role, encryption, versioning, private endpoints, and tenant-prefix audit checks | Log artifact reads/deletes by tenant and alert on prefix mismatch | Low | High | medium |
| TM-008 | Malicious engine output or compromised provider CLI | Engine/provider process can attempt external writes | Create unexpected commits/issues/PRs or falsify verification | Provider integrity compromise | Repository/provider objects, audit evidence | Engine network disabled and provider auth omitted where practical; adapter-exclusive publication; exact remote-head/reference audit; station-run verification (`services/developer-agent/src/worker.ts`, `services/developer-agent/src/github.ts`) | Provider APIs may have visibility delays; local credential helpers still exist on the host | Add bounded audit retry for eventual consistency and provider-side app/audit-log reconciliation where supported | Alert on unexplained references/commits, audit timeouts, and provider objects lacking operation markers | Low | High | medium |
| TM-009 | Remote attacker with copied pairing/setup material | Pairing key disclosure, setup-state copy, or reservation race | Reserve another machine, widen roles, replay finalize, or use setup scope operationally | Rogue endpoint or cross-tenant access | Pairing keys, Device identity, operational APIs | Fixed expiry; sealed/hash storage; row-locked first reservation; exact role set; setup-token scope; hardware-bound fresh challenge; all-role atomic finalization; idempotency | The first possessor before reservation is authorized by design; hardware is not preregistered | Audit every reveal/reservation/release; rate-limit begin/prove; alert on losing reservation races and setup-scope denial | Pairing reveal/race/lease metrics, duplicate machine commitment, setup API denial | Low | High | high |
| TM-010 | Malicious admin command, compromised lifecycle runner, or path bug | Authorized decommission/repair/update plus unsafe local path | Delete primary checkout, unrelated files, credentials, or broad root; revoke wrong Device | Local data loss or endpoint outage | Repositories, worktrees, Device metadata, service state | Typed cleanup choices; worktrees default retained; exact recorded paths; canonical containment; symlink/reparse rejection; broker target/tenant check; revocation transaction; signed lifecycle runner; destructive-path tests and disposable Linux lifecycle proof | Privileged cleanup is platform-specific; signed Windows/macOS clean-machine uninstall acceptance remains external | Never recursively delete computed broad roots; retain audit tombstones; complete named clean-machine acceptance before public platform release | Alert on cleanup refusal/failure, unexpected target count, decommission cancellation race | Low | High | high |
| TM-011 | Internet attacker, compromised DNS/host, or careless deploy operator | Ingress misconfiguration, secret leakage, or mutable/unverified release | Bypass TLS/routing, expose internal ports, replace the hub, or obtain OIDC/DB/SMTP secrets | Full hosted control-plane compromise or outage | Tenant data, commands, sessions, deployment secrets | The immutable-target/owned-path/database/OpenSSH preflight is implemented; the normative hosted design requires public-PKI TLS, loopback-only upstreams, external root-readable secrets, immutable hashed artifacts, backup, public-origin health checks, deploy locking, atomic switch, and rollback (`scripts/deployment`, `docs/deployments/hub.md`) | The hosted controls are not deployed; `DEPLOY-HUB-001` is active and the identity/mail, update, and live-acceptance tasks remain queued | Complete and verify every WP11 task before first public cutover; minimize SSH/sudo access, firewall nonessential ports, patch Ubuntu/Apache, monitor Certbot, scan artifacts/secrets, and exercise failed-cutover rollback | Alert on certificate expiry, unexpected listeners/routes, release hash mismatch, secret-file permission drift, deploy failure, and rollback | Low | High | high |

## Criticality calibration

- **Critical:** unauthenticated broker RCE; reliable cross-tenant admin takeover; compromise of the release-signing authority leading to automatic code execution.
- **High:** cross-tenant raw-log/artifact access; schema-valid foreign-agent commands; OIDC issuer/audience bypass; malicious patches that pass publication gates.
- **Medium:** tenant-scoped denial of service; delayed provider-audit visibility; local credential fallback weakness requiring same-user machine access.
- **Low:** safe identifier/status disclosure without tenant data; noisy rejected requests; issues requiring both an already-compromised station OS account and no additional privilege gain.

## Focus paths for security review

| Path | Why it matters | Related Threat IDs |
|---|---|---|
| `services/broker/src/index.ts` and `services/broker/src/routes` | Public route authorization, Agent transport, tenant routing, quotas, artifacts, SSE, and command creation | TM-001, TM-002, TM-006, TM-007, TM-009 |
| `services/broker/src/store.ts` and focused store modules | Tenant predicates, leases, idempotency, enrollment, revision, audit, and retention state transitions | TM-001, TM-002, TM-006, TM-009 |
| `services/broker/src/state-backend.ts` | Forced-RLS PostgreSQL transactions, tenant/global maintenance scopes, normalized state, outbox leasing, and multi-instance fan-out | TM-001, TM-006 |
| `services/broker/src/oidc-auth.ts` and `services/broker/src/oidc-bearer.ts` | Issuer/audience/tenant/role derivation for portal and mobile | TM-001, TM-002 |
| `services/broker/src/artifact-storage.ts` | Tenant object-key construction and filesystem/S3 retrieval boundary | TM-007 |
| `packages/agent-runtime/src/index.ts` | Device credentials, token minting, command validation, replay journal, WSS/fallback | TM-001, TM-002, TM-005 |
| `packages/agent-runtime/src/desired-state.ts` | Central policy's filesystem and capability validation | TM-002 |
| `packages/agent-runtime/src/updater.ts` | Signed manifest verification, archive extraction, downgrade and staging policy | TM-004 |
| `services/agent-host/src/index.ts` | Candidate path validation, health promotion, restart, and rollback | TM-004 |
| `packages/platform-crypto` and `packages/platform-crypto-native` | Non-exportable signing, hardware/fallback classification, binding commitment, private-key non-disclosure | TM-005, TM-009 |
| `packages/installer-core`, `packages/device-lifecycle`, and `packages/local-manager` | Setup scope, resumable transaction, native elevation, exact cleanup, decommission and whole-Device rollback | TM-004, TM-009, TM-010 |
| `services/developer-agent/src/codex-runner.ts` | Prompt-injection boundary, sandbox mode, network, and credential environment | TM-003, TM-005, TM-008 |
| `services/developer-agent/src/worktree.ts` | Checkout/instruction/worktree path and symlink boundaries | TM-002, TM-003 |
| `services/developer-agent/src/verification.ts` | Independent publication gate and proportional test selection | TM-003, TM-008 |
| `services/developer-agent/src/github.ts` | Provider write idempotency and remote/reference audit correctness | TM-008 |
| `scripts/install-agent.ts` (compatibility/migration only) | Production-inaccessible legacy installation boundary retained for cutover fixtures | TM-004, TM-005, TM-010 |
| `scripts/build-device-release.ts`, platform installer builders, and the separately managed signing environment | Whole-Device signing authority, build-input integrity, package trust, and artifact handoff | TM-004 |

## Notes on use

- All discovered public, agent, provider, model, filesystem, persistence, update, and operator entry points are represented above.
- Each runtime trust boundary appears in at least one abuse path and threat; the
  protected release build environment is separated from normal runtime
  behavior and from GitHub Actions.
- The context reflects the confirmed multi-tenant/OIDC model, broker authority, no-v1-content-redaction decision, pilot scale, and deferred paying-tenant recovery objectives.
- `docs/security-safety-case-matrix.md` records direct executable coverage for
  all 22 normative safety cases and the exact adversarial/Docker checkpoint.
- The technical review and this threat model are accepted for
  `OPS-SECURITY-001`. Independent third-party penetration testing is outside
  the implementation goal rather than an incomplete product deliverable.
- This model should be updated whenever an adapter, identity-claim mapping, provider-write mechanism, direct SQL repository, or release-signing mechanism changes.
