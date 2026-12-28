# Faultline operations runbook

Deployment entry points are separated by target in
[`../Deploy.md`](../Deploy.md): Hub, common Device release, Windows installer,
macOS installer, and Linux installer. Use the matching deployment playbook
before the detailed operational reference below.

Production host reboots, shutdowns, and power cycles are always outside
Faultline automation. A deploy, fix, continue, or general production approval
does not authorize a coding agent to perform them. Kernel or package reboot
markers are informational only and must not block an otherwise healthy
application deploy. A coding agent may reboot production only when the user
explicitly instructs it to reboot that production host.

## Production prerequisites

A production broker refuses to start without PostgreSQL and OIDC. Supply
`DATABASE_URL` (or `DATABASE_URL_FILE`), `FAULTLINE_OIDC_ISSUER`,
`FAULTLINE_OIDC_CLIENT_ID`, the HTTPS `FAULTLINE_PUBLIC_URL` origin, an
explicit same-origin HTTPS `FAULTLINE_OIDC_REDIRECT_URI` ending in
`/api/auth/oidc/callback`, and a deployment-managed
`FAULTLINE_SESSION_SECRET` of at least 32 characters.
`FAULTLINE_COMPATIBILITY_MODE=true` is rejected in production. The JSON file
state backend and local password identity are development compatibility
features only; local setup/login routes are not registered when OIDC is active.
When more than one broker instance is deployed, every instance must receive the
same environment-managed `FAULTLINE_AGENT_TOKEN_KEY_RING`; never generate
signing state independently per replica.

An OIDC outage does not invalidate an existing bounded server-backed browser
session. New sign-in and unverifiable native tokens fail closed with generic
credential-safe errors. Failed discovery is not cached permanently: after the
provider recovers, browser and mobile authentication retry without requiring a
broker restart.

Browser sign-in uses authorization code with PKCE and requests
`offline_access`. The provider refresh token is encrypted before persistence,
never returned to the browser, and rotated through the provider only after the
shorter portal session expires. Active portal cookies remain stable; they are
replaced only when the provider refreshes the session. A successful refresh
starts a new local 30-day refresh window. Logout, membership disablement, and
administrative revocation remove the stored refresh material. The local
refresh window defaults to 30 days and can be changed with
`FAULTLINE_PORTAL_REFRESH_SECONDS`.
The production identity container mounts the release-owned `faultline` login
theme, and deployment reconciliation keeps that theme selected on the realm.

Portal and mobile clients use the explicit `/api/v1/*` public surface. The unversioned `/api/*` paths remain aliases for local-prototype and older-agent compatibility and execute the same authorization and command semantics. Configuration drafts can be checked without publication through `POST /api/v1/configuration/validate`; publication remains a separate, audited desired-state mutation.

The old `/api/agents/enrollment-tokens` plus `/api/agent-enrollment`
one-step flow and old per-Agent release downloads are registered only when an
operator explicitly enables non-production compatibility mode. They do not
exist on a fabric-only broker, and production rejects the compatibility
setting before binding a listener. Existing legacy endpoint keys remain valid
after cutover so those endpoints can reconnect during their re-enrollment
window; that does not reopen either enrollment route.

Application Insights credentials stay on the monitor. Managed identity or
another `DefaultAzureCredential` source may be used with the `default`
credential reference. For named service-principal references, create a local
JSON registry such as `{ "credentials": { "azure-production": { "tenantId":
"...", "clientId": "...", "clientSecret": "..." } } }` and pass
`--azure-credentials-file <path>` to the signed monitor installer. The
installer copies it into the restricted monitor data directory and places only
the local file path—not the credential—into the system-service configuration.
The Hub source definition carries the reference name only. Environment
variables containing dynamically named client secrets are not a supported
credential source.

The Hub also supplies the Log Analytics workspace, KQL query, poll interval,
environment, and repository policy. Production does not read those values from
local environment variables. A query result must project `TimeGenerated` and
`Message`; `Service`, `Stack`, `Severity`, and `EventId` are optional named
columns. The standard `AppExceptions` query projects all six. `EventId` is
strongly recommended so repeated identical exceptions remain distinguishable.
The monitor applies an overlapping UTC query window, durable high-water
checkpoint, and bounded event-key history. It accepts only complete Azure
results, permits one in-flight query per source, and reports schema,
credential, query, or checkpoint failures using safe source-health text.
Telemetry result columns cannot select a repository: source-level ownership
wins, followed only by a centrally configured service association.

PM2 intake is inactive until the Hub publishes an enabled PM2 source to the
target monitor. The source's process filter, environment, source identity, and
repository association are broker desired state. The adapter reads the current
service account's `PM2_HOME/logs` directory and bounded fields from `dump.pm2`;
it never runs the PM2 CLI or ingests the dump's environment map. A broad
process filter excludes Faultline's own PM2 processes unless the source names
one explicitly. Missing PM2 state is an idle condition; permission, cursor, and
configuration conflicts are reported as source failures without credential or
path detail.

Flat-file intake likewise requires an enabled, monitor-assigned Hub source.
Only the source's explicit absolute paths are watched in production;
`FLAT_LOG_PATHS` and the local repository fixture are compatibility-mode inputs
only. New files start at end-of-file, while replacement, truncation, and
rotation retain bounded durable cursor semantics. Missing files remain idle
and are retried. Ambiguous path ownership and permission, cursor, or
configuration failures fail the affected source closed with credential- and
path-safe health detail.

Developer stations must be installed while signed in as the user whose Codex and SCM CLI accounts they should reuse. The installer registers a hidden per-user supervisor (Windows scheduled task, Linux systemd user unit, or macOS LaunchAgent), so credentials stay in that user's platform store and are never copied into a machine account. Monitor agents remain system services. On Windows their device key is protected with machine-scoped DPAPI and their install/data directories are restricted to SYSTEM and Administrators.

On macOS and Linux, Developer reconstructs the owning user's configured
interactive-login shell environment at startup. It imports only approved
toolchain variables such as `PATH`, `JAVA_HOME`, `DOTNET_ROOT`, and version
manager roots; credential and token variables are excluded. Repository
commands still execute as exact argument arrays rather than shell strings.
A failed or unbounded shell probe leaves the endpoint available for status and
repair but disables new developer work.

For the primary T3 investigation route, follow the
[station setup](setup.md#6-make-the-roles-ready-for-work) and
[routing guide](../code-thing.md). Lightweight classification uses native
Codex separately. The following SDK details apply to the native Codex
investigation adapter.

Codex investigations reuse the existing local ChatGPT login through the
workspace-pinned Codex SDK and CLI. Confirm it with
`npm exec -- codex login status`; never configure `OPENAI_API_KEY`, copy
`auth.json`, or send engine credentials to the Hub. Faultline preserves
`CODEX_HOME` only so the CLI can use its own login and refresh behavior. The
engine subprocess receives an isolated ordinary home, no provider token or
SSH-agent environment, no provider CLI configuration, and disabled
interactive Git credential helpers.

The station passes the exact isolated worktree plus the broker-selected model,
sandbox, approval, and network settings to the SDK. Incident evidence is
bounded, credential-redacted, delimiter-encoded, and labeled as untrusted data
inside a minimal investigation prompt. A run succeeds only after the SDK
reports one thread identity, a final agent response, and exactly one completed
turn with valid token counts. A failed event, malformed event, incomplete
stream, process failure, or cancellation fails the investigation rather than
manufacturing a successful result. Retained JSONL and final-response artifacts
are credential-redacted and bounded; independent verification and provider
write audit remain the authoritative gates after the engine exits.

Remaining-limit collection is independent from engine execution. The station
prefers `account/rateLimits/read` from the installed Codex app-server and
refetches when account or limit notifications arrive. Every five minutes by
default it also refreshes the current safe account report; an
`ENGINE_LIMIT_REFRESH_INTERVAL_MS` override is accepted only from one minute
through one hour, so an invalid value cannot create a hot polling loop.

If the installed app-server lacks the limit method, Codex first refreshes its
own persisted login through `account/read`, then Faultline reads the bounded
local `auth.json` without modifying it and calls only the fixed ChatGPT usage
origin. The endpoint is not configurable because redirecting a bearer-auth
request would be a credential-exfiltration path. Tokens stay in the station
request header and never enter arguments, environment, reports, artifacts, or
logs. Helper app-server/login processes receive `CODEX_HOME` but no API,
access, or provider token environment variables.

Available reports contain the provider's actual percent-used and reset time
for every recognized window. Malformed, oversized, failed, or unrecognized
responses replace prior values with `limit data unavailable` and a safe
reason; values are never clamped, estimated, or presented as current after a
failed refresh. Limit availability does not participate in assignment or
investigation eligibility. Current state travels in observed state, while each
collection is retained as a detailed-tier artifact. A read-only live check of
both retrieval paths is available after local ChatGPT login:

```powershell
npm run test:integration:codex-limits
```

GitHub operations reuse that user's installed and authenticated `gh` CLI.
Confirm the account with `gh auth status`; Faultline never reads or exports the
token. `npm run test:integration:github-read` performs a live authentication,
repository-resolution, and novel duplicate-search probe against the current
repository without attempting a write. Set
`FAULTLINE_GITHUB_TEST_REPOSITORY=owner/repository` to select another
read-accessible target.

Repository desired state defaults publication to `dry-run`. Check the
effective policy in **Repos → Publication**. In live mode an eligible
investigation can create a tracker issue before engine execution.
**Ask for approval** gates PR creation and must be selected explicitly.
Each mutation embeds a durable operation marker and
reconciles both indexed search and the recent non-indexed API view before a
retry. Ambiguous markers and an existing unowned pull request on the working
branch fail closed. The broker-configured base branch is passed explicitly;
Faultline never merges.

CLI JSON, repository identity, provider URLs, object numbers, branch names,
remote heads, pagination, and response sizes are mechanically validated.
Issue and pull-request bodies use restricted temporary files instead of
command-line arguments, are credential-redacted, and are removed immediately
after the CLI returns. Post-run audit compares the exact working-branch remote
head, refreshes recorded provider references, and reports any unrecorded
issues or pull requests created during the run.

## Developer verification and publication

The station records the assigned worktree branch and baseline commit before
starting an execution engine. After the engine returns, it confirms that the
repository boundary and branch are unchanged and computes the complete change
against that baseline. Engine-created local commits therefore cannot disappear
from the manifest. Modified, added, deleted, renamed, and untracked files are
recorded; untracked file content is included in the patch artifact. Files that
were already dirty when a same-job worktree resumed are listed separately.

For initial automatic publication the station runs distinct commands from
all focused mappings that match any changed path. If none match, it uses
the full suite or legacy test commands. With no commands it records the
model's report and can continue. Include UI checks explicitly in the
[repository policy](administration.md#choose-verification-commands).
The verification artifact records argument arrays, timestamps, results and
bounded, credential-redacted output. A failed command stops automatic
publication. Review audited overrides separately. Open-PR follow-ups can
update a branch without repeating those checks. Use **Run verification**
to obtain fresh evidence.

Immediately before each provider write, the worker confirms that the
repository policy still exactly matches the policy used for the run. A
desired-state change stops the run before any further write. For publication,
the station soft-resets engine-created commits to the recorded baseline and
creates one `Faultline Agent` commit with investigation, incident, and
fingerprint trailers. The resulting commit and repository-policy hash are
durably recorded before the adapter pushes. A retry may resume that exact
commit only when the branch head and policy hash still match; it never creates
a second commit or reruns the execution engine merely to recover request
creation. The prior credential-redacted engine summary is retained with the
detailed run state so the resumed request remains self-contained.

The pull request documents the incident, root cause, material change summary,
complete pre-publication file manifest, any preexisting dirty files,
independent verification commands/results, and provider references. The text
explicitly attributes the full request to the Faultline investigation and
states that Faultline never merges it. A mechanical audit runs after the
engine and again after publication. Failed audits, unexplained commits, and
unexplained provider references are persisted in the terminal run result and
fail the run.

Jira tracking reuses the owning user's installed and authenticated Atlassian
CLI. Authenticate outside Faultline with `acli jira auth login`; Faultline
executes only the documented `jira auth status`, `jira workitem search`, and
`jira workitem create` commands and never reads or exports the account token.
The Hub binding must contain an exact Jira project key and HTTPS site origin.
The station reports adapter authentication as observed state, and the broker
does not assign a Jira-bound repository to a station whose Jira authentication
probe is unavailable. Before each bounded Jira operation, the adapter selects
the configured site through `jira auth switch --site`; site selection and the
following operation are serialized inside the station so concurrent
investigations cannot cross provider sites. A failed selection fails the
operation before any search or write.

For a read-only live check, set `FAULTLINE_JIRA_TEST_BASE_URL` to the Jira site
origin and `FAULTLINE_JIRA_TEST_PROJECT` to a read-accessible project key, then
run `npm run test:integration:jira-read`. The probe selects the configured
site, performs authentication and unique duplicate searches, reports
`writesAttempted: false`, and never creates or modifies a work item.

Jira duplicate and operation recovery searches cover active and terminal work
items and mechanically confirm the exact fingerprint or operation marker in
the returned description rather than trusting search ranking alone. A recent
bounded scan covers provider indexing delay; more than one matching operation
marker fails closed. Work-item descriptions are credential-redacted and sent
through a restricted temporary `--description-file`, never a command-line
value. Returned projects, keys, URLs, status, timestamps, JSON shape, and
result counts are bounded and validated against the broker binding. The
post-run audit refreshes recorded Jira references and reports unrecorded items
created during the engine window. In a mixed binding, Jira performs only
tracker operations while GitHub performs repository, branch, and pull-request
operations.

## Portal real-time delivery and mobile push

Authenticated portal clients subscribe to `/api/v1/stream` with
`text/event-stream`. Each data event has a stable `evt_pg_<sequence>` identity
in production, carries only bounded routing and state metadata, and is filtered
by both tenant and the subscriber's current role permissions. The broker sends
comment-only heartbeats and revalidates the durable session and membership on
each heartbeat; logout, membership disablement, or role loss closes the stream.
Slow clients are disconnected instead of accumulating an unbounded queue.

Native `EventSource` reconnects with `Last-Event-ID`. PostgreSQL replays retained
events that follow that cursor across broker replicas and restarts. If the
cursor is unknown or has aged out, `stream.connected` reports
`resetRequired: true`; clients must discard local projections and refetch the
authoritative REST resources. Development file persistence offers only a
bounded in-process replay window and uses `evt_local_*` identities.
If a broker loses its PostgreSQL notification transport, it closes live
streams on both loss and recovery. Browser reconnect then uses its durable
cursor, preventing a transient database-listener gap from silently leaving the
portal behind.

Mobile push notifications are hints, never application state or a command
channel. Registrations are tenant- and user-owned, respect per-category
preferences, and cannot be reassigned to another user by presenting the same
provider token. Notification text is generic and contains only a safe
navigation route and optional correlation identity. The client always refetches
the authoritative broker resource after opening a notification. A provider
`DeviceNotRegistered` response disables that token. Provider failures leave the
transactional outbox claim unacknowledged for retry.

Portal command history is available through
`GET /api/v1/commands/history?page=<n>&pageSize=<1..100>` with optional
`state`, `type`, `correlationId`, `from`, and `to` filters. Results contain the
command lifecycle, at most 100 tenant-matched attempts, and bounded result-field
names; result values and credential-like field names are not returned.

## Hosted Hub

Use the [first deployment checklist](deployments/hub.md) for the example
Ubuntu profile. The portal, API, identity provider and signed release downloads
share a single HTTPS origin. PostgreSQL and the application listeners remain
private. The proxy must support WebSocket upgrades and server-sent events.

The preflight validates a clean, immutable local commit against the approved
host, domain, database identity and owned paths. It opens no SSH connection.
Staging and activation use OpenSSH with host-key validation and batch
authentication. The runtime renderer reads STARTTLS mail settings from
`/etc/faultline/secrets/smtp.env` for Keycloak. Validate delivery before
inviting users.

Production deploys also run the production-realness gate. JSON/in-memory state,
local-password compatibility identity, demo seeding, fake mail, simulated
agents, fake-success adapters, and unsigned releases must be unreachable in
production. Provider dry-run remains an intentional safety policy and is not a
simulation.

Run `npm run check:production-inventory` during ordinary development and
`npm run verify:production-readiness` against the production environment before
any deployment mutation. The broker repeats the environment assertion before
binding in production. The maintained classification, reason codes, and
deferred SMTP boundary are documented in
[`production-readiness.md`](production-readiness.md). The verifier reports no
secret values.

## Protected Windows ARM64 release build

Follow the common
[`deployments/device-release.md`](deployments/device-release.md) contract and
the Windows-specific [`deployments/windows.md`](deployments/windows.md)
playbook.

Run `npm run test:windows:arm64-build` on a Windows x64 build station before a
protected ARM64 release. The disposable verification cross-builds and inspects
the ARM64 CNG helper, Intake service host, official checksum-bound Node runtime,
DPAPI native dependency, and unpacked Electron application. It executes only an
x64 build of the CNG helper against the build station's TPM for
create/sign/verify/delete conformance; it does not install a service or an
installer, and it removes its exact temporary build tree.

The production Device release uses
`FAULTLINE_DEVICE_RELEASE_TARGET_ARCHITECTURE=arm64` with the normal protected
release-signing and Windows Authenticode inputs. By default, a cross-build
downloads `win-arm64/node.exe` for the running Node version from the official
Node distribution and verifies it against that version's `SHASUMS256.txt`.
An offline protected builder may instead provide
`FAULTLINE_WINDOWS_NODE_RUNTIME_PATH` plus
`FAULTLINE_WINDOWS_NODE_RUNTIME_SHA256`; both the digest and PE architecture
must match. A missing production signing identity fails before release output is
created. The cross-build check is not a substitute for the separately tracked
clean Windows-on-ARM64 install/TPM/service/UAC/uninstall acceptance task.

## Protected macOS release build

Follow the common
[`deployments/device-release.md`](deployments/device-release.md) contract and
the macOS-specific [`deployments/macos.md`](deployments/macos.md) playbook.

The mandatory sequencing, runtime, prompt, quarantine, and evidence gates are
defined in
[`macos-agent-testing-constitution.md`](macos-agent-testing-constitution.md).
Read and complete that constitution before invoking a protected macOS release
build. In particular, `npm run check` and `npm run test:macos:package` do not
authorize packaging until the pre-package runtime gate passes.

Run the Device release builder natively on each target architecture; macOS
cross-architecture publication is intentionally unsupported. The protected
keychain must contain explicit Developer ID Application and Developer ID
Installer identities named by `FAULTLINE_MACOS_APPLICATION_IDENTITY` and
`FAULTLINE_MACOS_INSTALLER_IDENTITY`. Set their expected public team identifier
in `FAULTLINE_MACOS_TEAM_ID`. The build accepts exactly one complete
electron-builder notarization credential set: App Store Connect API key,
Apple-ID app-specific password, or an existing notarytool keychain profile.

The builder signs the architecture-matched Node runtimes and native identity
providers before calculating the Device manifest. Electron app signing
deliberately excludes those already signed payload paths so their manifest
hashes cannot change. Publication then requires all of the following to pass:

- thin Mach-O architecture checks for Node, platform crypto, and the installed
  application executable;
- Developer ID Application and Installer signatures from the expected team;
- hardened-runtime and strict code-signature validation;
- Gatekeeper application and installer assessments;
- completed package notarization with a locally validated staple; and
- byte-for-byte equality between the signed source payload and the payload
  expanded from the final `.pkg`.

The release builder uses the pinned electron-builder version from the lockfile,
does not accept ad-hoc or unsigned identities, and never places signing or
notarization credentials in the release catalog. Connecting the protected
Apple identities and running clean Intel/Apple-Silicon install acceptance
remain separately tracked operational tasks.

`npm run test:macos:package` exercises the architecture parser, exact payload
comparison, signing/notarization preflight, hardened package configuration, and
expected-team publication checks without requiring Apple credentials.

Do not invoke the electron-builder CLI directly or add platform-specific
package scripts to `apps/desktop`. The supported desktop publication boundary
is `npm run release:device -- <version>`, which assembles the complete signed
Device through fixed programmatic Windows/macOS builders. The repository-wide
`npm run check` includes `check:desktop-packager-policy`; that gate pins the
reviewed build-only advisory graph and rejects runtime reachability, missing
lockfile integrity, ad-hoc package scripts, and new packager import boundaries.

## Whole-Device release rollout and rollback

The common build, acceptance, quarantine, and publication contract is
[`deployments/device-release.md`](deployments/device-release.md). Platform
details remain separate in the Windows, macOS, and Linux playbooks. Product
versions, build IDs, and mandatory three-platform release groups are governed
by [`deployments/device-versioning.md`](deployments/device-versioning.md).

The current builder command `npm run release:device -- <version>` emits two
immutable legacy-coordinate artifacts beneath
`data/device-releases/<platform>/<architecture>/<version>`: the native
end-user installer and `faultline-update-<platform>-<architecture>-<version>.tgz`.
The release catalog publishes a hash and signature for both. The update archive
contains the same signed manifest and complete component set as the installer;
it is not a separately versioned agent or plugin release.

Build and sign releases only in the protected release environment. Supply the
Ed25519 private key as an absolute, protected regular file through
`FAULTLINE_DEVICE_RELEASE_SIGNING_PRIVATE_KEY_FILE` and its public identifier
through `FAULTLINE_DEVICE_RELEASE_SIGNING_KEY_ID`. Inline private-key input
remains available only for compatibility with isolated tests and must not be
used by the production release path. Neither value is broker configuration.
The private key must never be installed on a broker. Each Device binary carries
only the pinned public trust set.
Set `FAULTLINE_COMPATIBLE_FROM` to the explicit comma-separated list of
versions the release may upgrade, including the candidate version. Set
`FAULTLINE_MINIMUM_RETAINED_VERSION` to a version in that list. The protected
builder rejects missing or inconsistent coordinates, and the signed manifest
enforces them locally.

For the complete Linux procedure, follow
[`deployments/linux.md`](deployments/linux.md). On Windows or macOS, build the
production Linux x64 release inside the pinned, disposable Linux builder:

```powershell
$env:FAULTLINE_BROKER_ORIGIN = "https://faultline.example.com"
$env:FAULTLINE_DEVICE_RELEASE_SIGNING_KEY_ID = "<protected-key-id>"
$env:FAULTLINE_DEVICE_RELEASE_SIGNING_PRIVATE_KEY_FILE = "<absolute-private-key-path>"
npm run release:device:linux -- <version>
```

The builder disables networking for the release container, copies the key only
into that ephemeral container with owner-only permissions, verifies the
finished `.run`, and removes its exact container and image. The legacy
per-platform publisher is:

```powershell
$env:FAULTLINE_DEVICE_RELEASE_SIGNING_PUBLIC_KEY_FILE = "<absolute-public-key-path>"
npm run release:device:publish -- "data/device-releases/linux/x64/<version>"
```

The publisher verifies the manifest and both artifact signatures, hashes, and
coordinates before fixed-host SSH. The Hub receiver revalidates the archive
and atomically moves it into `/var/lib/faultline/device-releases`; the broker
mounts that directory read-only. No release key or tenant credential is sent
to the Hub.

After `0.1.88`, that command may stage implementation or private-validation
artifacts but does not satisfy stable publication. Stable publication must use
the coordinated release-group workflow and atomically expose accepted macOS,
Linux, and Windows artifacts for one product version.

An installed Linux Device can also be upgraded directly from a downloaded
signed package:

```text
./faultline-linux-x64-<version>.run --upgrade
```

Run that command as the OS user who owns the Device, without `sudo`. The
installer verifies and stages only its embedded payload, so the upgrade does
not require the Hub or a release download. If Intake is installed, Faultline
requests elevation only for the retained lifecycle runner. The operation
preserves the Device ID, endpoint IDs, credentials, platform-crypto roots, and
installation ownership, then uses the same versioned install, setup-only
health, activation, atomic commit, and rollback path as a broker-directed
update. A package whose signed compatibility list excludes the installed
version is rejected before services are stopped.

A tenant administrator stages one developer endpoint as the canary identity.
The broker resolves its Device and sends the exact build ID and `canary` ring
to every installed endpoint on that Device. On a dual-role Device the privileged
Intake endpoint coordinates the update and asks the Developer endpoint to stop
claiming work. The Developer drains investigations; Intake stops source polling
transiently and flushes its durable event buffer. If the Developer owner is
logged out, the peer health/drain handshake cannot complete and the entire
Device remains on the prior release.

After drain, the coordinator:

1. downloads the immutable update archive over the configured TLS origin;
2. extracts it into an exact marked Faultline lifecycle directory with entry,
   compressed-size, and expanded-size bounds;
3. verifies the signed manifest, platform, architecture, protocol range,
   requested version, compatibility range, and every component hash against
   its pinned public key;
4. writes a durable lifecycle plan and launches the retained previous
   lifecycle runner;
5. stops every installed role, installs the complete release into new
   versioned roots, and starts each endpoint in setup-only mode;
6. health-checks every endpoint and the local manager before activating Intake
   and then Developer; and
7. atomically records the new installation version only after the activated
   endpoints report the exact version healthy.

The lifecycle plan and lock survive endpoint or machine restart. A missing
runner is relaunched; a live runner is not duplicated. The new lifecycle
runner is retained as part of the versioned payload and becomes authoritative
only after successful health checks. If component installation, setup-only
health, activation health, or the manager self-check fails, Faultline restores
the previous service definitions and version, starts the prior endpoints, and
records `rolled_back`. If rollback itself fails, the Device remains `failed`
and requires repair.

The broker stores Device-level desired, current, previous, and staged versions,
manifest hash, ring, per-component health, failure, rollback, and completion
timestamps. Stable promotion is rejected until the designated bound canary
reports the exact release `healthy` and every reported component is healthy.
Legacy-unbound endpoints may authenticate during their re-enrollment window,
but release rollout is governed by the same Device desired-state gate as
current endpoints. Old per-Agent artifact downloads are unavailable outside
explicit non-production compatibility mode.

Before promoting stable, verify the canary in the Hub and run:

```text
npm run check
npm run test:integration:agent
npm run test:integration:developer
npm run test:integration:monitor
npm run test:docker:linux-endpoints
```

The Docker regression builds two real signed Linux Device packages, installs
the first under systemd, upgrades it from the second package while the broker
proxy is stopped, proves protected identity hashes are unchanged, and then
executes the Device coordinator/drain/restart/rollback suites. It removes its
temporary containers and images afterward.

## Backup and restore

Production uses PostgreSQL plus object storage. Run `npm run backup -- --output <new-directory>` with the broker's normal `DATABASE_URL` or `DATABASE_URL_FILE`. The command uses `pg_dump`, hashes every local backup file, and archives local artifact storage. When S3-compatible object storage is configured, the manifest records the external bucket; bucket versioning and an independent backup policy are required because credentials and object contents are intentionally not copied through the broker.

Keep broker signing keys, OIDC client secrets, internal service credentials, and storage credentials in the deployment secret manager and back that manager up through its own supported recovery process. The release-signing private key never belongs to the broker and is backed up by the protected CI/signing system.

To restore, stop every broker process and disconnect portal traffic, then run:

```text
npm run restore -- --from <backup-directory> --confirm-restoration-overwrites-existing-state
```

The restore verifies hashes first, uses `pg_restore --clean --if-exists` for PostgreSQL, and moves any local state/artifact target aside with a `.pre-restore-<timestamp>` suffix before replacement. For external object storage, restore the bucket to the matching point using its versioning/backup controls. Start one broker, verify `/health`, tenant isolation, queue counts, artifact access, and agent authentication, then resume all broker instances and agents.

## Schema deployment and rollback

Broker startup applies forward, transactional, idempotent migrations. Before deploying a broker version that changes schema, take and verify a backup. Deploy one canary broker, allow startup migration to finish, exercise health and tenant smoke tests, then roll the remaining broker instances. Do not run mixed broker versions longer than the compatibility window documented by the release.

Schema rollback is restore-based: stop all brokers, roll the application back, restore the pre-migration backup, validate, and resume traffic. Faultline deliberately does not run destructive down-migrations automatically.

## Routine outage behavior

Agents buffer monitor events within configured count and byte bounds, retry outbound connections with jitter, and reconcile desired state after reconnect. Investigation work remains durable at the broker. Operators should inspect queue depth, dead letters, desired-state drift, heartbeat age, and artifact/triage quotas before restoring agent service after an extended outage.

## Agent command transport

Every Developer and Intake endpoint creates a fresh bounded opaque session
identity after it authenticates with its short-lived endpoint token. The
identity is sent in `x-faultline-session-id`; it is not a credential and is
never reused as a bearer token. Broker state records the tenant, endpoint,
transport, broker instance, broker-receipt heartbeat, and bounded close or
replacement reason. Access tokens and client environment data are not stored
with the session.

The only work transport is outbound WebSocket push. The broker leases and
delivers a command when the command or developer-work state changes; it does
not scan every connected endpoint on a timer. Agent transport protocol v2 is
required during token minting and on authenticated requests. Older agents are
rejected before tenant identity state is read, and the former command, triage,
and investigation polling endpoints return HTTP 410 to authenticated v2
clients.

Only one session may be authoritative for an endpoint: opening a fresh
authenticated session supersedes the prior one and closes its local WebSocket
when present. Agents reconcile desired state and observed capacity once before
opening the socket. Each pushed command is atomically persisted in the local
endpoint identity before acknowledgement, then drained from that local queue.
A reconnect resumes locally persisted work without introducing a broker poll.

The client sends a heartbeat every 15 seconds while a command is active. The
broker accepts only bounded command identifiers actually leased to that
authenticated endpoint and extends those leases using broker receipt time.
Malformed, cross-tenant, foreign-command, superseded-session, stale-session,
and revoked-endpoint heartbeats cannot extend work or connectivity. Sessions
without a heartbeat become stale after 45 seconds. Endpoint or Device
revocation closes active sockets and prevents further token minting.

Operators can inspect the current tenant's bounded session history at
`GET /api/agent-sessions?limit=500`. A normal reconnect shows the former
session as `superseded` or `closed` and exactly one recent session as `active`.
The transport test exercises event-driven delivery, polling retirement,
replacement, abandoned-lease recovery, revocation, and clean closure:

```text
npm run build -w @faultline/broker
npm run test:integration:agent
```

## Lightweight classification

Every distinct production or staging error delivery creates one durable
nano-class task. The first novel incident also requests mini-class triage;
later occurrences receive nano classification only. The broker prevents rapid
occurrences from scheduling duplicate mini work, and it deduplicates a replayed
monitor delivery before classification. Development and test events remain
visible as incidents but do not consume a classifier.

The tenant triage desired state selects provider-neutral `nano-class` and
`mini-class` tiers or exact model identifiers. A developer station maps those
tiers against models exposed by its currently linked engine account. No
station-local environment override may change the selected tiers or redirect
the credential-bearing Codex request. Codex owns authentication refresh;
Faultline reads the current local login for the official Codex backend request,
never modifies `auth.json`, and never reports its token to the broker.

Each completed per-log task retains its exact nano output, resolved model,
engine adapter, account identity, consumption detail when supplied, claim
attempt, and completion time for the detailed retention period. The incident
retains the current mini summary and strongest observed fatal/crash
classification. Malformed, oversized, unauthorized after refresh, unavailable,
or account-switching classification attempts are failures rather than benign
results. Failed tasks retry within the bounded lease policy and surface a safe
reason when retries are exhausted.

Hands-on verification:

1. Link an engine account on a developer station and confirm it reports both
   classifier capabilities.
2. From **Incidents**, send or ingest a unique staging/production error and open
   its detail drawer. It should move from `pending` to `triaged` and show nano
   and mini model results without starting a full investigation.
3. Send the same non-fatal error again with a new delivery identifier. It
   should add one occurrence and one nano result; it must not run mini triage a
   second time.
4. Re-send the first delivery identifier. The broker should acknowledge it
   without increasing occurrences or classifier work.

## Investigation queue

The broker promotes a non-fatal incident after its second occurrence inside the
tenant's sliding recurrence window, which defaults to 24 hours. It records exact
recent occurrence timestamps for the detailed retention period so boundary and
delayed events do not corrupt the window. Once a window qualifies, that evidence
remains durable even if classification finishes later. Fatal or crash-like nano
results bypass recurrence immediately.

Recurrence promotion waits for first-occurrence mini triage so severity,
recovery, and likely user impact are reflected in the initial queue priority. A
terminal mini failure does not strand qualifying work: the broker queues it with
the available telemetry and an honest failed-triage state. A fatal/crash result
never waits for mini. Later stronger evidence reprioritizes the same work item
instead of creating parallel work, and every promotion or upgrade is audited.

Unclaimed investigations have no expiration. They survive broker restart and
all developer stations being offline until an eligible station claims them or a
tenant administrator explicitly removes them. Cleanup requests are fail-closed:
they must name a non-empty set of queued job IDs or explicitly select the entire
tenant queue. Claimed or otherwise active work is never removed by queue cleanup.

Assignment order is:

1. any manually prioritized work, highest manual value first;
2. combined severity, recurrence, and likely user-impact score;
3. oldest enqueue time when computed signals tie.

Recovered or suppressed work with no likely user impact remains at low,
non-zero priority. Every claim is capacity- and repository-eligible and receives
a bounded attempt lease. Before preparing a worktree or invoking the coding
engine, the station repeats the configured tracker search. A confident duplicate
stops; a possible duplicate enters an operator-visible hold until a user selects
the reviewed provider item or marks the incident novel.

Hands-on verification:

1. Ingest the same non-fatal error twice within the configured window. **Runs**
   should show one queued investigation only after mini triage reaches a terminal
   state.
2. Ingest a unique fatal/crash-like error. It should queue on its first
   occurrence and record `fatal` or `crash-like` as its promotion reason.
3. Set a low manual priority on one queued run and leave a higher-computed run
   unmodified. The manually prioritized run should be offered first.
4. Use **Clean queue** to remove one selected queued item, then the whole
   unclaimed backlog. Active work must remain.
5. Configure the tracker fixture to return a possible match. The run should stop
   at `possible-duplicate`, display the exact candidates, and show no engine
   session until the hold is resolved.

## Desired-state publication and reconciliation

Tenant configuration is an immutable revision stream. Every revision carries
the desired-state schema version, tenant, revision identifier, author,
creation time, and bounded audit reason. `PUT /api/v1/configuration` is the
whole-document publication boundary: callers provide the revision they edited,
an audit reason, and the complete typed configuration. A concurrent edit
returns `409` with the current revision identifier instead of overwriting the
newer state. The normal mutation idempotency key still makes a safely retried
publication return the original result.

The broker validates enrolled targets, capabilities, provider bindings,
source/repository associations, target-platform absolute paths, checkout
containment, verification executable arrays, and repository-relative
instruction/test paths before publishing. Unknown configuration fields are
rejected rather than discarded. In particular, no desired-state payload can
add a TLS override, replace release-signing trust, alter Device private keys,
or weaken enrollment/lifecycle authorization. A provider already referenced
by a repository may be disabled; that makes the repository ineligible without
destroying the authoritative pairing.

Developer and Intake endpoints fetch the latest revision through their
authenticated session before starting work or telemetry. They preflight the
complete applicable state, durably persist it, switch runtime configuration,
and only then report its exact revision and author as applied. Failed
preflight or persistence keeps the prior runtime revision active and reports a
bounded rejection. The broker accepts an applied-state report only when the
revision and author exist in the endpoint's tenant, and station capacity must
match the current policy. Superseded configuration commands are not replayed;
reconnect always reconciles directly to the latest revision.

Hands-on verification:

1. Fetch `/api/v1/configuration`, publish an edit with its `revisionId` as
   `expectedRevisionId`, and confirm the response contains a new revision,
   `schemaVersion: 1`, and the supplied audit reason.
2. Submit a second edit using the old expected revision. Expect `409` and the
   current revision identifier; the current configuration must remain
   unchanged.
3. Try a source path outside its target platform semantics, a checkout outside
   the station source roots, an empty verification executable, or an unknown
   `tlsValidationDisabled` field. Each draft/publication must fail without
   creating a revision.
4. Disconnect an endpoint, publish several revisions, and reconnect it. Only
   the newest revision should apply; older queued configuration commands should
   show `expired`, and observed state should identify the newest revision and
   author.

## Developer-station assignment and cancellation

A developer station becomes assignment-eligible only after its authenticated
endpoint session has reconciled the latest desired-state revision and reported
fresh observed state. The report must acknowledge the broker-configured
concurrency limit, expose an authenticated active engine account, and show an
available checkout for each repository it can claim. The broker intersects
that report with the station's tenant, lifecycle, readiness, advertised
provider/tracker capabilities, and centrally configured repository
eligibility. A repository assigned only to another station does not make the
current station reject the tenant-wide desired-state document.

The configured per-station concurrency defaults to one. Claiming is serialized
through the tenant's durable PostgreSQL jobs collection, so multiple broker
replicas cannot exceed that limit even if the latest observed-state capacity
is stale. A start or retry command carries exact incident, repository, or run
constraints; it cannot silently claim a different queued item.

Each claim increments an attempt number. Progress and lease-renewal requests
must include both the job identifier and that attempt. An expired or reassigned
attempt receives a conflict response, and the station aborts the obsolete
local run without reporting false success. The station renews active leases
every ten seconds against a 45-second broker lease. After reconnect it
reconciles desired state, checkout state, engine authentication, repository
catalog, and observed state before accepting new work over the socket.

Cancellation has three durable stages: requested by the tenant, accepted by
the current station attempt, and completed when the worker reports the
terminal `cancelled` result. Once acceptance is recorded, no non-cancelled
terminal result is valid. A queued job is accepted and completed immediately;
an already-terminal job rejects a new cancellation request. The three
timestamps remain in high-level run history after detailed retention expires.

## Provider registry and repository pairing

A tenant administrator registers the safe identity of each provider in the Hub:
adapter type, credential-free HTTPS origin, optional organization/project scope,
label, and enabled state. Provider tokens and CLI credentials never enter the
broker. GitHub registrations can provide both SCM and issue tracking; Jira
registrations provide tracking only. Deferred adapters cannot be registered
until they ship in a Device release with the required capabilities.

Every new or updated repository policy selects an enabled SCM registration and
an enabled tracker registration. The broker rejects unknown, cross-tenant,
scope-mismatched, disabled, and capability-incompatible pairings. A Jira
registration supplies its centrally scoped project key when the repository
does not specify one. Repository policy cannot override the registered provider
host. During state normalization, an old registration-less GitHub policy
receives a deterministic tenant-owned `https://github.com` registration and
both bindings are updated to reference it. Current Hub mutations cannot
produce a registration-less policy, and the station rejects one if malformed
state somehow bypasses broker validation.

The station receives only the safe registration metadata. It combines that
metadata with the repository policy, probes its own local provider tooling, and
reports authentication plus capabilities against the exact registration
identity. A disabled registration makes its repositories ineligible without
exposing or deleting local credentials. Removing a registration is blocked
while a repository still references it.

Hands-on verification:

1. Open **Repositories**, then **Provider registrations**. Add a GitHub
   registration for `https://github.com` and the intended organization scope.
   Add a Jira registration with its Atlassian site origin and project scope if
   Jira owns tracking.
2. Enroll or edit a repository and select the GitHub SCM registration plus
   either the GitHub or Jira tracker registration. Save, refresh, and confirm
   the pairing remains after a broker restart.
3. Disable one selected registration. The registration remains visible as
   disabled, and a matching station can no longer claim that repository.
   Re-enable it to restore eligibility after the station reports authenticated
   capability status.
4. Attempt to remove an in-use registration. The Hub must preserve it and
   explain that repository bindings must be replaced or removed first.

## Repository checkout materialization

Developer stations search only their broker-configured main source folders and
only for repositories assigned by the active desired-state revision. Discovery
matches a checkout by its validated Git remote. One match becomes the observed
checkout; no matches produce `checkout_required`; multiple matches, a symlinked
checkout, or a remote mismatch fail closed and require an administrator to
resolve the ambiguity in the Hub. Monitor events cannot choose a path or cause
a clone.

For a missing checkout, the Hub lists the selected station's configured source
folders and asks a tenant administrator to choose one. The broker records the
exact checkout path in a new desired-state revision and queues a typed
`developer.repository.clone` command tied to that revision. The station rejects
a command for an unassigned repository, an inactive revision, a path outside
the selected root, a symlinked root, or a destination different from desired
state.

The station clones through the repository's provider adapter into a
deterministic, Faultline-marked staging directory beneath the selected root,
validates the resulting remote, and atomically renames it to the requested
destination. A matching destination is adopted idempotently. A conflicting
destination is never overwritten. Restart cleanup may remove only the exact
staging directory carrying the matching Faultline ownership marker; unmarked
or mismatched directories are preserved and reported as failures. Clone
progress and terminal failure remain durable broker state and are visible in
the Hub. Faultline does not maintain clone pools or select destinations
autonomously.

## Retention operations

Tenant retention defaults to 30 days for detailed data and 365 days for
high-level history. Tenant administrators may configure detailed retention from
1–365 days and high-level retention from 30–3,650 days. Changing the periods
does not change the fixed category-to-tier mapping in section 12 of
`broker-controlled-agent-fabric.plan.md`.

The broker runs the tenant-scoped metadata sweep at startup and every six hours
by default. `FAULTLINE_RETENTION_SWEEP_MS` may change that operational cadence.
A tenant administrator can request an immediate sweep with
`POST /api/system/retention/sweep`; it processes only the authenticated tenant,
returns safe aggregate counts, and writes a correlated high-level audit event
with those counts.

Artifact expiry is two phase. The metadata sweep hides the artifact and commits
a durable deletion job containing the object key. The artifact worker runs every
30 seconds by default (`FAULTLINE_ARTIFACT_DELETE_SWEEP_MS`), leases jobs across
broker replicas, and deletes the object. Success removes the artifact metadata
and strips the object key from the retained deletion tombstone. Failure keeps
the durable job and retries with exponential backoff up to six hours; an expired
two-minute worker lease is reclaimable after a broker exits. Retention logs and
API results include counts and opaque deletion-job identifiers only—never object
keys, content, credentials, or raw storage-provider errors.

To inspect a failure, correlate the opaque deletion-job identifier with the
tenant's protected database records. Confirm object-storage availability and
permissions, then allow the retry schedule to continue; restarting a broker is
not required and does not lose the job. Do not manually remove artifact metadata
before object deletion succeeds, because the durable job is the guard against an
untracked orphan.

## Broker observability

The tenant operations snapshot is available to tenant administrators and
operators at `GET /api/system/metrics`. It is calculated from authoritative
durable broker state and never accepts a tenant identifier from the caller.
The authenticated session supplies the tenant scope. The snapshot separates
lifecycle, connectivity, health, readiness, and configuration state, and
includes queue depth, active and oldest lease age, command retry and terminal
outcomes, latency average/p95/maximum, reconnects, recurrence/fatal/duplicate
paths, low-priority cleanup, and retention enforcement counts.

`GET /api/system/audit` provides the bounded operational audit projection.
The supported query fields are `page` (default 1), `pageSize` (default 50,
maximum 100), `outcome`, `actionPrefix`, `from`, and `to`. Unknown fields,
inverted time ranges, and larger pages fail closed. Each result is scoped to
the authenticated tenant and may include safe correlation/trace identifiers,
before/after revisions, and fixed retention counts. It never returns another
tenant's audit rows.

The aggregate Prometheus document is `GET /metrics`. It is not a portal route:
it requires the broker's internal bearer credential stored in
`data/internal-token`. Configure a collector to read that protected file and
send the value as a bearer token without printing or copying it into collector
logs. A missing or incorrect token receives HTTP 401. The aggregate document
has no organization labels and uses only fixed lifecycle/state/outcome labels;
free-form command messages, repository identities, tenant IDs, credentials,
and raw environment values are never metric labels.

Heartbeat age and connected/disconnected state use broker receipt time, not the
agent-reported clock. Agent `observedAt` remains useful diagnostic evidence but
cannot make a stale endpoint appear connected by reporting a future timestamp.
Command terminal audits retain the command correlation and trace IDs, while
their reason is a bounded outcome code such as `capability`, `provider`,
`expired`, or `execution-failed`. A recoverable lease timeout is retained on
the bounded command-attempt history as `lease-expired`.

Hands-on checks:

1. Sign in as a tenant administrator or operator and request
   `/api/system/metrics`; confirm only the current tenant's agents and work are
   counted.
2. Request `/api/system/audit?page=1&pageSize=25&actionPrefix=command.` and
   confirm command creation and terminal events share correlation IDs.
3. Request `/metrics` without the internal bearer token and expect HTTP 401.
   Repeat through the protected collector configuration and confirm finite
   Prometheus values with bounded `state` and `reason` labels.

## Pilot recovery boundary

Formal recovery-time, recovery-point, and geographic objectives are intentionally unset for the pilot. They must be defined and exercised before a paying-tenant production commitment.
