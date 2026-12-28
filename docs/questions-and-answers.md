# Product questions and answers

This file is the decision log for the one-question-at-a-time discovery process. “Open” entries are intentionally not treated as settled requirements.

## Answered

### Q1. How should Codex authenticate?

**Answer:** Use the Codex SDK/CLI with the developer station's existing authenticated Codex login. The application must not require a separate AI API key.

**Architecture effect:** `@openai/codex-sdk` runs server-side in the developer worker and inherits the local Codex session. The console only receives safe authentication status. Credentials and access tokens are not copied into the broker or UI.

### Q2. What is the minimum signal policy before autonomous work begins?

**Answer:** Each individual error log passes through a nano-class model that estimates whether it is fatal or crash-like. The first novel production or staging incident then receives mini-class triage that estimates severity, whether it appears suppressed or recovered, and whether it likely produced a poor user experience. A full coding-engine investigation waits for a second occurrence within a tenant-configurable sliding recurrence window, which defaults to 24 hours; fatal/crash-like errors bypass recurrence. Environment eligibility, repository mapping, incident deduplication, and tracker duplicate detection remain gates before full engine spend.

**Architecture effect:** Nano and mini are provider-neutral capability classes mapped by each engine adapter to models available through the linked account; broker and station core do not hard-code provider model IDs. An adapter may ship a provider-specific default such as Codex Spark under ADR 0022. “Suppressed” is an inference about application behavior in the telemetry, not a manual suppression feature. A recovered/suppressed incident with no likely user impact is still promoted after recurrence, but at low computed priority. The incident records the resolved models and whether recurrence or fatal/crash bypass promoted it.

### How should Faultline route triage and coding work across engine models?

**Answer:** Use the cheapest model that still has a strong chance of succeeding. For automatic routing, use T3 `gpt-5.6-luna` at `max` reasoning for nano classification, mini triage, semantic duplicate classification, and initial bounded text-only backend fixes. Terra is the automatic read-only visual classifier. Sol at `xhigh` is the automatic route for larger or complex fixes. Spark remains visible only as a legacy manually selectable model when T3 reports it; Faultline does not select it automatically. Escalate when the work becomes broad or complex, verification repeatedly fails, a required engine plugin/tool is unavailable, or UI/visual behavior requires image, browser, or computer-use capability.

**Architecture effect:** Routing is provider-neutral but engine-adapter-aware. Each adapter advertises per-model modalities, tool/plugin availability, complexity class, cost/latency class, automatic task preferences, default reasoning effort, and usage-pool identity when available; for example, a Claude Code adapter may rank Fable above that engine's other models. Automatic preferences are not restrictions: the Hub offers every available model for every route, and a tenant administrator may explicitly override the model and reasoning effort. Explicit selection bypasses adapter task/complexity preferences, while unavailable models and missing concrete modalities, tools, plugins, or selected reasoning support still fail validation. The station records route reasons and preserves the same incident, isolated worktree, current patch, instructions, evidence, and run lineage across handoffs. Visual validation is read-only. This decision is captured in ADR 0022.

### Prototype portal authentication

**Current implementation:** First-run local administrator setup with a salted password hash, an HTTP-only same-site cookie, and a 12-hour in-memory session. Monitor/developer control routes use a separate generated bearer token and are proxied through the authenticated broker.

**Scope:** This is suitable for the loopback-only prototype. Cloud work still requires organization identity, durable revocable sessions, RBAC, device enrollment, and audit records.

### Q3. How is a deployed service mapped to a repository?

**Answer:** Enroll a GitHub repository on the developer station and explicitly associate it with PM2 process names, exact log paths, and optional structured-log service aliases. Exact log paths take precedence over process names, process names take precedence over aliases, and each binding has one repository owner.

**Architecture effect:** In the local prototype, the trusted registry is persisted in ignored `config/repositories.local.json`. The monitor reloads it after console saves and on its discovery interval; event payloads cannot supply local paths or executable policy. In the broker-controlled fabric, the tenant administrator centrally owns repository authorization, source mappings, checkout configuration, verification policy, and publication mode. Agents apply that authenticated desired state; monitor events still cannot supply paths or executable policy.

### Q5. Who authorizes repositories and station execution policy?

**Answer:** The tenant administrator controls all agents enrolled in that tenant from the central hub. The administrator can add repositories and configure checkout roots, verification commands, resource limits, engine settings, and dry-run/live publication mode. These changes are normal desired-state revisions and do not require a machine-local file edit, machine-owner approval, or agent code release.

**Architecture effect:** The agent validates tenant targeting, schema, supported capabilities, and path safety, then applies the revision and reports its identity and author. Provider, engine, and device credential material remains local. Monitor events and investigation payloads still cannot inject trusted paths or executable commands.

### What happens when an assigned repository has no local checkout?

**Answer:** The station searches its configured main source folders. If no checkout exists, it reports `checkout_required` and the hub displays a destination-selection dialog. The tenant administrator chooses a folder on that station; only then does the station clone the repository there. It does not pick a destination or clone automatically.

**Architecture effect:** Repository checkout discovery and clone state are observed broker state. The provider adapter performs the clone, while investigations remain ineligible until checkout materialization succeeds.

### Q6. What verification bar is required?

**Answer:** Verification scales with the change. A small single-file non-UI change needs its focused test. A multi-file change requires the repository's full configured suite. Any UI code change or behavior visible through the UI additionally requires a browser or computer-use test.

**Architecture effect:** The station derives the required tier from the final diff and executes it independently of the engine. Missing required verification blocks publication.

### Q7. How should potentially duplicate issues be handled when confidence is uncertain?

**Answer:** Flag the possible duplicate for a user and do not work it.

**Architecture effect:** An uncertain tracker match becomes a durable review state. Faultline does not invoke the coding engine or create another issue until the ambiguity is resolved.

### How are queued investigations prioritized?

**Answer:** Manual priority overrides everything. Otherwise use a combination of severity, recurrence, and likely user impact. Recovered/suppressed issues with no likely user impact still enter the queue after recurrence at low, non-zero priority because they should still be cleaned up. If computed signals are effectively equal, older work goes first.

### What telemetry redaction is required in v1?

**Answer:** No application-content or PII redaction in v1. Mandatory credential, access-token, authorization-header, and raw-environment hygiene still applies.

### What is Faultline's responsibility for provider-side merging?

**Answer:** Faultline creates/opens pull or merge requests and never invokes merge. It has no opinion about provider-side automatic merge rules and does not inspect, disable, require, or guarantee them.

### How should engine account linking and usage reporting work?

**Answer:** Remaining-limit visibility is the primary requirement. For every linked engine account, show each actual rate-limit window, percent used, and reset time—the same numbers the engine's local status surface uses. This is display-only and never controls investigations. Per-session token/model/cost detail is secondary and does not substitute for limit data. Engines without a limit surface report it unavailable.

**Codex decision:** Prefer the installed Codex app-server's `account/rateLimits/read` snapshot and `account/rateLimits/updated` notifications when supported, using `account/read` or its equivalent to probe the active identity. Fall back to the vendor usage endpoint using the CLI's current authentication from `~/.codex/auth.json`. Codex owns token refresh; Faultline never modifies that file, exports the token, or logs it. Unknown response fields are tolerated. A failed call displays `limit data unavailable` with a safe reason and no stale values, and never affects investigations. Multiple linked account identities are supported, and the auth probe notices when the user changes the active account outside Faultline.

### How is change attribution recorded for a Faultline-created request?

**Answer:** Everything included in the Faultline-created pull/merge request is attributed to its investigation run. Before commit/push, the station records the modified, added, deleted, and untracked files plus the diff summary. No deeper human-versus-engine authorship inference is required inside that request.

### Broker-controlled fabric decisions — 2026-07-22

1. **Tenancy:** Faultline is a multi-tenant service from its first deployment. Every broker-owned record carries an organization identifier, and tenant isolation applies to data, authorization, command routing, queues, notifications, real-time subscriptions, object storage, and audit records.
2. **Configuration application:** A tenant administrator has full central-hub control over agents enrolled in that tenant. Agents automatically apply authenticated desired state, including new repository authorization, checkout roots, verification commands, resource limits, engine settings, and dry-run/live publication mode, with no machine-owner approval or agent code update. Agents mechanically validate schema, capability, tenant targeting, and path safety; this validation is not a separate local policy authority. Observed state records the revision identity and author. Provider, engine, and device credentials remain locally stored and are represented centrally only by opaque references and safe status.
3. **Agent transport:** Use outbound authenticated WebSocket push only. The broker dispatches on work-state changes, and each endpoint persists pushed commands in its own durable local queue before execution. Broker work polling is retired.
4. **Initial scale and concurrency:** Target one to two organizations, about two users, up to twelve monitors, two to three developer stations, and well under one event per second. Each station runs one investigation at a time by default; its maximum is configurable, reported to the broker, and enforced during assignment.
5. **Mobile controls and publication meaning:** The first mobile release supports acknowledge, pause/resume, start investigation, cancel, retry, approve issue/work-item creation, approve pull/merge-request publication, authorized configuration editing, agent-health inspection, and provider-reference links. Publication approval authorizes creating/opening the request only. Faultline never invokes merge and has no opinion about provider-side automatic merge behavior.
6. **Command lifetime and backlog management:** Unclaimed investigation work never expires and remains available to any eligible station. Administrators can inspect, remove, or bulk-clean the backlog. The station repeats tracker duplicate search at claim time and before engine spend to catch work made stale while queued. New desired-state revisions supersede older undelivered revisions for the same agent rather than accumulating indefinitely.
7. **Repository-to-source mappings:** Mappings are centrally authoritative at the broker. Agents have no local association override.
8. **Enrollment and session authentication:** A tenant administrator issues a fixed-24-hour pairing key for Developer, Intake, or both. The first machine atomically reserves it into a durable setup-only transaction, creates a TPM/Secure-Enclave hardware-bound key when available, installs and health-checks every requested role, and only then atomically consumes the key and activates independent endpoint credentials. Setup scope cannot use operational APIs. Software-key fallback is reduced assurance. Endpoint credentials sign requests for access tokens lasting minutes to hours; revocation prevents token minting and new sessions. See installer Q1–Q41 and ADR 0019.
9. **Persistence:** PostgreSQL is the preferred initial system of record and durable command queue, with transactional outbox and object-storage references. A managed queue remains a future scaling path, not a first-release requirement.
10. **Source adapters:** The first release implements exactly PM2, explicit flat files, and Azure Application Insights / Log Analytics. App Insights is mandatory. Systemd journal, Windows Event Log, macOS unified logging, and container sources remain contract-verified but unimplemented.
11. **Human identity:** The hosted portal and mobile clients use the same user identity through a single OIDC-based identity system. Provider choice is an implementation detail; a Keycloak-compatible deployment is acceptable.
12. **Approvals:** No action requires a distinct second human, and the same user may request and approve. Approval records remain durable for audit. Faultline's structural boundary is that it can open but never invoke merge on a pull/merge request; provider-side manual or automatic behavior after creation is outside Faultline's policy.
13. **Retention:** Detailed data defaults to 30 days: raw logs, normalized events, occurrence detail, engine event streams, diffs/patches, verification output, and similar high-volume records. High-level data defaults to one year: incident summaries, run outcomes, provider references, logins, actions, approvals, configuration revisions, and all audits. Tenants may adjust both periods within platform limits. Pull/merge requests must stand on their own after detailed engine artifacts expire.
14. **Automatic updates:** Protected CI signs every compatibility-tested Device release with an Ed25519 key or Sigstore-style identity plus platform distribution signing; the signing key never resides on the broker. Broker desired state selects a Device version and either canary or stable. The Device verifies every component against a pinned trust root, drains Developer, buffers Intake, switches the local manager/supervisors/role binaries, and rolls the entire Device back if any required health check fails. A combined Device waits while the Developer owner is logged out. Stable promotion requires a healthy designated canary Device, and a compromised broker cannot install unsigned or tampered code.
15. **Recovery objectives:** RPO, RTO, geography, and data-residency requirements are intentionally unset for the pilot. Agent buffering and the durable broker queue cover routine outages. Recovery and geographic objectives must be defined before a production commitment to a paying tenant.
16. **Adapter packaging:** Provider and engine adapters ship inside the developer-station binary; source adapters ship inside the monitor binary. Adapter versioning is agent versioning. There is no separate plugin lifecycle or plugin compatibility negotiation.
17. **SCM/tracker pairing:** Each repository's SCM/tracker pairing is centrally configured at the broker only, with no station override or local drift model.
18. **Engine write containment:** Prompts are minimal and task-focused rather than lists of prohibited actions. Provider credentials are withheld from the engine where practical. After every run, the station checks the remote working branch for unrecorded commits and provider references for unrecorded issues or pull/merge requests. The audit is part of the run result, and an unexplained write fails the run.
19. **Agent service identity:** Developer stations run only while the installing user has an active login session so Codex and SCM adapters reuse that user's existing local login without credential copying. Locking is allowed; logout stops Developer and makes it ineligible. Windows uses a hidden per-user task, Linux a non-lingering systemd user unit, and macOS a LaunchAgent. Intake remains a machine service. Packaged identity prefers TPM/Secure-Enclave P-256 keys; DPAPI/Keychain/restricted-file software keys are reduced-assurance fallbacks.
20. **First live hosted hub:** Deploy the real broker and portal at `https://faultline.example.com` on `ubuntu@hub.example.com`. Apache/Certbot expose one public `443` origin: `/` serves the authenticated portal, `/api/*` routes to broker port `9681`, and signed releases use the same origin; internal application and data-store ports remain private. Reuse the SMTP configuration only through server-side secrets. A deterministic Windows/macOS-to-Ubuntu SSH workflow deploys immutable revisions with health-gated rollback. Production deployment is blocked while a production request can reach a stub, simulation, demo/seed behavior, fake-success adapter, or prototype persistence/identity fallback. See ADR 0021 and `docs/deployments/hub.md`.

### User installation and Device lifecycle decisions — 2026-07-23

Installer questions Q1–Q41, their answers, and the implementation mapping are maintained in:

- `docs/user-installer.qna.md`
- `docs/user-installer.plan.md`
- ADR 0018 (unified cross-platform Device installation)
- ADR 0019 (transactional pairing and hardware-bound Device identity)
- ADR 0020 (Hub-directed decommissioning and whole-Device releases)
- ADR 0021 (single-origin hosted hub and deterministic SSH deployment)

Those decisions establish one Device with Developer/Intake child endpoints, signed `.exe`/`.pkg`/`.run` packages for `x64` and `arm64`, Hub-first pairing and removal, user-session-only Developer operation, platform hardware-bound identity with visible fallback, all-role enrollment finalization, whole-Device update rollback, OS-only TLS trust, the exact cleanup defaults, and live acceptance against the production-real single-origin hosted hub.

## Open, in priority order

### Q9. What should the product be named?

“Faultline” is only the scaffold's working title.

This naming decision does not block contracts, broker, runtime, or installer implementation under the working name. It must be resolved before public signed-package metadata, bundle identifiers, publisher presentation, and end-user release documentation are frozen.
