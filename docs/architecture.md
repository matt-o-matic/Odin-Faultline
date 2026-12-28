# Faultline Architecture

Faultline is a broker-controlled, multi-tenant **incident-to-resolution fabric**.
Deployed monitor agents observe production error signals and deliver them to a
central broker; enrolled developer stations triage incidents, gate duplicates,
and — when an incident is novel and eligible — drive the operator-managed T3
Code environment to prepare and verify a fix in an isolated Git worktree.
Faultline can open tracker issues and pull requests after configured approvals,
but it never merges.

This document describes the runtime topology, identity model, persistence
model, and the main process flows. File references point at the authoritative
implementation. The port registry lives in [ports.md](./ports.md); the
normative product requirements are in
[broker-controlled-agent-fabric.plan.md](./broker-controlled-agent-fabric.plan.md).

- [1. System context](#1-system-context)
- [2. Production deployment topology](#2-production-deployment-topology)
- [3. Workspace layout](#3-workspace-layout)
- [4. Identity and authentication](#4-identity-and-authentication)
- [5. Persistence and data model](#5-persistence-and-data-model)
- [6. Process flows](#6-process-flows)
  - [6.1 Telemetry ingestion → incident](#61-telemetry-ingestion--incident)
  - [6.2 Triage and duplicate classification](#62-triage-and-duplicate-classification)
  - [6.3 Promotion, dispatch, and claim](#63-promotion-dispatch-and-claim)
  - [6.4 Investigation execution (T3), verification, publication](#64-investigation-execution-t3-verification-publication)
  - [6.5 Email intake pipeline](#65-email-intake-pipeline)
  - [6.6 Email incident promotion](#66-email-incident-promotion)
  - [6.7 Device enrollment](#67-device-enrollment)
  - [6.8 Device release rollout and supervised update](#68-device-release-rollout-and-supervised-update)
  - [6.9 Hub deployment](#69-hub-deployment)
- [7. Realtime and eventing](#7-realtime-and-eventing)
- [8. Security posture highlights](#8-security-posture-highlights)

---

## 1. System context

One broker is the single authority. Everything else — browsers, mobile
clients, and device endpoints — connects **to** it; the broker never initiates
connections to devices (commands ride the agent-established WebSocket).

```mermaid
flowchart TB
    subgraph Clients
        Browser["Console SPA<br/>(React, in browser)"]
        Mobile["Mobile app<br/>(Expo iOS/Android)"]
        Desktop["Desktop manager<br/>(Electron, local-only UI)"]
        CLI["agent-cli<br/>(TUI local manager)"]
    end

    subgraph Hub["Faultline Hub"]
        Apache["Apache :443<br/>TLS termination + routing"]
        Portal["portal-host :9680<br/>static console + API proxy"]
        Broker["broker :9681<br/>authoritative control plane"]
        Keycloak["Keycloak :9682 (loopback)<br/>OIDC identity /identity"]
        PG[("PostgreSQL<br/>faultline + faultline_identity")]
    end

    subgraph Endpoint["Enrolled device (per machine)"]
        AgentHost["agent-host<br/>supervisor process"]
        MonitorA["monitor-agent<br/>health :9682 loopback"]
        DevA["developer-agent<br/>health :9683 loopback"]
        Lifecycle["lifecycle-runner<br/>privileged one-shot"]
    end

    subgraph External
        T3["T3 Code server<br/>(operator-managed)"]
        SCM["GitHub / Jira /<br/>Azure DevOps"]
        Mail["IMAP / Gmail /<br/>M365 mailboxes"]
        AppIns["Azure Application<br/>Insights"]
        Expo["Expo push service"]
    end

    Browser -->|HTTPS 443| Apache
    Mobile -->|HTTPS bearer| Apache
    Mobile -->|native PKCE| Apache
    Apache -->|"/*"| Portal
    Apache -->|"/api/* /releases/*<br/>(WS upgrade)"| Broker
    Apache -->|"/identity/*"| Keycloak
    Portal -->|"/api /releases proxy"| Broker
    Broker --> PG
    Keycloak --> PG
    Broker -->|discovery, JWKS,<br/>introspection| Keycloak
    Broker -->|push| Expo
    Broker -->|IMAP/OAuth poll| Mail

    AgentHost -->|spawns + health-gates| MonitorA
    AgentHost -->|spawns + health-gates| DevA
    MonitorA -->|"HTTPS events, state<br/>WS /api/agent/socket"| Apache
    DevA -->|"HTTPS claims, artifacts<br/>WS /api/agent/socket"| Apache
    MonitorA -->|tail| PM2Logs["PM2 / flat logs"]
    MonitorA -->|KQL poll| AppIns
    DevA -->|WebSocket| T3
    DevA -->|git / gh spawn| SCM
    Desktop -->|loopback health<br/>+ file state| AgentHost
    CLI -->|loopback health<br/>+ file state| AgentHost
    Desktop -->|spawn elevated| Lifecycle
    CLI -->|spawn elevated| Lifecycle
    Desktop -->|HTTPS enrollment| Apache
    CLI -->|HTTPS enrollment| Apache
```

Key edge properties:

| Edge | Mechanism | Notes |
|---|---|---|
| Console → broker | same-origin `fetch` + cookie; SSE `/api/v1/stream` | `apps/console/src/api.ts` uses `baseUrl: ""`; portal-host CSP is `connect-src 'self'`, so same-origin proxying is mandatory |
| Mobile → broker | `Authorization: Bearer` (Keycloak access token) | OIDC config discovered from `/api/mobile/auth/config` |
| Agents → broker | HTTPS (enrollment, tokens, events, state) + WebSocket `/api/agent/socket` | transport v2; HTTP long-polling removed (`agent-transport-routes.ts`) |
| Broker → agents | commands leased one-at-a-time over the agent's socket | targeting: agent, device, pool, or group |
| Developer agent → T3 | HTTP + WebSocket (`services/developer-agent/src/t3-client.ts`) | T3 orchestration protocol 2 only: `/ws?orchestrationProtocol=2&wsTicket=…`, `x-t3-orchestration-protocol: 2` on HTTP reads; thread projection seeded over HTTP and kept current from sequence-cursored domain events |
| agent-host ↔ agents | spawned child process + loopback `/health` with internal token | no broker traffic from agent-host itself |

> Port note: `9682` is Keycloak **on the hub host** (loopback) and the monitor
> agent's health port **on endpoint machines**. The two never coexist on one
> host. Registry: [ports.md](./ports.md), constants in
> `packages/contracts/src/fabric-core.ts`.

## 2. Production deployment topology

The hosted hub (`https://faultline.example.com`) runs as Docker Compose
containers under `/opt/faultline`, deployed by the immutable release pipeline
(`npm run deploy:hub:production`, playbook in
[deployments/hub.md](./deployments/hub.md)).

```mermaid
flowchart LR
    subgraph Host["ubuntu@hub.example.com"]
        subgraph ApacheL["Apache (host)"]
            A443[":443 TLS<br/>Certbot-managed cert"]
        end
        subgraph Compose["docker compose --project-name faultline"]
            P["faultline-portal-1<br/>faultline-portal:&lt;sha&gt;<br/>127.0.0.1:9680"]
            B["faultline-broker-1<br/>faultline-broker:&lt;sha&gt;<br/>127.0.0.1:9681"]
            K["faultline-identity-1<br/>keycloak:26.8.4 (pinned digest)<br/>127.0.0.1:9682"]
            D[("faultline-postgres-1<br/>postgres:17.12 (pinned digest)<br/>not published")]
        end
        REL["/opt/faultline/releases/&lt;sha&gt;<br/>current → active release"]
        VOL[("faultline-broker-data volume<br/>/app/data/artifacts")]
    end
    A443 -->|"/*"| P
    A443 -->|"/api/* /releases/*"| B
    A443 -->|"/identity/*"| K
    P --> B
    B --> D
    K --> D
    B --> VOL
    REL -.->|build context per release| P
    REL -.->|build context per release| B
```

Deployment invariants:

- **Immutable releases.** Each deploy stages the exact commit under
  `/opt/faultline/releases/<sha>` and builds `faultline-broker:<sha>` and
  `faultline-portal:<sha>` on the host from the release's own Dockerfiles
  (`deploy/docker/Dockerfile.broker`, `Dockerfile.portal`). The compose file is
  release-owned and promoted atomically; the `current` symlink flips only after
  loopback health checks pass (`deploy/ubuntu/configure-and-start.sh`).
- **Third-party images are digest-pinned** (PostgreSQL, Keycloak) and never
  rebuilt.
- **Self-cleaning.** A healthy activation retires all release directories and
  locally built images except the newly active release and the immediately
  previous one (the rollback boundary). Cleanup runs only after the atomic
  switch, so a failed activation can never delete its rollback target.
- **Rollback** is a release switch within the documented database boundary; it
  never downgrades enrolled devices.
- TLS issuance is bootstrap-only; routine deploys verify but never rewrite
  Apache or certificates. Deployment automation never reboots the host.

## 3. Workspace layout

npm workspaces: `apps/*`, `packages/*`, `services/*`.

| Workspace | Role |
|---|---|
| `services/broker` | Authoritative control plane: store, identity, queues, enrollment, releases, email + Azure DevOps intake, realtime fan-out |
| `services/portal-host` | Dependency-free static host for the console build + same-origin reverse proxy of `/api` and `/releases` |
| `services/monitor-agent` | Endpoint intake agent: PM2 / flat-file / Application Insights sources, durable event buffer |
| `services/developer-agent` | Developer station: triage, duplicate gates, worktrees, T3 execution, verification, publication approvals |
| `services/agent-host` | Per-endpoint supervisor: spawns the agent, health-gates staged updates, promotes or rolls back |
| `services/lifecycle-runner` | Privileged one-shot executor for signed install/update/removal plans (no network; file-sidecar output) |
| `apps/console` | React SPA (incidents, runs, approvals, devices, repos, settings); built assets consumed by portal-host |
| `apps/desktop` | Electron **local device manager** (enrollment, repair, removal); opens the hub in the system browser, never embeds it |
| `apps/mobile` | Expo control client; same Keycloak identity as the portal, push notifications via Expo |
| `apps/agent-cli` | TUI local manager shipped inside the device release (enroll, doctor, update, emergency removal) |
| `packages/contracts` | Zod schemas and shared types — the single source of truth for every record shape and protocol payload |
| `packages/agent-runtime`, `broker-client`, `device-lifecycle`, `local-manager`, `installer-core` | Shared agent transport, HTTP client, device lifecycle state machines, local-manager logic, installer plumbing |

## 4. Identity and authentication

Four distinct credential families, deliberately separate:

1. **Portal browser session (cookie).** OIDC authorization-code + PKCE against
   Keycloak (`services/broker/src/oidc-auth.ts`). The broker keeps the sealed
   provider refresh token server-side and issues an `HttpOnly; SameSite=Strict`
   `faultline_session` cookie. Idle 30 min / absolute 12 h / refresh 30 d, with
   race-safe silent renewal. Sessions map to `tenantMemberships` (issuer +
   subject → organization + roles).
2. **Mobile bearer tokens.** The app performs native PKCE directly against
   Keycloak (discovered via `/api/mobile/auth/config`) and sends
   `Authorization: Bearer`. The broker verifies via JWKS (falling back to
   RFC 7662 introspection), pinning issuer and audience
   (`services/broker/src/oidc-bearer.ts`).
3. **Agent tokens (broker-minted, not Keycloak).** Endpoints prove possession
   of their hardware-bound device key (TPM / Secure Enclave / DPAPI, ES256)
   and receive a short-lived EdDSA JWT from the broker's rotatable local key
   ring (`services/broker/src/agent-token-service.ts`). Nonce replay windows,
   one live token per agent, contract + transport version pinned on every
   verification.
4. **Internal service token (local plane).** A random 32-byte file token
   (`data/internal-token`, mode 0600) gates all loopback agent routes, broker
   `/metrics`, and the agent-host health probe. A separate deny-by-default
   capability file governs cross-organization routing-analysis raw reads.

Portal login sequence:

```mermaid
sequenceDiagram
    autonumber
    participant U as Browser
    participant P as portal-host
    participant BR as Broker
    participant KC as Keycloak

    U->>P: GET /api/auth/oidc/start
    P->>BR: proxy
    BR->>BR: mint PKCE verifier + nonce
    BR-->>U: 302 to Keycloak /identity/... (code_challenge S256)
    U->>KC: authenticate (faultline realm, faultline theme)
    KC-->>U: 302 /api/auth/oidc/callback?code=...
    U->>BR: GET /api/auth/oidc/callback (via proxy)
    BR->>KC: authorization-code grant (+ PKCE verifier)
    KC-->>BR: id/access/refresh tokens
    BR->>BR: validate iss/aud/exp/nonce, map claims to<br/>tenantMembership (org + roles)
    BR->>BR: persist PortalSessionRecord (sealed refresh token)
    BR-->>U: Set-Cookie faultline_session (HttpOnly, Strict) + 302 /
    Note over U,BR: subsequent calls: cookie → session lookup →<br/>silent refresh via Keycloak when near expiry
```

Production refuses to start without PostgreSQL, OIDC configuration, a session
secret, and the public URL (`services/broker/src/deployment-mode.ts`); the
local password authenticator exists only in compatibility mode.

## 5. Persistence and data model

### 5.1 State backend

The logical model is a single tenant-scoped document set (`BrokerData`,
`services/broker/src/store-data.ts`). Two backends implement it:

- **FileStateBackend** — one JSON document; dev/test compatibility mode.
- **PostgresStateBackend** (`services/broker/src/state-backend.ts`) — one table
  per collection, uniformly shaped
  `(organization_id, id, document jsonb, updated_at)`, with **forced row-level
  security** keyed on `current_setting('faultline.organization_id')` for every
  tenant table.

Callers never write SQL. All writes go through
`StoreContext.mutate(operation, scope)` where the scope *declares* the
organization, the collections read, the row/collection locks, and append-only
collections. Locks are taken in sorted order as advisory locks plus
`SELECT ... FOR UPDATE`; the transaction diffs the prior document state,
upserts/deletes changed rows, and appends outbox events — atomically, with
serialization-failure retry. The hot incident path has a dedicated workset
mutation that locks one incident plus its jobs/triage tasks/approvals only.

Artifacts (patches, transcripts, email attachments, evidence snapshots) live in
object storage (a local volume in the hosted hub) with retention-bounded
`faultline_artifacts` records pointing at them by `objectKey` and guarded by
`operationKey` idempotency.

### 5.2 Core relationships

```mermaid
erDiagram
    INCIDENT ||--o{ TRIAGE_TASK : "incidentId"
    INCIDENT ||--o{ JOB : "incidentId"
    INCIDENT ||--o{ ARTIFACT : "incidentId (optional)"
    INCIDENT |o--o| INCIDENT : "duplicateOfIncidentId"
    JOB ||--o{ APPROVAL : "jobId"
    JOB ||--o{ T3_SESSION_RECORD : "jobId"
    JOB |o--o| ARTIFACT : "emailLaunchEvidenceSnapshotArtifactId"
    TRIAGE_TASK }o--|| AGENT : "claimedBy"
    JOB }o--|| AGENT : "claimedBy"
    COMMAND }o--|| AGENT : "leasedBy / target"
    COMMAND ||--o{ COMMAND_ATTEMPT : "commandId"
    DEVICE ||--|{ DEVICE_ENDPOINT : "endpointIds (max 2)"
    DEVICE_ENDPOINT ||--|| AGENT : "same id (mon_* / dev_*)"
    AGENT ||--o| OBSERVED_STATE : "agentId"
    AGENT ||--o{ AGENT_SESSION : "agentId"
    DEVICE ||--o| DEVICE_RELEASE_STATE : "deviceId"
    DEVICE |o--o| DECOMMISSION_REQUEST : "decommissionRequestId"
    PAIRING_KEY ||--o{ ENROLLMENT_TRANSACTION : "pairingKeyId"
    ENROLLMENT_TRANSACTION |o--o| DEVICE : "completedDeviceId"
    DESIRED_STATE ||--o{ OBSERVED_STATE : "appliedRevisionId"
    TENANT_MEMBERSHIP ||--o{ PORTAL_SESSION : "membershipId"
```

### 5.3 Email intake chain

```mermaid
erDiagram
    EMAIL_ACCOUNT_STATE ||--o{ EMAIL_DELIVERY_RECEIPT : "accountId"
    EMAIL_DELIVERY_RECEIPT ||--o| EMAIL_INTAKE : "receiptId"
    EMAIL_DELIVERY_RECEIPT ||--o{ EMAIL_ATTACHMENT : "receiptId"
    EMAIL_ATTACHMENT }o--|| ARTIFACT : "artifactId (raw bytes)"
    EMAIL_ATTACHMENT }o--o| ARTIFACT : "decodedArtifactId (extracted text)"
    EMAIL_INTAKE ||--o{ INCIDENT : "incidentIds / issueIncidentIds"
    EMAIL_INTAKE }o--o| EMAIL_CONVERSATION : "conversationId"
    EMAIL_CONVERSATION ||--o{ INCIDENT : "linkedIncidentIds"
    INCIDENT }o--|| EMAIL_INTAKE : "email.intakeId + email.issueId"
```

The incident's `email` metadata block is an **immutable snapshot** of the
classification that created it (intake, issue, category, summary, evidence
attachment ids). Reclassification rewrites the intake's issue candidates and
then reconciles linked incidents onto the new issues
(`refreshEmailIncidentsFromClassification`,
`services/broker/src/email-intake/email-incidents.ts`); the promotion routes
additionally fall back to the incident snapshot so promotion never dangles on a
superseded issue id.

### 5.4 Plumbing collections

| Collection | Purpose |
|---|---|
| `outbox` | Durable change log written in the same transaction as every document sync; `pg_notify` wakes the dispatch loop that feeds SSE and push. Sensitive collections are marked non-publishable. |
| `eventReceipts` | Inbound telemetry de-duplication by `deliveryId` (replayed monitor batches are dropped). |
| `mutationReceipts` | HTTP idempotency ledger for portal mutations (`Idempotency-Key` → cached response). |
| `audits` | Append-only audit trail; auto-promoted to append-only inside every mutation scope so writers never clobber each other. |

## 6. Process flows

### 6.1 Telemetry ingestion → incident

Sources: PM2 log tailing, explicit flat files, and Azure Application Insights
KQL polling (`services/monitor-agent/src/{pm2,file,azure}-monitor.ts`). All
sources are broker-configured desired state; monitor events can never supply
repository paths or commands.

```mermaid
sequenceDiagram
    autonumber
    participant SRC as PM2 / flat file / App Insights
    participant M as monitor-agent
    participant BR as Broker
    participant DB as PostgreSQL

    SRC-->>M: log line / KQL result row
    M->>M: parse → ObservedError<br/>(severity from level, JSON preferred)
    M->>M: append to durable EventBuffer (disk spool)
    loop batch flush with backoff
        M->>BR: POST /api/agent/events/errors/batch (agent JWT)
        BR->>BR: eventReceipts dedupe by deliveryId
        BR->>DB: recordErrorInDocument (workset mutation)
        Note over BR,DB: fingerprint = hash(org | service | env |<br/>repo | normalized message | stack head)
        alt matches fingerprint or alias
            BR->>DB: occurrences++, advanceRecurrence,<br/>severity escalation, priority recompute
        else suppressed by operator signature
            BR->>DB: record suppressed occurrence only
        else novel
            BR->>DB: new incident (open/new) + triage task<br/>(production/staging environments only, quota-gated)
        end
        BR-->>M: 202 accepted
        BR--)BR: broadcast incident.created / incident.updated (outbox → SSE)
    end
```

### 6.2 Triage and duplicate classification

Triage runs on a **developer station**, not the broker: the broker's
`DeveloperWorkDispatcher` pushes a `developer.triage.start` command to a
capability-matched station over its socket. Classification uses the native
Codex adapter with tier-resolved models (nano classification, mini triage,
duplicate classification); duplicate classification always **fails open** to a
`unique` verdict.

```mermaid
sequenceDiagram
    autonumber
    participant BR as Broker
    participant WS as Agent socket
    participant ST as developer-agent
    participant CX as Codex classifier

    BR->>BR: incident created → triage task<br/>(+ up to 8 duplicate candidates when clustering on)
    BR->>WS: developer.triage.start (leased command)
    WS->>ST: command delivery
    ST->>BR: POST /api/agent/triage/:id/claim (300s lease)
    ST->>CX: nano classification (fatal / crash-like / ...)
    opt first occurrence or no pending mini
        ST->>CX: mini triage (severity, summary)
    end
    opt candidates offered
        ST->>CX: duplicate classification (structured output)
    end
    ST->>BR: PATCH /api/agent/triage/:id (results)
    BR->>BR: one transaction: incident.triage, severity,<br/>priority, status new → triaged
    alt verdict likely-duplicate
        BR->>BR: child.duplicateOfIncidentId = primary,<br/>fingerprint → primary.fingerprintAliases,<br/>fold evidence into primary, mark child jobs duplicate
    else possible-duplicate
        BR->>BR: non-blocking duplicateSuggestion
    else unique / fail-open
        BR->>BR: clusterAssessment recorded
    end
    BR->>BR: promotionReason? (fatal | crash-like | recurrence)<br/>→ ensureJob (quota-gated)
```

### 6.3 Promotion, dispatch, and claim

An incident becomes an investigation job either automatically (promotion rule
after triage) or manually from the portal. Dispatch respects station
eligibility, capacity, policy revision currency, and station pinning for
follow-ups.

```mermaid
sequenceDiagram
    autonumber
    participant C as Console
    participant BR as Broker
    participant DP as DeveloperWorkDispatcher
    participant ST as developer-agent

    alt automatic promotion
        BR->>BR: promotionReason → ensureJob (job queued,<br/>incident open/queued, openInvestigations quota)
    else manual start
        C->>BR: POST /api/incidents/:id/jobs
        BR->>BR: manualStartFor gate (not closed, not linked<br/>duplicate, repo mapped, env eligible) → createJob<br/>(priority.manual = 100)
    end
    BR->>DP: notifyDeveloperWorkAvailable
    DP->>DP: reconcile parked approvals, recover expired leases,<br/>pick eligible station (capacity, pinning, config currency)
    DP->>ST: developer.investigation.start<br/>{runId, incidentId, repositorySlug, policyRevisionId}
    ST->>ST: reject if policyRevisionId ≠ applied revision
    ST->>BR: POST /api/agent/jobs/:id/claim
    BR->>BR: job claimed (45s lease), incident active/investigating
    loop while working
        ST->>BR: POST /api/agent/jobs/leases (renewal)
    end
```

### 6.4 Investigation execution (T3), verification, publication

The station runs the engine inside an isolated Git worktree with no provider
credentials where the platform permits. Every state hop is reported with
`PATCH /api/agent/jobs/:id` carrying the claim attempt.

```mermaid
sequenceDiagram
    autonumber
    participant ST as developer-agent (Worker)
    participant BR as Broker
    participant T3 as T3 Code server
    participant GIT as git / gh / tracker
    participant C as Console

    ST->>GIT: tracker duplicate search + reference reconciliation
    alt duplicate found
        ST->>BR: PATCH job → duplicate / possible-duplicate
    else novel
        ST->>GIT: git fetch, isolated worktree<br/>branch faultline/{incident}-{job}
        ST->>T3: GET /api/projects → select or create (projects.mutate)
        ST->>T3: thread.create (exact provider instance + model,<br/>worktreePath) — route asserted, mismatch hard-fails
        ST->>T3: message.dispatch (prompt + stored images)
        loop thread subscription (WebSocket, protocol 2)
            T3-->>ST: domain events (run, message, turn-item,<br/>provider-turn; sequence-cursored)
            ST->>BR: PATCH job (activity, t3Sessions →<br/>t3_session_records)
        end
        ST->>T3: thread.settle once no run is unfinished<br/>(including a checkpoint drain)
        ST->>ST: verification loop: policy argv commands,<br/>20 min/command, attempts recorded with policyHash
        alt verification fails
            ST->>ST: optional higher-capability route handoff
            ST->>BR: PATCH job → failed (recoverable checkpoint)
        else passes
            ST->>ST: patchDigest = sha256(patch) +<br/>publicationPolicyHash (binds approval to this patch)
            ST->>BR: POST /api/agent/artifacts (patch, manifest,<br/>verification output, T3 transcript + rollups)
            ST->>ST: pre-publication provider audit
            alt approval required
                ST->>BR: POST /api/agent/jobs/:id/approvals
                BR-->>ST: parked (station releases capacity)
                C->>BR: PATCH /api/approvals/:id (approve)
                Note over BR: stale subject (patch/policy drift)<br/>rejects and cancels job approvals
                BR->>BR: reconcile parked run → requeue, re-dispatch
                ST->>BR: consume approval
            end
            ST->>GIT: commit + publishChange (issue/PR, never merges)
            ST->>ST: post-publication provider audit
            ST->>BR: PATCH job → complete
            BR->>BR: incident resolved / closed
        end
    end
```

Job states map to incident state/status centrally
(`services/broker/src/job-state.ts`): `complete → resolved/closed`,
`duplicate → known`, `failed → failed/blocked`, active states →
`investigating/active`. Audited verification recovery (`revalidate`) reopens
the retained worktree on the owning station and replays the verification and
publication gates.

### 6.5 Email intake pipeline

Monitored mailboxes are a second incident origin. The pipeline is staged so
that expensive/untrusted work (MIME parsing, attachment decoding,
classification) happens only after a durable delivery-identity decision, and
attachments are decoded only after a clean antivirus scan.

(`services/broker/src/email-intake/pipeline.ts`, worker, classifier,
normalizer; contracts in `packages/contracts/src/email-incident-ingestion.ts`.)

```mermaid
sequenceDiagram
    autonumber
    participant MB as Mailbox (IMAP/Gmail/M365)
    participant W as Email worker (broker)
    participant AV as ClamAV
    participant CL as Email classifier (LLM)
    participant DB as Store

    W->>MB: leased poll (per-account lease + heartbeat)
    MB-->>W: message
    W->>DB: recordDelivery → deterministic receipt<br/>(duplicate ⇒ stop unless reprocessing)
    W->>W: normalize MIME (mailparser), authored contribution,<br/>conversation resolution
    W->>DB: route via tenant filters → unmatched ⇒ hidden intake
    loop each attachment
        W->>AV: scan bytes
        alt clean and supported
            W->>W: decode evidence → markdown<br/>(docx structure, PDF lines, xlsx tables + ISO dates)
            W->>DB: attachment record + raw/decoded artifacts<br/>(operationKey-idempotent)
        else infected / unsupported
            W->>DB: attachment recorded, never sent to model
        end
    end
    W->>CL: classify (untrusted-content sentinels, bounded budgets,<br/>allowed targets + conversation candidates only)
    CL-->>W: disposition + issue candidates + attachment relevance
    alt spam / discussion-only
        W->>DB: intake classified, no incidents
    else conversation-update
        W->>DB: attach to allowed linked incident (timeline entry)
    else actionable
        loop each issue candidate
            W->>DB: project incident (email origin, immutable<br/>email snapshot: intakeId, issueId, evidence ids)
            W->>DB: semantic dedupe vs bounded same-repo candidates<br/>likely-duplicate ⇒ collapse + refresh primary metadata
        end
        W->>DB: intake.issueIncidentIds updated
    end
```

Reprocessing (lookback jobs) and manual reclassification re-run classification
with `reprocessExisting`; the issue list is rewritten and linked incidents are
remapped and regenerated (summary, severity, evidence) rather than left
stranded (§5.3).

### 6.6 Email incident promotion

Promoting an email incident to an investigation snapshots the evidence
immutably before any job is queued.

```mermaid
sequenceDiagram
    autonumber
    participant C as Console (EmailPromotionDialog)
    participant BR as Broker
    participant OS as Artifact storage

    C->>BR: GET /api/email-ingestion/incidents/:id/issues/:issueId/promotion-preview
    BR->>BR: incident → intake → issue candidate
    alt issue superseded by reclassification
        BR->>BR: fall back to incident's immutable email snapshot
    end
    BR->>BR: re-validate each attachment artifact<br/>(category, operationKey, sha256, retention)
    BR-->>C: intake + issue + attachment availability
    C->>BR: POST /api/email-ingestion/intakes/:id/promote<br/>{issueId, prompt, selectedAttachmentIds}
    BR->>BR: attachments must be clean + artifact-backed,<br/>resolve source incident, walk duplicate lineage to primary
    BR->>OS: write EmailLaunchEvidenceSnapshot (immutable,<br/>idempotent per intake+issue)
    BR->>BR: createEmailLaunch → investigation job queued
    BR-->>C: 202 {job, snapshotArtifactId}
```

### 6.7 Device enrollment

Devices carry hardware-bound identities (TPM / Secure Enclave / DPAPI). A
device has at most two endpoints (intake `mon_*`, developer `dev_*`), each
mirrored 1:1 into the agents collection.

```mermaid
sequenceDiagram
    autonumber
    participant A as Admin (console)
    participant BR as Broker
    participant D as Device (desktop/agent-cli installer)

    A->>BR: POST /api/pairing-keys (roles, expiry)
    BR-->>A: one-time display secret (sealed)
    D->>BR: POST /api/device-enrollment/begin<br/>{pairing secret, ES256 bindingKey, machineCommitment,<br/>assurance evidence}
    BR->>BR: reserve pairing key, create enrollment transaction
    BR-->>D: proofNonce
    D->>BR: POST /:id/prove (signature over proof payload)
    BR-->>D: setup-scoped bearer + finalizeNonce
    loop installation
        D->>BR: PUT /:id/steps/:step<br/>(manager_installed → ... → health_verified)
        D->>BR: POST /:id/renew (signed lease extension)
    end
    D->>BR: POST /:id/finalize {endpoint keys + health,<br/>binding signature}
    BR->>BR: activate DeviceRecord + one endpoint/agent per role<br/>(contract version negotiated)
    D->>BR: POST /api/agent-tokens (device-key proof, nonce)
    BR-->>D: short-lived EdDSA agent JWT
    D->>BR: GET /api/agent/socket (WS, transport v2)
```

Decommission mirrors this: a `dcm_*` request (admin-initiated or self-service
signed by the device key) drives drain → ready_for_revocation → revoked, with
cleanup authorization returned to the coordinator endpoint and sockets
force-closed on revocation.

### 6.8 Device release rollout and supervised update

Device releases are signed, per-platform manifests with rollout rings. The
policy holds the fleet until the designated canary reports healthy on the new
version, then promotes the stable ring.

```mermaid
stateDiagram-v2
    [*] --> current
    current --> pending : desired version set<br/>(ring policy)
    pending --> downloading
    downloading --> staged : signature + trust verified
    staged --> draining : updatePolicy drain
    staged --> installing : updatePolicy emergency
    draining --> installing
    installing --> verifying : agent-host spawns new version
    verifying --> healthy : loopback /health gate passes
    healthy --> current : promoted (current.json)
    verifying --> rolling_back : health gate fails
    installing --> rolling_back
    rolling_back --> rolled_back
    rolled_back --> current : previous version restored
    downloading --> failed
    failed --> pending : retry
```

On the machine, `agent-host` is the OS-managed service: it spawns the agent,
probes the loopback health endpoint with the internal token, promotes
`pending-update.json` → `current.json` on success, and rolls back on failure.
Privileged steps run through `lifecycle-runner` with a compiled-in release
trust root and file-sidecar results only.

### 6.9 Hub deployment

```mermaid
sequenceDiagram
    autonumber
    participant OP as Operator (local checkout)
    participant H as Hub host
    participant DC as docker compose

    OP->>OP: clean worktree at exact commit,<br/>npm run check, production inventory
    OP->>OP: deploy:hub --preflight-only<br/>(rejects dirty tree, moving ref, wrong target)
    OP->>H: deploy:hub:production — stage release to<br/>/opt/faultline/releases/{sha} (marker-verified)
    H->>H: promote release-owned compose file atomically
    H->>DC: up postgres → pg_isready gate
    H->>DC: up --build identity broker portal<br/>(images tagged {sha})
    H->>H: loopback health gates: identity OIDC discovery,<br/>Keycloak realm reconcile, broker /health, portal /health
    H->>H: atomic current → releases/{sha} symlink swap<br/>+ runtime.active marker
    H->>H: retire superseded releases + images<br/>(keep active + rollback, best-effort)
    OP->>H: verify TLS + public origin health
    OP-->>OP: acceptance: commit, WS delivery, DB, stability
```

## 7. Realtime and eventing

Everything user-visible is fan-out from the transactional **outbox**:

```mermaid
flowchart LR
    M["Any store mutation"] -->|same transaction| OB[("outbox rows<br/>collection.created/changed/deleted")]
    OB -->|pg_notify| DL["outbox dispatch loop"]
    DL --> SSE["SSE /api/v1/stream<br/>(console EventSource)"]
    DL --> PUSH["Expo push<br/>(mobile preferences)"]
    OB -.->|"redaction: sensitive collections<br/>marked publish:false"| DL
```

- The console subscribes over **SSE**, not WebSocket; Apache disables gzip for
  the stream paths to preserve streaming.
- Agent transport is separate: commands are leased one-at-a-time over the
  agent's WebSocket session, with heartbeat-renewed leases, session supersession
  (a new socket force-closes the old), and stale-session sweeps.
- Inbound idempotency is layered: `eventReceipts` (telemetry deliveries),
  `mutationReceipts` (portal mutations), deterministic ids + `operationKey`
  (email receipts, attachments, artifacts, launches).

## 8. Security posture highlights

- **Tenant isolation** is enforced twice: application-level scoping in every
  store operation and forced PostgreSQL row-level security on every tenant
  table.
- **Untrusted content boundaries:** email bodies/attachments are parsed with
  hardened, allowlisted decoders (zip-container validation, macro/external-link
  rejection, formula stripping, entity decoding only after tag consumption) and
  wrapped in untrusted-content sentinels before any model sees them. Monitor
  events can never supply repository paths or commands — those come only from
  authenticated tenant-admin desired state.
- **Approval binding:** publication approvals bind to the exact patch digest
  and policy hash; any drift cancels the approval rather than publishing stale
  work.
- **Least-privilege processes:** agents listen on loopback only; the
  privileged lifecycle-runner accepts only signed plans against a compiled-in
  trust root and communicates through write-once file sidecars.
- **No self-merge:** Faultline opens issues and pull requests after approvals;
  merging is always a human action. `GITHUB_WRITE_MODE=dry-run` is the
  compatibility default.
- **Immutable evidence:** investigation launches snapshot their evidence into
  content-addressed, retention-bounded artifacts before any job runs.

Threat model: [code-thing-threat-model.md](./code-thing-threat-model.md).
Operational procedures: [operations.md](./operations.md).
