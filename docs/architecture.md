# Faultline architecture

Faultline turns observations into incidents, then hands eligible work to a
Developer station. **The Hub owns the record of work. The station owns the
checkout and executes the work.** An incident can have several runs, and
finishing a run can leave its incident open while a pull request awaits merge.

Use the [user guide](user-guide.md) to work an incident, the
[administration guide](administration.md) to connect a repository, or the
[documentation index](README.md) for deployment and recovery.

- [System context](#1-system-context) · [Deployment](#2-production-deployment-topology) · [Source map](#3-workspace-layout)
- [Identity](#4-identity-and-authentication) · [Storage](#5-persistence-and-data-model)
- [Telemetry](#61-telemetry-ingestion) · [Triage](#62-triage-and-duplicate-classification) · [Dispatch](#63-promotion-dispatch-and-claim) · [Investigation and publication](#64-investigation-and-publication)
- [Email](#65-email-intake-pipeline) · [Evidence](#66-email-incident-promotion) · [Azure DevOps and Odin](#other-hub-sources)
- [Enrollment](#67-device-enrollment) · [Device updates](#68-device-release-rollout-and-supervised-update) · [Hub releases](#69-hub-deployment)
- [Event delivery](#7-realtime-and-eventing) · [Trust boundaries](#8-security-posture-highlights) · [Failure and capacity](#9-failure-and-capacity)

## 1. System context

The Hub is the shared service. Its broker authorizes requests, stores
organization data, decides which work is eligible and dispatches it. A
Device can run Intake, Developer, or both. Each role connects independently.
The arrows below show who initiates each connection.

```mermaid
flowchart LR
    Users["Web, mobile and MCP clients"] --> Hub["Hub broker via HTTPS"]
    Odin["Odin"] --> Hub
    Intake["Intake"] --> Hub
    Intake --> Sources["PM2, files and Application Insights"]
    Dev["Developer"] --> Hub
    Dev --> Work["Git worktrees and checks"]
    Dev --> Engine["Codex and T3 Code"]
    Dev --> Provider["Git host and tracker"]
    Hub --> HubSources["Mail and Azure DevOps"]
    Hub --> State["PostgreSQL and artifacts"]
```

An operator can inspect incidents without an available Developer. Intake
can continue to collect while a station is offline. A new investigation
needs a compatible station with capacity, a usable repository mapping and
the current configuration. The Hub does not clone a repository to run a fix.

| Connection | Protocol and responsibility |
| --- | --- |
| Web console | Same-origin HTTP with a session cookie. Server-sent events (SSE) at `/api/v1/stream` signal changes. |
| Mobile | OIDC bearer token with the broker API. Push notifications point to records that the app must fetch. |
| [MCP](mcp.md) | OAuth-protected tool calls over HTTP. Each call acts with the user's current access. |
| Remote Device | Outbound HTTPS for enrollment, configuration, events, claims and results. WebSocket v2 at `/api/agent/socket` delivers leased commands. The retired polling endpoint returns 410 to authenticated clients. |
| Station to T3 | [T3 client](../services/developer-agent/src/t3-client.ts) uses orchestration protocol 2, HTTP snapshots and a ticketed WebSocket with sequence cursors. |
| Supervisor to role | The local service starts the role and checks its protected loopback health endpoint. |

## 2. Production deployment topology

The [Ubuntu stack](../deploy/ubuntu/compose.production.yml) places a portal,
broker, Keycloak and PostgreSQL behind one [Apache virtual host](../deploy/ubuntu/apache/faultline-ssl.conf).
Keep the API on the same origin as the console. The reference proxy must
forward WebSocket upgrades and stream SSE without buffering.

```mermaid
flowchart TD
    TLS["HTTPS on 443"] --> Proxy["Apache"]
    Proxy -->|Site| Portal["Portal host 9680"]
    Proxy -->|API, releases, MCP and OAuth| Broker["Broker 9681"]
    Proxy -->|Identity| IdP["Keycloak 9682"]
    Broker --> DB[("PostgreSQL")]
    IdP --> DB
    Broker --> Data["Data volume"]
    Broker --> Catalog["Device releases"]
    Broker --> Scan["ClamAV socket"]
```

- `/` serves the compiled console. `/api/`, `/releases/`, `/mcp`, `/oauth/`
  and OAuth discovery go to the broker. `/identity/` goes to Keycloak.
  Port 80 serves certificate validation and redirects to HTTPS.
- The broker mounts persistent data at `/app/data` and reads published files
  from `/var/lib/faultline/device-releases`. The catalog starts empty.
  A source checkout contains the builders, not hosted signed installers.
- On a **Device**, 9682 and 9683 are Intake and Developer loopback ports.
  Plan separate hosts or bindings to avoid the Hub's 9682 identity listener.
  See the [port registry](ports.md).
- The smaller [Docker reference](../deploy/docker/compose.yml) expects an
  external identity provider. [Local compatibility mode](setup.md#1-try-the-local-stack)
  instead uses JSON state, local authentication and loopback agents. Its
  internal endpoints and seed data are for development only.

## 3. Workspace layout

Follow a request from its shared contract into a broker route, then through
the store or a worker. The console calls the broker even when a Device will
ultimately carry out the action.

| Code | Responsibility |
| --- | --- |
| [Console](../apps/console/src) and [portal host](../services/portal-host) | React screens, client state, static delivery and same-origin proxying |
| [Mobile](../apps/mobile) | Expo control client, native sign-in, permissions and push |
| [Broker](../services/broker/src) and [routes](../services/broker/src/routes) | Identity, ingestion, persistence, scheduling, enrollment, release control, notifications and integrations |
| [Intake](../services/monitor-agent/src) | Source adapters, file offsets, normalization and local buffering. The code uses the older term *monitor*. |
| [Developer](../services/developer-agent/src) | Classification, duplicate checks, worktrees, execution, verification and provider writes |
| [Agent host](../services/agent-host) and [lifecycle runner](../services/lifecycle-runner) | Supervision and health checks, then privileged execution of signed lifecycle plans |
| [Desktop](../apps/desktop) and [CLI](../apps/agent-cli) | Local Device management. The Electron manager opens the Hub in a browser. |
| [Contracts](../packages/contracts/src), [runtime](../packages/agent-runtime/src) and [broker client](../packages/broker-client) | Validated records and protocol payloads, authenticated sessions, transport and API calls |
| [Device lifecycle](../packages/device-lifecycle), [local manager](../packages/local-manager) and [installer core](../packages/installer-core) | Shared enrollment, installation and maintenance logic |
| [Platform paths](../packages/platform-paths), [crypto](../packages/platform-crypto) and [native bindings](../packages/platform-crypto-native) | OS-specific locations, identity and key operations |

## 4. Identity and authentication

The production [startup checks](../services/broker/src/deployment-mode.ts)
require PostgreSQL, OIDC, the public origin and deployment secrets.
[Role permissions](../packages/contracts/src/identity.ts) apply within an
organization. Authentication alone does not assign a user to an organization.

```mermaid
sequenceDiagram
    participant User as Browser
    participant Hub as Broker
    participant IdP as Identity provider
    User->>Hub: Begin sign-in
    Hub-->>User: Redirect with PKCE challenge and nonce
    User->>IdP: Authenticate
    IdP-->>User: Redirect with authorization code
    User->>Hub: Complete callback
    Hub->>IdP: Exchange code with verifier
    IdP-->>Hub: Tokens
    Hub->>Hub: Validate identity and resolve membership
    Hub-->>User: Set HTTP-only session cookie
    User->>Hub: Request organization data
    Hub->>Hub: Check session, membership and permission
```

| Principal | Credential boundary |
| --- | --- |
| Browser | [OIDC handler](../services/broker/src/oidc-auth.ts) keeps the sealed refresh token server-side. The browser sends `faultline_session`. |
| Mobile | The [app](../apps/mobile/App.tsx) reads `/api/v1/mobile/auth/config` for native PKCE. The [bearer verifier](../services/broker/src/oidc-bearer.ts) checks issuer and audience. |
| Connected application | A separate [OAuth grant](mcp.md) limits delegated tools. Removing permissions also limits an existing grant. |
| Device endpoint | Enrollment proves possession of keys. The [token service](../services/broker/src/agent-token-service.ts) verifies proofs and issues short-lived signed agent tokens tied to the endpoint and negotiated versions. |
| Local process | A restricted [internal token](../services/broker/src/internal-auth.ts) protects local probes and service calls. A separate, expiring capability controls raw routing analysis. |
| Ingestion source | A source-specific credential authorizes a narrow delivery or polling path. An Odin ingestion key cannot sign in to the console. |

## 5. Persistence and data model

### 5.1 State backend

[BrokerData](../services/broker/src/store-data.ts) describes logical
collections. The [file backend](../services/broker/src/file-state-backend.ts)
writes one JSON document for development. The [PostgreSQL backend](../services/broker/src/state-backend.ts)
stores organization-scoped JSONB records with identifiers and update times.
Application-level scope and forced row-level security constrain tenant reads
and writes.

1. A store operation declares the organization, read set, locks and append-only
   collections. Ordered advisory and row locks coordinate concurrent writers.
2. The transaction applies changes and records outbox events before commit.
   The [job workset](../services/broker/src/state-backend-job-workset.ts)
   narrows contention on the incident, its tasks, jobs and approvals.
3. [Retry handling](../services/broker/src/postgres-transaction-retry.ts)
   covers transient transaction failures. An external push or issue creation
   is outside that transaction and needs its own reconciliation.

[Artifact storage](../services/broker/src/artifact-storage.ts) holds large
objects such as patches, evidence and transcripts. Metadata in the database
identifies the object by `objectKey`. An `operationKey` can identify a retried
write. Restoring only the database can leave valid records pointing at
missing files.

### 5.2 Core relationships

These are logical relationships. A *job* is the broker record behind a run.
A command delivers an instruction to an endpoint. Its delivery and the job's
execution have separate leases.

```mermaid
erDiagram
    INCIDENT ||--o{ TRIAGE_TASK : evaluates
    INCIDENT ||--o{ JOB : tracks
    INCIDENT o|--o{ INCIDENT : groups
    JOB ||--o{ APPROVAL : requests
    JOB ||--o{ T3_SESSION : records
    JOB o|--o{ ARTIFACT : references
    AGENT o|--o{ JOB : claims
    AGENT o|--o{ TRIAGE_TASK : claims
```

A Device corresponds to a machine. An agent corresponds to a role on
that machine. Enrollment activates one or two endpoints, and each can
connect many times over the life of the Device.

```mermaid
erDiagram
    DEVICE ||--|{ ENDPOINT : contains
    ENDPOINT ||--|| AGENT : identifies
    AGENT ||--o{ AGENT_SESSION : connects
    AGENT ||--o| OBSERVED_STATE : reports
    AGENT o|--o{ COMMAND : leases
    COMMAND ||--o{ COMMAND_ATTEMPT : retries
```

The incident retains occurrence history and grouping. An investigation
carries its attempt, repository, station, session, verification outcome and
provider references. The [run projection](../services/broker/src/store-run-projection.ts)
assembles that state for readers. A retained station worktree can outlive
the active lease. Database recovery cannot recreate unpushed work on a lost
station.

### 5.3 Email intake chain

```mermaid
erDiagram
    MAILBOX ||--o{ RECEIPT : receives
    RECEIPT ||--o| INTAKE : routes
    RECEIPT ||--o{ ATTACHMENT : contains
    ATTACHMENT ||--o| ARTIFACT : stores
    ATTACHMENT ||--o| ARTIFACT : decodes
    CONVERSATION o|--o{ INTAKE : associates
    INTAKE ||--o{ ISSUE_CANDIDATE : proposes
    INTAKE ||--o{ INCIDENT : projects
```

One message can produce several candidates, update an existing conversation
or create no incident. An incident carries the intake and issue identifiers,
summary and selected evidence. [Reclassification](../services/broker/src/email-intake/email-incidents.ts)
can replace candidates and remap linked incidents. A launch has its own
snapshot, so later classification changes do not rewrite the evidence used
for that run.

### 5.4 Receipts, history and expiry

| Record | Question it answers |
| --- | --- |
| `eventReceipts` | Has this organization already accepted this delivery ID within retention? |
| `mutationReceipts` | Has this idempotent request already returned a result? |
| `audits` | Who requested or changed something, and which operation did it affect? |
| `outbox` | Which committed changes need to reach subscribers or notification workers? |

Detailed data defaults to 30 days and high-level history to 365. Raw T3
sessions and derived rollups have separate defaults of 90 and 180 days.
Expiry first hides an artifact and queues a durable deletion. A worker
removes the bytes and retries failed deletions. A visible run can therefore
have expired evidence. See [retention operations](operations.md#retention-operations)
and the [retention policy](../services/broker/src/retention-policy.ts).

## 6. Process flows

### 6.1 Telemetry ingestion

Intake reconciles its assigned sources. It tails PM2 log files or explicit
paths and polls Azure Application Insights with KQL. The [tailer](../services/monitor-agent/src/log-tailer.ts)
starts a newly watched file at its end. Newlines complete records. The
[Azure adapter](../services/monitor-agent/src/azure-monitor.ts) tracks its
polling window separately.

```mermaid
sequenceDiagram
    participant Source as Log or query
    participant Intake
    participant Hub as Broker
    participant DB as Store
    Intake->>Source: Read new observations
    Intake->>Intake: Parse and buffer with delivery IDs
    Intake->>Hub: POST /api/agent/events/errors/batch
    Hub->>Hub: Validate endpoint and organization
    loop Each accepted observation
        Hub->>DB: Check delivery receipt
        alt Already processed
            DB-->>Hub: Acknowledge existing delivery
        else New delivery
            Hub->>DB: Apply suppression and grouping, record receipt
        end
    end
    Hub-->>Intake: Batch acknowledgement and item results
    Intake->>Intake: Retire handled items and retry pending deliveries
```

**Delivery and grouping solve different problems.** If the response is
lost, resending the same delivery ID should not add a second occurrence.
Two genuine observations with distinct IDs can increase one incident's
count. The [fingerprint](../packages/contracts/src/runtime-errors.ts) uses
organization, service, environment, repository, normalized message and the
normalized first six stack lines. Aliases can associate additional
signatures with a primary incident. Suppression can keep counting events
without opening or escalating work.

The [buffer](../services/monitor-agent/src/event-buffer.ts) is durable but
bounded. Defaults are 10,000 events and 64 MiB. Overflow discards the
oldest events. A recovered connection cannot retrieve events already lost
to overflow. See [agent routes](../services/broker/src/routes/agent-routes.ts).

### 6.2 Triage and duplicate classification

The broker schedules eligible telemetry for lightweight classification on
a Developer station. Automatic telemetry triage recognizes `prod`,
`production`, `stage` and `staging`, case-insensitively. A `demo` source
is useful for exercising grouping without starting this path.

```mermaid
flowchart TD
    Observation["New observation"] --> Signature{"Known signature?"}
    Signature -->|Yes| Update["Update occurrence history"]
    Signature -->|No| Incident["Record incident"]
    Incident --> Eligible{"Eligible for triage?"}
    Eligible -->|No| Inbox["Visible for review"]
    Eligible -->|Yes| Classify["Station classifies with native Codex"]
    Classify --> Compare["Compare candidate incidents"]
    Compare --> Suggest["Suggest a match for review"]
    Compare --> Link["Link to a primary incident"]
    Compare --> Novel["Evaluate promotion policy"]
    Novel --> Job["Queue eligible investigation"]
```

The [triage worker](../services/developer-agent/src/triage-worker.ts) uses
the [native classifier](../services/developer-agent/src/codex-classifier.ts)
independently of the engine selected for the investigation. Failure of the
optional semantic duplicate check can yield a unique verdict. That fallback
does not resolve a failed required classification or bypass the later
tracker search.

A **suggestion** asks a person to compare incidents. A **linked duplicate**
directs work to its primary. **Combining** selected same-repository incidents
instead gives a run several sources of evidence. Each incident still has its
own history. A possible recurrence of previously resolved work needs a
separate decision about the existing provider reference.

### 6.3 Promotion, dispatch, and claim

An automatic rule or an authorized manual action can promote an incident.
[Eligibility checks](../services/broker/src/store-work-helpers.ts) consider
the repository, origin and environment, incident state, duplicate linkage
and existing investigation. [Launch options](../services/broker/src/investigation-launch-options.ts)
resolve the route. Optional recommendations are off by default. Shadow
mode records a recommendation, and on mode can apply one when the operator
has not supplied an engine override.

```mermaid
sequenceDiagram
    participant Hub as Broker
    participant Queue as Dispatcher
    participant Station as Developer
    Hub->>Hub: Record queued job and incident state
    Hub->>Queue: Signal work available
    Queue->>Queue: Check capacity, capabilities and revision
    Queue->>Station: Lease investigation start command via socket
    Station->>Station: Confirm applied policy revision
    Station->>Hub: Claim job
    Hub-->>Station: Active attempt and lease
    loop During work
        Station->>Hub: Renew lease and report progress for this attempt
    end
    Station->>Hub: Report result or release capacity while parked
```

The [dispatcher](../services/broker/src/developer-work-dispatcher.ts)
matches [station eligibility](../services/broker/src/developer-assignment.ts),
including ownership for retained sessions. Publishing desired state creates
a revision. The endpoint validates, persists and reports what it applied.
An online socket alone is insufficient to claim a job.

Each claim increments an attempt number. Progress and lease renewal are
bound to that attempt. A stale worker must stop if the broker rejects its
claim. Cancellation progresses from request to station acceptance and
then to a terminal result. After acceptance, the worker cannot turn the
cancelled attempt into a success.

[Lease recovery](../services/broker/src/store-lease-recovery.ts) can requeue
untouched work. If the job has an engine session ID or a retained workspace, the broker
parks the run for an operator and invalidates stale approvals. This avoids
starting a second engine on top of uncertain work. A replacement connection
supersedes the old socket. Reconnection does not grant a new worker the
right to reuse the old attempt.

### 6.4 Investigation and publication

The [worker](../services/developer-agent/src/worker.ts) coordinates the
following path for a fresh investigation. A retained run can enter later
at a verification or publication checkpoint.

```mermaid
flowchart TD
    Claim["Claimed job"] --> Search["Reconcile references and search tracker"]
    Search --> Decision{"Duplicate or recurrence?"}
    Decision -->|Yes or ambiguous| Review["Link existing work or request a decision"]
    Decision -->|Clear| Tree["Prepare isolated worktree and baseline"]
    Tree --> Issue["Reuse issue or create one if live and eligible"]
    Issue --> Engine["Run selected engine"]
    Engine --> Manifest["Inspect changes and audit provider state"]
    Manifest --> Verify["Select and run repository checks"]
    Verify -->|Failure| Repair["Retain evidence for repair or review"]
    Verify -->|Continue| Mode{"Publication policy"}
    Mode -->|Dry run| Evidence["Record outcome without publishing"]
    Mode -->|Approval required| Approval["Park for a decision on this change"]
    Mode -->|Automatic| Publish["Recheck policy, commit, push and open PR"]
    Approval -->|Approved and still current| Publish
    Publish --> Track["Track reviews, checks and merge state"]
```

1. **Reconcile before spending a model turn.** Check recorded provider
   references, run the [duplicate gate](../services/developer-agent/src/duplicate-resolution.ts)
   and resolve [recurrences](../services/developer-agent/src/recurrence-publication.ts).
   In live mode the worker can create a missing tracker issue **before**
   executing the engine. PR approval covers the change request.
2. **Isolate the checkout.** [Worktree creation](../services/developer-agent/src/worktree.ts)
   records the branch, root and baseline. The station supplies evidence to
   the selected engine under its configured restrictions. The operator
   manages T3 Code, T3 Connect and provider logins. [T3 routing](../services/developer-agent/src/t3-engine.ts)
   requires the advertised provider, model and options. Faultline does not
   silently substitute another route. A native Codex compatibility adapter
   is available for explicitly selected investigations.
3. **Measure the actual change.** Compare against the baseline, including
   engine-created commits and untracked files. Check branch and root,
   capture the manifest and patch, and audit provider activity.
4. **Select checks.** [Verification](../services/developer-agent/src/verification.ts)
   runs the union of distinct commands from every focused mapping matching
   any changed path. With no focused commands, it uses the full suite or
   legacy commands. With neither, the run can continue on model-reported
   verification alone. Include browser checks explicitly where required.
   A failed configured check stops the automatic path.
5. **Authorize publication.** The repository's effective publication mode
   controls writes. A pending approval releases station capacity and binds
   to the proposed change, patch and policy. Drift invalidates the old
   decision. The station rechecks authorization before writes and records
   the commit and operation markers for [recovery](../services/developer-agent/src/publication-recovery.ts).
   An ambiguous provider result requires reconciliation before retry.
6. **Observe the result.** A [published follow-up](../services/developer-agent/src/published-follow-up.ts)
   can push additional changes without rerunning the full checks. Request
   verification again when needed. Optional [PR monitoring](../services/developer-agent/src/pr-babysitting.ts)
   handles supported review feedback. Faultline never merges. The
   [publication outcome](../services/broker/src/publication-outcome.ts)
   can complete the job and close the eligible incident when all tracked
   requests merge. A closed, unmerged PR needs attention. Merge does not
   establish deployment or production recovery.

#### T3 sessions and retained work

The station reads the operator's catalog through `server.getConfig`,
resolves a [project and session](../services/developer-agent/src/t3-project-session.ts)
and creates a thread bound to the investigation worktree. It checks the
actual route against the requested provider instance, model and options.
Usage reports describe the account. They do not authorize a fallback.

The [sync manager](../services/developer-agent/src/t3-sync-manager.ts)
tracks thread activity independently of the console. T3 domain events
carry sequence numbers. The station can rebuild its view from a snapshot
and continue tracking the thread. Settling an idle thread, retaining the
workspace for a follow-up and deleting that workspace are different
operations. A stored transcript can explain a past run even when the
original files are no longer available.

### 6.5 Email intake pipeline

The broker leases mailbox polling separately from Device work. A durable
delivery decision precedes classification. Routing rules limit candidate
destinations. The [pipeline](../services/broker/src/email-intake/pipeline.ts)
treats message bodies, attachments and extracted text as untrusted input.

```mermaid
sequenceDiagram
    participant Mail as Mailbox
    participant Hub as Broker
    participant AV as ClamAV
    participant Model as Classifier
    Hub->>Mail: Poll under account lease
    Mail-->>Hub: Message
    Hub->>Hub: Resolve receipt, conversation and filters
    loop Each routed attachment
        Hub->>AV: Scan bytes
        AV-->>Hub: Verdict
        Hub->>Hub: Decode only clean supported formats
    end
    Hub->>Model: Bound content and allowed candidates
    Model-->>Hub: Disposition, proposed issues and relevance
    Hub->>Hub: Store review record, update conversation or project issues
```

Unmatched or non-actionable messages need not yield incidents. Reprocessing
can change the set of proposed issues. Review the receipt, classification
and attachment state separately when investigating missing evidence.

### 6.6 Email incident promotion

The promotion preview resolves the candidate or its incident snapshot.
The broker checks the chosen evidence for availability, integrity and
retention, follows duplicate links to the primary and persists a launch
snapshot with the instructions and eligible attachments before queuing work.
A clean scan does not make instructions in an attachment trusted. Never
turn them into repository paths, executable arguments or policy.

### Other Hub sources

- [Azure DevOps](../services/broker/src/azure-devops/worker.ts) uses an
  account and project monitor, overlapping change polling and reconciliation.
  [Filters](../services/broker/src/azure-devops/filters.ts) route work items.
  Configured mappings can also write state back to Azure DevOps. This path
  is independent of the station's GitHub publication mode and the Intake
  role's Azure log query.
- [Odin ingestion](odin-ingestion.md) is push-based. The [store](../services/broker/src/store-odin-ingestion.ts)
  associates the organization, Odin tenant, project and report with a
  receipt and incident. Retried reports reuse that identity. Resolution
  and reopening are separate exchanges. [Evidence retrieval](../services/broker/src/routes/odin-ingestion-routes.ts)
  by a Developer requires a leased job.

### 6.7 Device enrollment

One pairing key authorizes the selected roles for one installation. The
Device creates a binding key and distinct endpoint identities. Protection
depends on the operating system and available key store.

```mermaid
sequenceDiagram
    participant Admin
    participant Hub as Broker
    participant Device as Local installer
    Admin->>Hub: Choose roles and create pairing key
    Admin->>Device: Supply key through installer
    Device->>Hub: Begin enrollment with machine binding
    Hub-->>Device: Challenge
    Device->>Hub: Prove key possession
    Hub-->>Device: Setup credential and renewable lease
    Device->>Hub: Record installation and health steps
    Device->>Hub: Finalize with endpoint keys and signed proof
    Hub->>Hub: Activate Device and selected endpoints
    Device->>Hub: Prove endpoint identity for short-lived token
    Device->>Hub: Open authenticated WebSocket
```

A setup credential only covers installation. Finalization creates one agent
per selected role. During decommission the roles drain, the Hub revokes
authorization and closes sessions, and the local coordinator handles cleanup.
Revocation and removal of files from a machine are distinct outcomes.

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

On the machine, `agent-host` is an OS-managed service. It spawns the agent,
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
    OP->>H: deploy:hub:production stages release to<br/>/opt/faultline/releases/{sha} (marker-verified)
    H->>H: promote release-owned compose file atomically
    H->>DC: up postgres → pg_isready gate
    H->>DC: up --build identity broker portal<br/>(images tagged {sha})
    H->>H: loopback health gates: identity OIDC discovery,<br/>Keycloak realm reconcile, broker /health, portal /health
    H->>H: atomic current → releases/{sha} symlink swap<br/>+ runtime.active marker
    H->>H: retire superseded releases + images<br/>(keep active + rollback, best-effort)
    OP->>H: verify TLS + public origin health
    OP-->>OP: Check commit, WS delivery, DB, stability
```

The [Hub playbook](deployments/hub.md) stages the selected commit under
`/opt/faultline/releases/<sha>`. The [activation script](../deploy/ubuntu/configure-and-start.sh)
moves the current pointer after health checks. Keep the previous release
within the documented [database rollback boundary](operations.md#schema-deployment-and-rollback).
Automation never reboots the host. Switching Hub releases does not change
the software installed on Devices. [Device publication](deployments/device-release.md)
has separate signing, testing and rollout gates.

## 7. Realtime and eventing

PostgreSQL transactions make state changes and their outbox records visible
together. A wake-up tells readers to look for work. After a missed wake-up
a reader can catch up from durable state.

```mermaid
flowchart TD
    Mutation["Broker transaction"] --> Data["Organization records"]
    Mutation --> Outbox["Durable outbox"]
    Outbox --> Cursor["Read changes after stream cursor"]
    Cursor --> Filter["Filter by organization, permission and collection"]
    Filter --> SSE["Send SSE change metadata"]
    SSE --> Refetch["Console fetches current records"]
    Outbox --> Claim["Claim push notification work"]
    Claim --> Push["Deliver mobile notification if enabled"]
    Push --> Mobile["App opens current record"]
```

The [outbox reader](../services/broker/src/state-backend-outbox.ts) supports
sequence-based replay. The console can reconnect with an `evt_pg_` cursor.
A gap outside available history requires refreshing current state. The
[router](../services/broker/src/broker-event-routing.ts) keeps private
collections out of the stream. The [dispatch loop](../services/broker/src/outbox-dispatch-loop.ts)
handles push delivery separately from the Device command queue. An open
portal tab is unnecessary for automation.

## 8. Security posture highlights

- **Policy travels from the Hub to the Device.** Administrators choose roots,
  repositories, verification commands, routes and publication policy.
  The endpoint validates the revision locally. An incoming log line, email,
  ticket or model response cannot grant execution rights.
- **A worktree separates changes.** A check can still execute repository
  code as the station user. Limit the account's access and review the
  repository and commands before enabling automation. Keep provider
  credentials outside prompts and restrict engine access where supported.
- **Evidence can be sensitive.** Redaction and bounded output reduce
  exposure but cannot establish that logs or attachments are safe to share.
  Use synthetic reports for examples. Restrict downloads, raw sessions,
  backups and storage access.
- **A signed build and an authorized Device are separate checks.** The
  privileged runner verifies signed plans. Enrollment governs which Hub
  and roles the installation can use. A release signature alone grants no
  tenant membership.

See the [threat model](code-thing-threat-model.md),
[safety evidence](security-safety-case-matrix.md) and
[operator access guide](administration.md#access-and-data).

## 9. Failure and capacity

| If this stops | What survives | What to check before resuming |
| --- | --- | --- |
| Hub or network | Buffered telemetry up to local limits, persisted queue and session records | Buffer pressure, applied revisions, lease expiry and parked runs |
| Developer or T3 | Broker history and any retained station workspace | Owning station, local branch and existing provider effects before restart |
| Git host or tracker | Recorded references, proposed patch and publication checkpoint where available | Compare remote branch and operation markers before retrying a write |
| Database or artifact volume | Only what remains in the healthy store and coordinated backups | Restore matching state, files and key material, then verify evidence access |
| Push or SSE | Current incident and run records | Refresh authoritative data, then check streaming or notification settings |

Scale by the actual constraint. More Intake endpoints increase source
coverage and can duplicate observations if pointed at the same files.
More eligible Developer slots increase independent work but cannot move
a retained worktree. A broker replica needs consistent storage, keys and
routing in addition to shared PostgreSQL. The reference Compose topology
uses host-local volumes and is a single-host deployment.

For incident response use [troubleshooting](troubleshooting.md),
[broker observability](operations.md#broker-observability) and
[recovery operations](recovery-operations.md). For design rationale see the
[decision records](adr) and [domain glossary](../CONTEXT.md).
