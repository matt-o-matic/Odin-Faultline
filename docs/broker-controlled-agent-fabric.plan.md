# Broker-controlled agent fabric implementation plan

**Slug:** `broker-controlled-agent-fabric`
**Status:** Implementation-ready baseline (revision 8 — hosted-hub deployment and live-system gate resolved)
**Last updated:** 2026-07-23
**Scope:** Architecture and implementation planning only; this document does not authorize development or deployment.

## 1. Purpose

Evolve Faultline from a single-machine prototype into a broker-controlled, cross-platform agent fabric. A cloud broker will be the durable control plane. Hosted web and mobile clients will report status and submit authorized commands to the broker. Deployed monitors and developer stations will maintain outbound connections to the broker, receive commands addressed to their identities, execute only supported operations, and report acknowledgements, progress, and results.

The design must preserve the existing safety invariants: incident deduplication, duplicate-issue detection before automated investigation, isolated automated changes, independent verification before publication, and dry-run publication by default.

**Platform neutrality is a first-class requirement.** Faultline must not be architecturally coupled to any single git host or issue tracker. GitHub (via the authenticated `gh` CLI and GitHub Issues) is the first provider implementation, not the platform. Azure DevOps, Bitbucket, and Jira are named near-term targets. Every capability that touches a git host or issue tracker is expressed through a provider adapter interface defined in section 5.

**Execution delegation is a first-class requirement.** The developer station drives an execution engine; it does not reimplement what the engine already does. Codex is the primary engine and the only one in scope for this revision, but the engine boundary is defined as a replaceable contract (section 6) so that Claude Code, OpenCode, Cursor, and similar locally authenticated agents can be added later without restructuring the station. The delegation boundary matches the installed Codex SDK, which accepts an existing `workingDirectory` and does not create or manage worktrees itself. The station therefore retains a thin worktree harness (already implemented in `services/developer-agent/src/worktree.ts`): it creates and validates an isolated worktree, passes that directory to the engine, and the engine owns everything that happens inside it — repository-instruction reading and the investigate/fix/verify loop. The station's build surface is limited to job claiming, broker-policy enforcement, worktree creation and validation, engine invocation, independent verification, result collection, and provider publication. The station does not grow a broader checkout-management subsystem (managed clone pools, checkout concurrency schedulers, disk-quota management) beyond what the thin harness requires.

## 2. Confirmed requirements

### 2.1 Platform support

- Deployed monitor agents must support Windows, Linux, and macOS.
- Developer-station agents must support Windows, Linux, and macOS.
- Monitor and developer-station agents are two distinct agent types. Both may run on the same machine. They may be combined into a single agent in the future, but the current design keeps them separate.
- One physical installation is represented as a Device with independent monitor/Intake and Developer child endpoints. A single consumer installer and local management experience can install either role or both while retaining separate process identities, credentials, health, and readiness.
- Packaged agents ship as native `x64` and `arm64` artifacts; 32-bit platforms are not supported.
- Windows packaging requires a graphical Desktop Experience and does not support Windows Server Core. macOS supports the current major release plus the previous two. Linux guarantees supported Ubuntu LTS, Debian stable, and RHEL-compatible releases, with other modern `systemd`/`glibc` distributions best-effort.
- Developer runs only while its owning user has an active login session (a locked session remains active). Intake runs at machine scope. Faultline never copies the user's engine/provider credentials into a system identity to keep Developer alive after logout.
- The cloud broker must run as a portable Node.js process.
- The hosted web portal must be deployable as a portable Node.js process on Windows, Linux, or macOS.
- Mobile clients must support iOS and Android.
- PM2 may remain a supported process and log source, but it cannot be the only process model.

### 2.2 Authority and communication

- The cloud broker is a multi-tenant service from the first deployment. Every persisted record, authorization check, command route, queue operation, notification, real-time subscription, object-storage reference, and audit event must be scoped to an organization; cross-tenant access is a release-blocking security defect.
- The broker is the primary control plane and source of centrally managed desired configuration.
- A tenant administrator has full central-hub control over every monitor and developer station enrolled in that tenant, including repository authorization, checkout locations, verification policy, resource limits, engine settings, and provider publication mode.
- The hosted portal and mobile clients are control and reporting interfaces for the broker.
- Portal and mobile clients must not connect directly to deployed monitors or developer stations.
- Monitors and developer stations must initiate outbound connections to the broker so that inbound firewall or NAT access is unnecessary.
- Commands must be targeted to a particular agent, developer station, logical group, or capability-qualified pool.
- Commands must be durable, observable, retryable, and idempotent. Operational commands may expire by type; unclaimed investigation work does not expire, and desired-state delivery uses revision supersession instead of an indefinite configuration-command backlog.
- Agent state must distinguish desired configuration from observed configuration.
- Agents automatically apply authenticated, tenant-authorized broker desired state after schema, platform-capability, and path-safety validation. Applying broker-managed configuration does not require a separate machine-owner approval or an agent code update.
- Investigation work is queued for an eligible tenant-scoped developer-station pool rather than permanently addressed to one station. Eligibility includes centrally configured repository access, engine/provider capability, availability, and capacity.
- Developer-station concurrency is configurable per station and defaults to one active investigation.
- Tenant administrators create 24-hour pairing keys for Developer, Intake, or both; enrollment is a leased, resumable, all-requested-roles transaction and the key is consumed only after successful installation and health verification.
- Hub-initiated Device or role removal supports force-now or drain-active-work modes. Draining makes the target ineligible for new work and accepts only uninstall cancellation until revocation begins.
- The first live hosted hub is the single public origin `https://faultline.example.com` on port `443`. Apache HTTP Server and Certbot terminate TLS; `/api/*` routes to the loopback broker on `9681`, `/releases/*` routes signed artifacts to that broker, and `/` routes to the loopback portal host on `9680`. Internal application and data-store ports are never public.

### 2.3 Safety invariants (platform-agnostic)

These invariants were previously expressed in GitHub-specific and Codex-specific terms. They are requirements of the system, not of any provider or engine, and must hold for every provider adapter and every execution engine.

- **Publication mode.** `WRITE_MODE=dry-run` is the default for all provider write operations (issues, branches, pull/merge requests) regardless of provider. A tenant administrator may centrally elevate a repository policy to live writes through an authenticated, audited desired-state revision. Approval to publish a pull or merge request authorizes creating/opening it only; Faultline never merges it.
- **Approval gating.** Human-approval gates are implemented in the broker and surfaced through the portal and mobile clients. An authorized user's request or approval may satisfy a gate; no second-person or four-eyes approval is required by Faultline. Approval gating must not depend on any provider-specific mechanism (for example, GitHub Environment protection rules), because such mechanisms do not exist uniformly across providers.
- **Duplicate detection before spend.** Issue-tracker duplicate search must happen before engine work begins. The search is executed through the configured tracker adapter (GitHub Issues and Jira in the first release, per section 2.5). A confident duplicate stops work. An uncertain possible duplicate is flagged for a user and also stops work; Faultline does not investigate until a user resolves the ambiguity.
- **Model-assisted lightweight triage.** Each individual error log first passes through a nano-class classifier that estimates whether it is fatal or crash-like. A first novel incident then passes through a mini-class triage model that estimates severity, whether the error appears suppressed or recovered, and whether it likely caused a poor user experience. “Suppressed” here describes application behavior inferred from telemetry; it is not a manual suppression control. Neither classifier invokes a full coding run. The T3 adapter defaults both classifier stages to `gpt-5.6-luna` at `max` reasoning. A second occurrence within a tenant-configurable sliding recurrence window—24 hours by default—promotes every non-fatal incident to full investigation. An incident classified as recovered/suppressed with no likely user impact is still promoted, but begins at low computed priority so cleanup is not lost. A fatal or crash-like classification bypasses recurrence and is immediately eligible. Incident and tracker duplicate gates still run before any full engine spend.
- **No exported credentials.** No component may require `OPENAI_API_KEY` or an equivalent engine API key; execution-engine runs reuse the developer station's locally authenticated engine login (the Codex login for the first engine; the same principle applies to any future engine such as Claude Code). Provider authentication likewise reuses locally authenticated tooling (the `gh` CLI for GitHub; equivalent authenticated CLI or credential mechanisms per provider).
- **Constrained monitor events.** Monitor events may identify services, sources, and repository references, but may not supply trusted local paths, prompts, or executable commands.
- **Isolated changes.** Automated code changes occur only in isolated Git worktrees. The station creates and validates the isolated worktree before invoking the engine, passes it to the engine as the working directory, and never executes automated changes against a primary working copy. The engine operates only inside the worktree it is given.
- **Change-proportional independent verification.** The station always enforces verification after an engine run, regardless of whether the engine reports having run the same commands. A small, single-file, non-UI change requires the applicable focused test. A change spanning multiple files requires the repository's full configured suite. Any change touching UI code or behavior visible through the UI additionally requires a browser or computer-use test. Verification commands and UI test targets arrive only in authenticated tenant-admin desired state, never in monitor events or investigation payloads. An engine-reported pass is never a substitute for the station-executed gate.
- **Control-plane trust.** An enrolled agent trusts authenticated desired state authorized by its tenant administrator. The product protects this surface with strong user and agent authentication, tenant isolation, typed configuration, validation, revision history, and audit—not with a separately administered machine-local repository allowlist. Compromise of a tenant administrator or the broker control plane is therefore a control-plane security incident, while the separately signed agent-update boundary remains intact.
- **No Faultline merge, no opinion on provider automation.** Faultline may create an issue/work item, push a branch, and open a pull/merge request after the configured gate is satisfied. Faultline never invokes a merge operation and does not inspect, disable, require, or otherwise govern provider-side automatic merge behavior. What the repository or provider does after request creation is outside Faultline's responsibility.
- **Missing-checkout interaction.** When a repository is assigned to a developer station but no checkout exists beneath that station's configured main source folders, the station reports `checkout_required` and does not clone or claim work for that repository. The hub displays a destination-selection dialog; after the tenant administrator chooses a folder on that station, the station clones the repository there and reports the resulting checkout as observed state.
- **Repository instructions.** Repository-local instruction files (`AGENTS.md`, `code-thing.md`) remain authoritative within each repository. These files are consumed by the engine, not enforced by the station. `code-thing.md` is surfaced to the engine either by reference from the engine's native instruction file (`AGENTS.md` for Codex) or by inclusion in the prompt the station passes to the engine. Repository onboarding documentation must specify which mechanism a repository uses.
- **Log hygiene without v1 content redaction.** Credentials, complete environment maps, authorization headers, and access tokens must not be written to logs or command results. Beyond that mandatory secret hygiene, v1 does not redact application-log content or attempt PII/content classification before storage, triage, or engine use.
- **Setup authorization is not operational authorization.** A reserved pairing transaction receives only setup-scoped access. Until atomic finalization, its processes cannot obtain operational desired state, claim work, send production telemetry, run investigations, or perform provider writes.
- **Device binding and clone resistance.** Packaged agents create non-migratory hardware-bound P-256 keys through TPM on Windows/Linux or Secure Enclave on macOS where available. OS-protected software fallback is explicitly reduced assurance and is visibly marked everywhere in the hub. Vendor attestation is optional evidence; App Attest, MDM, and ACME are not enrollment dependencies.
- **TLS trust is local and non-bypassable.** Agents always validate the hub certificate through the operating-system trust store. Faultline exposes no certificate-validation override, and the broker cannot weaken this validation through desired state. Private/custom CAs must be trusted at the OS level outside Faultline.
- **Signed whole-Device lifecycle.** The local manager, supervisors, and installed role binaries update as one compatibility-tested Device release. Every component is signature/hash verified and health checked; any required component failure rolls the entire Device back.

### 2.4 System-of-record boundaries

- The provider platforms (GitHub, Azure DevOps, Bitbucket, Jira) are the system of record for issues, branches, pull/merge requests, code review state, and merge history. Faultline stores references and status snapshots, not authoritative copies.
- The broker is the system of record only for what the providers cannot hold: incidents, fingerprints, occurrence clusters, investigation runs, agent inventory, desired configuration, command lifecycles, approval decisions, artifact metadata, and cross-provider audit history.

### 2.5 First-release implementation scope

The adapter and engine interfaces (sections 5 and 6) ship complete in the first release; they exist precisely so future integrations do not require restructuring. The implementations behind them are deliberately limited to:

- **SCM / change publication:** GitHub only (branches, pull requests, via the authenticated `gh` CLI).
- **Issue tracking:** GitHub Issues and Jira. Both tracker adapters ship in the first release; supporting them together forces the SCM-and-tracker-may-differ case (GitHub SCM with Jira tracking) that the adapter model must handle from the start.
- **Log intake:** PM2 (logs and process metadata), explicit flat-file paths, and Azure Application Insights / Log Analytics. Other source adapters (systemd journal, Windows Event Log, macOS unified logging, container logs) are contract-defined but not implemented in the first release.
- **Execution engine:** Codex only, via the Codex SDK and the station's local login.
- **Mobile control:** acknowledge; pause and resume; start, cancel, and retry investigations; approve issue/work-item creation; approve pull/merge-request publication; edit authorized broker configuration; inspect agent health; and open provider references. Publication approval permits opening a pull/merge request, never merging it.

Azure DevOps and Bitbucket adapters, additional source adapters, and additional engines (Claude Code, OpenCode, Cursor) are future implementations of the shipped interfaces, not first-release work.

### 2.6 Initial scale target

The first production deployment must be designed and tested for:

- One to two organizations and approximately two interactive users.
- Up to roughly twelve deployed monitors.
- Two to three developer stations.
- Sustained incident-event ingress below one event per second, while tolerating short bursts without loss.
- One active investigation per developer station by default, configurable up to the tenant/station limits approved by an administrator. A likely initial maximum is three concurrent investigations across the deployment, but the data model and queue must not hard-code that number.

## 3. Architectural model

:::mermaid
flowchart TD
Portal["Hosted web portal"] --> Broker["Cloud broker"]
Mobile["iOS and Android clients"] --> Broker
Broker --> Control["Desired state and command queues"]
Broker --> Records["Incidents, agent inventory, approvals, audit"]
Control --> MonitorQueue["Monitor command targets"]
Control --> DeveloperQueue["Developer station command targets"]
MonitorQueue --> Monitor["Windows, Linux, and macOS monitors"]
DeveloperQueue --> Developer["Windows, Linux, and macOS developer stations"]
Monitor --> Broker
Developer --> Broker
Developer --> Provider["Git host / issue tracker via provider adapter (GitHub first)"]
Developer --> Engine["Execution engine via local login (Codex first)"]
:::

The arrows between agents and the broker describe logical message flow. The physical connection is initiated by each agent and remains outbound from the managed machine. The provider node is an adapter boundary, not a GitHub dependency; the engine node is a contract boundary, not a Codex dependency.

## 4. Component responsibilities

### 4.1 Cloud broker

The broker owns:

- Organizations or tenant boundaries, environments, projects, and role assignments.
- Strict tenant partitioning across storage, command routing, queues, caches, notifications, real-time subscriptions, object storage, metrics labels, and authorization.
- Agent registration, identity, activation, revocation, capabilities, versions, and heartbeats.
- Device inventory and child endpoint linkage, pairing-key lifecycle, enrollment-transaction leases, assurance metadata, friendly-name changes, and stale/decommissioned tombstones.
- Hub-directed force/drain decommission requests, uninstall cancellation before revocation, and cleanup-choice audit history.
- Centrally managed desired configuration and its revision history.
- Targeted command creation, authorization, scheduling, delivery state, retry policy, and expiration.
- Incident ingestion, normalization metadata, deduplication state, lightweight first-occurrence triage, recurrence promotion, and investigation queues.
- Investigation priority with manual priority first, then a combined severity, recurrence, and user-impact score, then oldest-first when those signals are effectively tied. Recovered/suppressed, non-user-impacting incidents retain a low—never zero—computed priority after recurrence.
- Developer-station assignment according to capability, centrally configured repository access, availability, and each station's reported capacity. The assignment algorithm must not exceed the station's configured concurrent-investigation limit, which defaults to one.
- Approval gates and publication-mode policy (section 2.3), evaluated before any provider write command is dispatched.
- Command acknowledgements, progress, terminal results, and operator-visible error details.
- References to provider objects (issues, branches, pull/merge requests) created or discovered by stations, stored as pointers with status snapshots.
- Audit records for configuration changes, approvals, command requests, cancellations, and publication gates.
- Portal/mobile APIs and real-time status subscriptions.
- Notification fan-out for mobile and future integrations.
- Tenant-scoped investigation backlogs and administrator inspection, individual removal, and bulk cleanup of unclaimed work items, with audit records.

The broker does not:

- Execute any engine locally.
- Clone repositories or create worktrees.
- Hold provider credentials or perform provider writes directly.
- Duplicate provider state beyond references and status snapshots.
- Accept arbitrary shell text and forward it to agents.
- Require inbound network access to an agent.
- Treat a heartbeat as proof that a command completed.
- Merge a pull or merge request.

### 4.2 Deployed monitor agent

Each monitor owns:

- Local discovery and observation of configured log, process, and telemetry adapters.
- Local buffering while the broker is unavailable.
- Parsing, normalization, and batching before event delivery. V1 performs mandatory credential/token hygiene but no application-content or PII redaction.
- Applying broker desired-state revisions that pass schema, tenant-targeting, platform-capability, and source/path-safety validation.
- Reporting observed configuration, source health, delivery lag, agent version, and capabilities.
- Receiving explicitly supported operational commands such as refresh discovery, pause source, resume source, and test source.
- Machine-scoped supervision, setup-only behavior before enrollment finalization, Device/endpoint lifecycle reporting, signed whole-Device update participation, and Hub-directed decommission behavior.

Source adapters are of two distinct shapes, and the adapter contract must name both:

- **Push/tail adapters** observe local sources continuously: PM2 log files and process metadata, explicit flat-file paths, systemd journal, Windows Event Log, macOS unified logging, container logs.
- **Pull/poll adapters** query remote telemetry on a schedule: Azure Application Insights, Log Analytics, and future aggregation providers. Pull adapters hold their own provider authentication locally and report through the same normalized event pipeline as push adapters.

Both shapes run inside the monitor agent. A machine that hosts both a monitor agent and a developer-station agent can therefore serve as the polling point for remote telemetry while also being an execution target; the two agents remain separate processes.

### 4.3 Developer-station agent

Each developer station owns:

- Local engine authentication status and provider authentication status (via the relevant adapter's supported tooling), without exporting those credentials.
- Engine-account linking or relinking through the engine's supported local browser/device flow, when the adapter declares that capability; unsupported account-management features are not simulated.
- Periodic remaining-limit snapshots for every linked engine account. The primary record contains every reported rate-limit window, percent used, and reset time—the same account-limit data the engine's local status surface uses. Per-run token/model/cost consumption is supplemental and never substitutes for remaining-limit data. Limit visibility is display-only and never throttles, queues, or blocks investigations.
- Enforcement of the latest applied tenant-admin desired state: which repositories are authorized, where their checkouts live, which verification commands are configured, and which publication modes are allowed.
- Discovery of assigned repositories beneath the configured main source folders. If no checkout exists, report `checkout_required`, wait for a hub-selected destination, then clone through the provider adapter and report the new checkout.
- Job claiming from the broker and rejection of commands whose repository, requested capability, applied policy revision, or publication mode is not allowed.
- Claiming only from tenant-scoped work for which the station is currently eligible, with one active investigation by default and a broker-visible configurable concurrency limit.
- Creation, validation, and cleanup of the isolated worktree for each run, via the existing thin worktree harness (`services/developer-agent/src/worktree.ts`). The worktree is passed to the engine as its working directory.
- Invocation of the engine with the worktree, repository reference, incident context, and any prompt-injected repository instructions (section 2.3), and streaming of engine run items back to the broker.
- Assembly of a minimal task-focused engine prompt. The prompt describes the investigation and necessary repository context; it does not enumerate prohibited provider actions, because prompt wording is guidance rather than a security boundary and unnecessary prohibitions can introduce actions unrelated to the task.
- Duplicate-issue search, issue creation, branch push, and pull/merge-request operations, executed through the configured provider adapter under the broker's publication-mode and approval policy.
- Independent, change-proportional execution of the configured verification gate after every engine run (section 2.3): focused test for a small single-file non-UI change, full suite for a multi-file change, and an additional browser/computer-use test for UI code or user-visible UI behavior.
- Run cancellation, progress, artifacts, and terminal result reporting.
- A pre-publication worktree manifest captured before commit/push that lists modified, added, deleted, and untracked files plus the diff summary. Everything included in a Faultline-created pull/merge request is attributed to that investigation run; Faultline does not attempt deeper human-versus-engine authorship inference within the request.
- A mechanical post-run provider-write audit. Before a run can succeed, the station confirms that the remote working branch contains no new commit beyond the commits the station itself pushed and uses the provider adapter's reference-status capability to confirm that no issue or pull/merge request appeared outside the station's recorded writes. The audit result is part of the run result; any unexplained write fails the run.
- Passive credential hygiene where practical: the engine process does not receive provider push or publication credentials when its execution environment permits credential isolation. This is an environment control, not a prompt instruction.
- User-session-scoped supervision: locking the owning user's session does not interrupt the station, but logging out stops it, reports it offline, and makes it ineligible for assignment.
- Setup-only behavior before enrollment finalization, Device/endpoint lifecycle reporting, signed whole-Device update participation, and Hub-directed drain/force decommission behavior.

The developer station does not:

- Grow a checkout-management subsystem beyond one-time, user-directed checkout materialization and the thin worktree harness: no managed clone pools, no checkout concurrency scheduling, and no autonomous destination selection. Disk responsibility is limited to the selected base checkout, worktree lifecycle for active runs, and reporting disk-pressure health.
- Treat engine-reported test results as satisfying the verification gate.
- Implement provider-specific logic outside the adapter interface.
- Implement engine-specific logic outside the engine contract, except in the engine adapter itself.
- Merge pull or merge requests.

### 4.4 Hosted web portal

The portal is a broker client and should:

- Use the broker's authenticated public API rather than loopback agent endpoints.
- Display incidents, runs, agents, configuration revisions, command state, approval queues, and audit history.
- Create authorized commands and desired-state revisions.
- Display whether a requested configuration was applied, rejected, pending, or superseded.
- When an assigned repository has no checkout, display a blocking destination-selection dialog listing the target station's configured main source folders and submit the tenant administrator's selected clone destination as desired state.
- For each linked engine account, display every available rate-limit window with percent used and reset time. Show `limit data unavailable` plus the adapter's safe reason when retrieval fails; do not show prior limit values as current. Display token/model/cost consumption only as secondary detail.
- Link out to provider objects (issues, pull/merge requests) rather than re-rendering provider state.
- Keep station-local details such as raw credentials hidden.
- Be served as a production build by a portable Node.js host.
- Present platform/architecture downloads, tenant-admin pairing-key create/copy/reveal/revoke, enrollment progress and stuck-reservation release, Device/endpoint hierarchy, hostname versus friendly name, and assurance state.
- Initiate role or Device decommissioning with force/drain and cleanup choices, cancel a pending drain, and force-remove stale Devices while retaining audit tombstones.

### 4.5 Mobile clients

Mobile clients are focused broker clients and must:

- Use the same domain concepts and authorization model as the hosted portal.
- Never connect directly to an agent.
- Support incident and run notifications; acknowledgement; pausing and resuming; starting, cancelling, or retrying investigations; approval and rejection of issue/work-item and pull/merge-request publication; authorized configuration editing; agent health at a glance; and opening provider objects in the provider's own app or site.
- Never expose a merge action. A user may follow the provider link; any manual or automatic merge behavior in the provider is outside Faultline's scope.
- Use push notifications as hints and fetch authoritative state from the broker.
- Present command status and approval consequences before issuing sensitive actions.

## 5. Provider adapter interface

Every git-host and issue-tracker interaction flows through a provider adapter. The adapter interface is defined before the first provider is built, so that GitHub-specific assumptions cannot leak into the broker, station core, or portal.

The interface is an internal architectural boundary, not a separately installed plugin API. Provider adapters are bundled and versioned with the developer-station binary and advertise capabilities through the station's normal agent capability report.

### 5.1 Capabilities

Each adapter declares which capabilities it implements:

- **Repository resolution.** Map a service/repository reference from central configuration to a cloneable remote and a provider project identity.
- **Checkout materialization.** Clone a resolved repository into the exact station folder selected by the tenant administrator after a `checkout_required` response. The adapter must not choose an arbitrary destination or clone in response to monitor data.
- **Duplicate search.** Query open and closed issues/work items matching an incident fingerprint's search terms.
- **Issue operations.** Create, comment, label, and link issues or work items.
- **Change publication.** Push branches and open pull requests / merge requests, honoring the publication mode supplied by the broker. A published request must stand on its own after detailed engine artifacts expire: its description records the incident summary, root cause, material changes, pre-publication worktree file manifest, station verification results, and relevant provider references.
- **Reference status.** Report remote working-branch state and provider objects created or changed during a run, as well as current state of previously recorded objects (open, merged, closed, abandoned). This capability supplies the station's post-run check for unexplained commits, issues, or pull/merge requests.
- **Local authentication probe.** Report whether the station's local tooling is authenticated for this provider, without exposing credentials.

### 5.2 Implementation scope and order

First release (section 2.5):

1. **GitHub** — SCM and tracker adapter. Uses the authenticated `gh` CLI on the developer station. Change publication (branches, pull requests) and issue operations.
2. **Jira** — tracker adapter, first release. Ships alongside GitHub Issues and exercises the case where the issue tracker and the git host are different providers on the same repository, which the adapter model must support from the start (tracker adapter and SCM adapter are separately configurable per repository).

Deferred (future implementations of the same interface):

3. **Azure DevOps** — combined SCM + work-item provider.
4. **Bitbucket** — SCM provider, typically paired with Jira as tracker.

### 5.3 Non-goals

- Adapters do not replicate provider data into the broker beyond references and status.
- Adapters do not implement approval logic; they receive an already-authorized write command with an explicit publication mode.

## 6. Execution engine boundary

To keep the delegation explicit:

| Concern | Owner |
|---|---|
| Worktree creation, validation, and cleanup | Station (thin harness, `worktree.ts`) |
| Everything inside the worktree during a run | Engine |
| Reading `AGENTS.md` (or engine-native equivalent) and referenced instructions | Engine |
| Reproduce, fix, add tests, run in-repo checks during investigation | Engine |
| Authoritative verification gate after the run | Station (always executed, never delegated) |
| Where the engine is permitted to operate (roots, repos) | Tenant-admin broker desired state, enforced by station |
| Which verification commands are authorized | Tenant-admin broker desired state, enforced by station |
| Whether to invoke the engine at all (dedupe, thresholds, approval) | Broker |
| Model/engine route for each run stage and any capability-driven handoff | Station router under broker policy |
| Prompt assembly, including `code-thing.md` injection when a repository uses prompt-mode instructions | Station |
| Issue/PR/MR writes and their publication mode | Station via provider adapter, under broker policy |

This boundary matches the installed Codex SDK, which accepts an existing `workingDirectory` and does not provide managed-worktree creation (that capability belongs to the Codex desktop app, which Faultline does not use).

**The engine is a replaceable component, like the providers.** Codex is the primary and only execution engine in this revision, but the boundary above is deliberately engine-shaped rather than Codex-shaped: the station supplies an isolated directory, incident context, and assembled prompt/instructions; the engine owns the work inside the directory; the station independently enforces verification and handles all provider writes. Claude Code, OpenCode, Cursor's CLI, and similar locally authenticated agents are expected future implementations of the same contract. An engine qualifies only if it can: operate against a supplied working directory, run under the station's locally authenticated login without requiring an exported API key, stream progress in a form the station can relay, and refrain from performing provider writes itself. Engine-specific instruction conventions (for example, `AGENTS.md` for Codex versus `CLAUDE.md` for Claude Code) are handled by the station's prompt-assembly step, alongside the existing `code-thing.md` mechanism.

Every engine adapter declares account and metering capabilities independently:

- **Authentication status:** required safe status for the active local account and authentication method.
- **Account link/relink:** optional supported browser, device-code, or provider-native login flow. Adapters support multiple safe linked-account identities without sending credentials to the portal. An authentication probe detects when the user changes the engine's active account outside Faultline and associates subsequent snapshots with the new identity.
- **Remaining-limit reporting:** required adapter sub-capability declaration. When the engine exposes a limit surface, snapshots contain each rate-limit window, percent used, and reset time per linked account identity. When no surface exists or retrieval fails, the adapter reports `unavailable` with a safe reason. Faultline never estimates values, displays stale limit numbers, or uses the limits for enforcement.
- **Consumption detail:** secondary optional structured token, model, cost, or request usage emitted by run/session interfaces.

The Codex first-release adapter uses the existing local ChatGPT login, exposes per-turn token usage emitted by the Codex SDK as supplemental consumption detail, and may start the official local login flow for relinking. For required limit data, it first calls the installed Codex app-server's `account/rateLimits/read` method and consumes `account/rateLimits/updated` notifications when that version supports them. It uses `account/read` or the equivalent authentication probe to identify the current account. If the app-server rate-limit surface is unavailable or fails, it calls the vendor usage endpoint directly with the CLI's current local authentication from `~/.codex/auth.json`. Request and response handling must tolerate unknown fields and vendor schema additions.

Codex remains solely responsible for refreshing its authentication. Faultline reads or uses the current credential only inside the station process for the limit request; it never modifies `auth.json`, copies the token, sends it to the broker, or writes it to logs or results. If either retrieval method fails, the adapter publishes `limit_data_unavailable` with a safe reason and no prior numbers. This failure never affects investigation eligibility or execution.

Low-cost classification and coding work use a common provider-neutral routing contract. Each engine adapter advertises the models available to the active linked account and, for each model, safe routing metadata: supported input modalities, browser/computer-use support, engine plugins/tools, reasoning/complexity class, latency/cost class, automatic task preferences, default reasoning effort, and distinct usage-pool identity when the engine exposes one. Automatic task preferences are adapter defaults, not model restrictions. Adapter metadata is versioned with the station; current account/model discovery determines actual availability. An engine-specific plugin such as a higher-tier Claude Code capability is expressed through that adapter's model/tool metadata rather than as a global Faultline model name.

For automatic routing, the router selects the least expensive adapter-preferred route with a high expected chance of success; cost never makes a model without a required modality, tool, or plugin eligible. The routed stages are at least **nano classification**, **mini triage**, **simple text-only fix**, **complex fix**, and **visual validation**. Desired state may explicitly select any model exposed by the active account and may override its reasoning effort; an explicit tenant selection wins over the adapter's automatic task and complexity preferences. A model that is unavailable or lacks a physically required modality, tool, plugin, or selected reasoning effort still fails validation. Every run records the requested tier, selected engine/account/model/reasoning effort, whether selection was automatic or explicit, routing reasons, capability snapshot, usage-pool identity when available, and every handoff.

The first-release Codex defaults are:

- T3 `gpt-5.6-luna` at `max` reasoning for nano fatal/crash classification, mini first-occurrence triage, semantic duplicate classification, and the initial coding attempt for a bounded text-only backend fix;
- Terra only as the automatic read-only visual-validation classifier, never as an automatically selected coding model;
- Sol at `xhigh` reasoning for broad, advanced, or otherwise complex fixes; and
- no automatic substitute when the required named route is unavailable.

These are defaults, not tenant restrictions. The Hub continues to offer every available account model for every route. A tenant administrator may explicitly assign Luna or Terra to coding work, Sol to another route, or another supported reasoning effort; the explicit choice is honored when the model satisfies the route's concrete modality, tool, and plugin requirements.

A task leaves Luna's simple-fix route when repository policy or available evidence indicates UI-visible behavior, image input, browser/computer-use validation, an engine plugin/tool unavailable to Luna, broad or cross-cutting change scope, repeated failed verification, or complexity beyond the configured simple-fix envelope. Handoff preserves the same incident, isolated worktree, instruction set, current patch, verification evidence, and run lineage. A visual-validation handoff is a read-only classification/validation task rather than a coding attempt. The receiving model evaluates the existing work rather than starting an unrelated investigation. A future model may remain on the low-cost route only when its adapter explicitly advertises every required capability.

Replaceability is a source-code contract, not a runtime plugin model. Engine adapters are bundled and versioned with the developer-station binary; provider adapters follow the same station lifecycle, and source adapters follow the monitor binary's lifecycle.

Engine prompts must remain minimal and task-focused. They describe the assigned investigation and required repository context; they do not enumerate prohibited provider actions. Prompt discipline is not the security boundary. Where the platform permits it, the engine process must not receive provider push or publication credentials, and provider publication remains in the separately invoked station adapter.

After every engine run, the station must mechanically audit provider state before it can report success or continue to publication. It compares the remote working branch with the commits the station recorded as its own pushes and uses the provider adapter's reference-status capability to identify any issue or pull/merge request not recorded as a station write. The audit and evidence become part of the run result. An unexplained provider write fails the run.

## 7. Central desired state and agent enforcement

The broker is authoritative for tenant-admin operational policy. A tenant administrator manages all enrolled agents from the central hub; agents validate and enforce the resulting desired state without a separate machine-local approval or allowlist layer.

### 7.1 Broker-managed desired state

Centrally managed settings include:

- Device friendly name, endpoint display name, environment, labels, logical groups, and enabled capabilities. Hostname is agent-observed and remains separate from the editable friendly name.
- Monitor source definitions and enablement.
- Service, process, and log-source associations to repository identities.
- Per-repository SCM-adapter and tracker-adapter selection.
- Allowed provider organizations/projects and repositories.
- Each station's main source folders, repository checkout roots, existing clone paths, and worktree locations.
- Repository verification commands, exact argument arrays, focused-test mappings, full-suite commands, and browser/computer-use targets.
- Allowed repository-instruction document names and filesystem boundaries.
- Routing rules from incidents or repositories to developer-station pools.
- Polling intervals, batching thresholds, retention hints, severity thresholds, the sliding recurrence window (default 24 hours), model-routing tiers and escalation thresholds, adapter-specific default/override mappings, and queue priority.
- Whether a source or automation workflow is paused.
- Publication-mode policy and approval requirements per repository.
- Maximum concurrent jobs and CPU, memory, disk, and execution-time limits.
- Engine sandbox and approval settings.
- Selection among locally linked provider and engine accounts, using opaque references rather than secret material.
- Requested Device-release version and rollout ring.

Every desired-state document must have an immutable revision identifier, schema version, author, creation time, and audit reason.

Repository authorization, checkout configuration, repository-to-source mappings, verification policy, publication mode, and per-repository SCM/tracker pairings are centrally authoritative. Agents do not override them locally. Adding a repository or changing its policy is a normal authenticated tenant-admin configuration operation and does not require an agent software release.

### 7.2 Desired-state validation and application

An agent automatically applies the newest applicable desired-state revision received through its authenticated broker session. No machine-owner approval is required. The agent validates the revision mechanically before application:

- The organization, target agent or group, revision, author, and schema are authenticated and internally consistent.
- The revision uses only supported typed settings and capabilities for the agent's operating system and version.
- Checkout and worktree paths are absolute where required, normalize safely, and cannot escape the configured roots through traversal, symlink, or case-normalization tricks.
- Verification commands are structured executable-and-argument arrays. Monitor events, incident payloads, and generic commands can never introduce paths, prompts, or executable text.
- Publication mode and approval state match the currently applied repository policy.
- Resource and concurrency settings are valid for the agent's reported capabilities.
- Desired state cannot alter the operating-system TLS trust decision, embedded release-verification trust root, hardware-bound keys, enrollment role authorization, local lifecycle-runner integrity, or setup/active authorization boundary.

Validation prevents malformed or cross-tenant configuration; it is not a second policy authority. A valid tenant-admin revision may authorize a new repository, change checkout roots, alter verification commands, adjust resource limits, or change a repository between dry-run and live provider writes.

Secret material remains local even though policy is central:

- Provider and engine credentials are established through the relevant local authentication flow and stored in the operating-system credential facility where available.
- The broker stores only safe authentication status and opaque account references. It may select a linked account but cannot retrieve its credential.
- Device private keys remain in the platform credential store under section 11.

The effective configuration precedence is:

1. Authenticated tenant-admin broker desired state.
2. Mechanical schema, platform-capability, and path-safety validation by the agent.
3. Agent-observed runtime state.

An agent must report a structured rejection when desired state is invalid or unsupported. It must not claim an unapplied revision is active. Its observed-state report must identify the applied revision and that revision's recorded author, or identify the rejected revision and reason.

## 8. Domain model

The broker data model must include at least:

- **Organization:** Mandatory security and data boundary for the multi-tenant service from its first deployment.
- **User and role assignment:** Portal/mobile identity and permitted actions.
- **Device:** Stable physical-installation record containing hostname, independent friendly name, platform/architecture, assurance, lifecycle, installed roles, Device-release state, replacement history, and decommission tombstone.
- **Agent/endpoint:** Stable child identity for one monitor/Intake or Developer role beneath a Device. Existing Agent records migrate to endpoint records and retain independent health, readiness, capabilities, version, and credential.
- **Device binding credential:** Non-migratory platform-protected public-key metadata and privacy-preserving machine commitment; private key material never leaves the Device.
- **Endpoint credential:** Rotatable and revocable per-role credential metadata; secret material is never returned after enrollment.
- **Pairing key:** Tenant/role-scoped 24-hour bootstrap authorization with hashed validation secret, sealed redisplay copy, reservation, expiration, consumption, and revocation state.
- **Enrollment transaction:** Durable setup-only reservation, renewable lease, authorized roles, assurance evidence, step progress, endpoint key registration, and atomic finalization state.
- **Decommission request:** Force/drain mode, cleanup choices, cancellation/revocation state, requester, progress, and audit linkage.
- **Device release state:** Desired/current/previous/staged compatibility-tested release plus component health and rollback outcome.
- **Agent capability:** Typed features, operating system, architecture, adapters, engines, and supported schema versions.
- **Agent session:** Current outbound connection, last heartbeat, broker node, and connection metadata.
- **Desired configuration:** Versioned target state addressed to an agent or group.
- **Observed configuration:** Last configuration revision and runtime state reported by the agent.
- **Provider registration:** A configured provider instance (type, host, organization/project scope) available for repository bindings.
- **Repository identity:** Provider-qualified identity (provider registration plus owner/name or project/repo), without local execution details. Each repository identity carries two separately configurable bindings: an SCM provider and a tracker provider, which may differ (for example, Bitbucket SCM with Jira tracking).
- **Repository execution policy:** Broker-owned, tenant-admin-authored policy for repository authorization, checkout/worktree locations, verification commands, publication mode, engine settings, resource limits, and eligible stations.
- **Repository checkout state:** Per-station discovery result for an assigned repository: available path, `checkout_required`, selected clone destination, clone progress, or failure.
- **Source binding:** Monitor source, process, or service association to a repository identity.
- **Investigation work item:** Tenant-scoped unclaimed work with repository/capability eligibility criteria, manual priority, severity, recurrence score, user-impact classification, enqueue time, administrative cancellation state, and no expiration.
- **Command:** Immutable authorized request with target, type, payload, expiration, and idempotency key.
- **Command attempt:** Delivery lease, acknowledgement, retries, progress, and terminal result.
- **Incident and occurrence:** Existing normalized error and deduplication records.
- **Triage assessment:** The low-cost first-occurrence evaluation containing nano-class fatal/crash likelihood, mini-class severity, suppressed/recovered likelihood, likely user-experience impact, repository mapping, deduplication outcome, recurrence-window state, resolved classifier models, and promotion reason; it never represents a coding-engine run.
- **Engine route and handoff:** Provider-neutral route request, required modalities/plugins/tools, complexity envelope, selected adapter/account/model, usage-pool identity, capability snapshot, reason, attempt lineage, and any escalation or visual-validation handoff.
- **Engine account:** Safe station-local account identity and opaque broker reference, including engine type, authentication method, active/relink-required state, and reported metering capabilities; never credential material. Multiple identities may be linked, and the authentication probe identifies the engine's current active identity.
- **Engine limit snapshot:** Per-account remaining-limit state containing source method, every reported rate-limit window, percent used, reset time, collection time, and explicit availability/reason. Limit values are display-only.
- **Engine consumption detail:** Optional secondary per-run/session token, model, cost, or request data.
- **Investigation run:** Existing developer workflow plus station assignment, engine identity, and command linkage.
- **Provider object reference:** Pointer to an issue/work item, branch, or pull/merge request created or discovered by a station, with a status snapshot. The provider remains the system of record (section 2.4).
- **Artifact:** Metadata and retention references for logs, patches, pre-publication worktree manifests, verification output, and engine event streams.
- **Audit event:** Append-only record of identity, action, target, reason, and outcome.

Every broker-owned record must carry an organization identifier from the first schema version.

## 9. Command protocol

### 9.1 Command envelope

Every command must contain:

- `schemaVersion`
- `commandId`
- `organizationId`
- `targetAgentId` or resolved target assignment
- `type`
- typed `payload`
- `requestedBy`
- `requestedAt`
- `notBefore`, when scheduling is supported
- `expiresAt`, when the command type has a finite lifetime; investigation work has no expiration
- `idempotencyKey`
- `correlationId` and `traceId`
- desired configuration revision or run revision, where applicable
- authorization and approval references, without embedding bearer credentials

The payload is a discriminated union defined in shared contracts. Agents reject unknown command types or schema versions.

### 9.2 Initial monitor command types

- `monitor.configuration.apply`
- `monitor.discovery.refresh`
- `monitor.source.test`
- `monitor.source.pause`
- `monitor.source.resume`
- `agent.status.refresh`

### 9.3 Initial developer command types

- `developer.status.refresh`
- `developer.repositories.refresh`
- `developer.repository.clone`
- `developer.engine.account.link`
- `developer.engine.usage.refresh`
- `developer.investigation.start`
- `developer.investigation.cancel`
- `developer.investigation.retry`
- `developer.configuration.apply`

Commands reference registered entities and applied desired-state policy revisions. There is intentionally no generic `shell.execute` command. Investigation commands reference a repository identity and its adapter bindings; they never embed provider-specific operations, local paths, or verification commands directly.

### 9.4 Device lifecycle command types

- `device.status.refresh`
- `device.decommission`
- `device.decommission.cancel`

`device.decommission` targets a Device or one child endpoint and carries `force` or `drain` plus `removeWorktrees` (default `false`) and `removeMetadata` (default `true`). A draining target becomes ineligible for every new operational job. Before cleanup/revocation begins it accepts only the matching `device.decommission.cancel` work-control command; heartbeat, status, and audit reporting continue. Force removal of an already stale Device is a broker-side administrative transition and does not pretend a command reached the absent machine.

### 9.5 Lifecycle

The minimum command lifecycle is:

1. `queued` — persisted and awaiting an eligible target connection.
2. `leased` — assigned to an agent session for a bounded delivery window.
3. `acknowledged` — agent durably accepted or rejected the command.
4. `running` — execution began and may report progress.
5. `succeeded`, `failed`, `cancelled`, `rejected`, or, for a command type with a finite lifetime, `expired` — terminal outcome.

Delivery must be at least once. Agents must make execution idempotent by command ID and persist enough recent command state to avoid repeating completed side effects after reconnection.

Configuration commands must additionally report `appliedRevision`, `observedAt`, and structured validation failures.

For an investigation, a station that acquires a claim must run the configured tracker adapter's duplicate search at claim time and before any execution-engine invocation or other engine spend. Enqueue-time checks may improve triage but do not satisfy this guard. If an incident was fixed, closed, or recorded in the tracker while it waited, the claim-time result ends or redirects the work without invoking the engine.

### 9.6 Investigation work queue

Investigation work is distinct from a device-targeted operational command:

- The first eligible novel occurrence creates or updates a lightweight triage assessment without invoking an execution engine.
- Every non-fatal incident enters the full investigation queue on its second occurrence within the tenant-configurable sliding recurrence window, which defaults to 24 hours. A recovered/suppressed incident with no likely user impact enters at low computed priority rather than being discarded. A fatal or crash-class first occurrence enters the queue immediately. The promotion reason and effective window are recorded and audited.
- Manual priority overrides every computed ordering signal. Otherwise the broker orders eligible work by a combined severity, recurrence, and user-impact score; when those are effectively tied, the older item is assigned first. Computed priority may be low but never zero for promoted cleanup work.
- An unclaimed investigation is addressed to an organization and an eligibility predicate, not a permanently selected station.
- Any connected developer station in that tenant may claim it when its applied broker policy, provider/engine capability, and capacity match.
- Unclaimed investigations do not expire and survive indefinitely while every developer station is offline, until an eligible station claims them or an administrator removes them.
- A broker administrator may inspect, remove, or cancel individual unclaimed items and may bulk-clean accumulated backlog before stations return online; every removal is audited.
- Claiming creates a bounded lease. If the station disappears before durable acceptance or completion, normal lease recovery makes the work eligible again without duplicating external side effects.
- Desired configuration is revision-based rather than an indefinite command backlog: a newer revision supersedes every older undelivered revision addressed to the same agent. An agent reconnecting after a long outage reconciles directly to the latest applicable revision, and superseded revisions are not replayed.

## 10. Connection and delivery model

The implementation must expose a transport-neutral agent session interface using:

- Outbound authenticated WebSocket for commands, acknowledgements, progress, and heartbeats.
- HTTPS endpoints for registration, credential rotation, event batches, large result uploads, and recovery.
- Long-poll HTTPS fallback when persistent WebSockets are unavailable.
- Server-sent events or WebSockets from the broker to browser clients for status updates.
- Platform push services for mobile notifications, never as the authoritative command channel.

Agents must use exponential backoff with jitter, bounded offline buffers, broker time synchronization tolerance, and explicit connectivity states. A reconnect must first reconcile leases, active commands, desired configuration revision, and observed state.

Outbound WebSocket with HTTPS long-poll fallback is the selected first-release transport. The transport abstraction remains so deployment-specific alternatives do not change command semantics.

## 11. Agent identity and enrollment

Enrollment is a broker-authorized installation transaction, not a one-request credential exchange:

1. A tenant administrator creates a fixed-24-hour pairing key for Developer, Intake, or both, optionally restricted to adding a missing role to an existing Device.
2. The generic signed installer collects the pairing key through GUI/TUI secret input. Pairing keys are never command-line arguments, environment variables, process titles, or log fields.
3. The installer probes the platform key provider, creates a non-migratory Device binding key, collects the required reduced-assurance acknowledgment only if hardware-backed storage is unavailable, and atomically reserves the still-valid key.
4. The broker creates a durable enrollment transaction and grants only a short-lived setup-scoped credential plus renewable lease. The original key may expire after this reservation without interrupting a progressing installation.
5. The installer creates independent endpoint credentials, installs every authorized role with the correct privilege, enables supervision, starts endpoints in setup-only mode, and reports typed step/health results.
6. The broker verifies a fresh Device-binding signature, exact role equality, every endpoint key, supervision, and health. It then atomically creates/updates the Device and all requested endpoints, consumes the key, destroys its sealed redisplay copy, and activates all roles.
7. Active endpoints use their own keys to request short-lived bearer access tokens and establish outbound WebSocket or HTTPS long-poll sessions.

Pairing-key requirements:

- The key is tenant-bound and role-set-bound, uses a slow validation hash, and has an envelope-encrypted redisplay copy available only to a tenant administrator until terminal state; every reveal is audited.
- First reservation wins under a PostgreSQL row lock. A second machine cannot reserve or finalize the same key.
- Setup uses a separate 30-minute lease renewed for another 30 minutes while accepted progress continues. If the transaction is cancelled, released, or abandoned after the original key expires, setup cannot restart without a new key.
- A combined-role key finalizes all roles or none. Partial installation remains setup-only and resumable across installer restart or operating-system reboot.
- Add-role keys are additionally bound to the existing Device ID and require proof from that Device.

Device-assurance requirements:

- Standard assurance uses a non-migratory P-256 key in Windows/Linux TPM or macOS Secure Enclave through supported platform APIs.
- Vendor or TPM attestation is optional additional evidence, not a prerequisite for standard assurance. App Attest, MDM, and ACME are not required.
- A protected software key plus a keyed, privacy-preserving machine-attribute commitment is the reduced-assurance fallback. It requires explicit installer acknowledgment and a persistent accessible indicator next to every hub representation of the Device or endpoint.
- Raw serials, platform UUIDs, disk identifiers, and MAC addresses never reach the broker. Hostname is a separate observed attribute and is not security identity.
- A same-physical-machine restore retains identity only when the protected key and fresh binding proof still validate. Clone, replacement, or identity-breaking OS reinstall fails with `identity_mismatch` and requires a new pairing key and Device identity.

Endpoint authentication requirements:

- Credentials are unique per endpoint, algorithm-tagged, rotatable, revocable, and stored in the applicable platform key facility. New packaged endpoints use hardware-compatible P-256 (`ES256`) where available; current Ed25519 (`EdDSA`) keys remain a migration-compatible form.
- Token-mint requests sign endpoint ID, timestamp, one-time broker nonce, key ID/algorithm, and request context. Access tokens last minutes to hours; private keys are never transmitted or presented on every message.
- Device/endpoint revocation prevents token minting, closes active sessions, and denies commands, desired state, events, status, and telemetry.
- Rotation requires old-key and new-key proof plus an audited bounded overlap.

The agent always validates broker TLS through the OS trust store. Mutual TLS, Faultline-managed custom CAs, certificate-validation bypass, enterprise device-management enrollment, explicit proxy configuration, and restricted-network relays are not first-release alternatives. The complete installer contract is `docs/user-installer.plan.md`.

## 12. Persistence and queue semantics

The broker requires durable storage for identity, desired state, incidents, runs, commands, and audit history. The initial implementation must define repository interfaces before selecting infrastructure-specific clients.

Selected first-release baseline:

- PostgreSQL for relational state, configuration revisions, leases, and audit records.
- A transactional outbox for events that must be published after database commits.
- PostgreSQL-backed command leasing for the initial scale target, with a path to a managed queue when throughput or geographic distribution requires it.
- Object storage for large artifacts such as complete logs, patches, and verification output.
- Explicit retention policies by data category.
- Dedicated Device, pairing-key, enrollment-transaction, endpoint linkage, decommission-request, and Device-release state. Pairing reservation, all-role finalization, decommission cancellation/revocation, and canary promotion use row-locked PostgreSQL transactions.

Retention uses two tenant-configurable tiers, subject to minimum and maximum limits defined by the platform:

- **Detailed tier — 30 days by default.** Raw logs, normalized events, occurrence detail, classifier inputs/outputs, detailed command attempts, engine event streams, engine limit snapshots and consumption detail, diffs and patches, pre-publication worktree manifests, verification output, and similar high-volume operational detail.
- **High-level tier — one year by default.** Incident summaries, investigation-run outcomes, provider-object references, authentication and login history, administrator and user actions, approval records, configuration revisions, Device/endpoint enrollment, replacement, decommission/tombstone and revocation records, and every audit event.
- Tenants may configure both tier periods within the platform-defined limits. Category-to-tier assignment is fixed unless a later architecture decision explicitly changes it.
- Engine event streams, diffs, and patches are detailed-tier artifacts, not long-retention audit material. A pull or merge request is the durable review artifact and must contain enough incident context, root-cause explanation, change summary, and verification evidence to stand on its own after detailed artifacts expire.
- Provider objects remain subject to provider retention because the provider is their system of record; Faultline retains only the high-level references and status snapshots above.

Every persisted broker category has a fixed tier assignment:

- **Detailed only:** classifier/triage tasks; raw artifact metadata and objects; event-delivery receipts; per-attempt command records; expired endpoint access tokens; consumed or expired legacy enrollment tokens; and replay-prevention nonces after their validity window.
- **Split at detailed expiry:** incidents lose raw messages, stacks, attributes, classifier results, and occurrence detail but retain their summary, state, priority, counts, and provider references; investigation runs lose engine/session identifiers, worktree manifests, verification detail, provider-write audit detail, and duplicate candidates but retain outcome and provider references; observed endpoint state loses source, checkout, repository, connection-error, engine-limit, and consumption detail but retains health, capacity, configuration, protection, and update summary; terminal commands lose result/message payloads but retain lifecycle and outcome; mutation receipts lose response payloads but retain idempotency and outcome metadata; terminal enrollment transactions lose setup/proof/finalization hashes and failure detail but retain their lifecycle; pairing records lose secret hashes and sealed redisplay material but retain their lifecycle; artifact deletion jobs retain object keys only until physical deletion succeeds, then become content-free high-level tombstones.
- **High-level:** agent and endpoint identity/lifecycle, approval decisions, every audit event, desired-state revision history, mobile registration state, Device and endpoint lifecycle/replacement/decommission/revocation tombstones, decommission requests, and Device release state. The current desired-state revision and active Device/endpoint state are operational state and are never removed merely because their creation timestamp is old.

Retention enforcement is tenant-scoped and safe under concurrent broker
instances. The scheduled sweep runs every six hours by default. A tenant
administrator may invoke that tenant's sweep immediately through
`POST /api/system/retention/sweep`; the response contains counts only and the
action is audited. Detailed object expiry first creates a durable deletion job
and hides the artifact from reads. A separate worker deletes the object, retries
failures with bounded exponential backoff, and only then removes artifact
metadata and converts the job to a content-free tombstone. Expired worker leases
are reclaimable after broker failure. Object keys, object contents, credentials,
and vendor error text never appear in sweep results or retention logs.

Required queue behavior:

- At-least-once delivery.
- Per-agent command leases with heartbeat-based extension.
- Idempotency and duplicate acknowledgement.
- Command TTL and expiration for command types with a finite lifetime; investigation work is exempt.
- Bounded retries and a dead-letter state.
- Ordering for configuration revisions addressed to the same agent.
- Cancellation that distinguishes requested, accepted, and completed cancellation.
- Recovery of abandoned leases after broker or agent failure.

## 13. Cross-platform agent runtime

Create a shared Node.js agent runtime used by both monitor and developer station packages. It must provide:

- Transactional setup-only enrollment, Device/endpoint identity, and credential storage abstraction.
- Broker connection, reconnect, and heartbeat behavior.
- Command validation, dispatch, acknowledgement, and idempotency journal.
- Desired-state reconciliation and observed-state reporting.
- Structured logging and credential redaction.
- OS, architecture, version, and capability inventory.
- Graceful shutdown and active-command recovery hooks.
- Hub-directed force/drain decommission and cancellation hooks.
- Device-release coordination across the local manager and every installed role.
- Portable path normalization and filesystem boundary checks.
- Adapter lifecycle and health reporting (source adapters, provider adapters, and engine adapters all report through the same mechanism).

Provider and engine adapters ship inside the developer-station binary; source adapters ship inside the monitor binary. There is no separately installed adapter/plugin system and no independent adapter compatibility negotiation. Adapter versioning is the containing agent's versioning, and adapter capability negotiation uses the agent's normal capability report.

Service hosting must not assume PM2. Monitor agents run as system services so they can observe machine-wide sources. Developer stations run under the owning user's OS identity so the engine and provider adapters can reuse that user's local CLI authentication without copying credentials into Faultline or a system account:

- Windows: a supported Windows service wrapper for Intake, a hidden restartable per-user scheduled task for Developer, and a tray/full local manager. Developer runs only while its owner is logged in. A graphical Desktop Experience is required; Windows Server Core is unsupported. PM2 remains development-only hosting.
- Linux: a system-level systemd unit for Intake, a non-lingering systemd user unit for Developer, and on-demand TUI/CLI management. Developer runs only while its owner is logged in. PM2 remains development-only hosting.
- macOS: a system LaunchDaemon for Intake, a per-user LaunchAgent for Developer, and a menu-bar/full local manager. Developer runs only while its owner is logged in. PM2 remains development-only hosting.
- Containers: foreground Node process with signal-aware shutdown.

Packaged key providers create non-migratory P-256 keys through Windows CNG/TPM, Linux TPM2 TSS, and macOS Security.framework/CryptoKit Secure Enclave. A packaged architecture-specific helper exposes create/sign/delete/probe operations through the common Node interface without exporting private-key bytes. Linux, macOS, and Windows x64 use N-API; Windows ARM64 uses a self-contained ARM64 CNG helper with a bounded stdin/stdout protocol and no sensitive process arguments. Windows DPAPI, macOS Keychain, and restricted Linux key files/credential facilities are reduced-assurance software fallbacks, not the preferred packaged identity. The portal never receives Device, engine, or provider private credentials.

The signed consumer distribution is one generic installer/local manager per platform and architecture, with no embedded tenant secret: interactive `.exe` for Windows, notarized `.pkg` for macOS, and self-contained `.run` for Linux. It installs Developer, Intake, or both from the pairing-key role authorization and elevates only for machine-level Intake operations. Local management uses named pipes or protected Unix-domain IPC/status projections rather than another LAN listener. Detailed package, filesystem, repair, removal, and migration contracts are normative in `docs/user-installer.plan.md`.

### 13.1 Signed automatic agent updates

Automatic updating is in scope and must support a rapid release cadence without turning the broker into an arbitrary binary-delivery channel:

- Protected CI builds each compatibility-tested Device release and signs its canonical manifest with an Ed25519 key or Sigstore-style release identity. Platform distribution signatures are additionally required. Release-signing authority and private signing key material never reside on the broker.
- The manifest includes version, platform, architecture, minimum compatible broker/protocol version, every manager/supervisor/role component hash, signature, and rollback metadata. The packaged lifecycle runner pins the corresponding public verification key or trust root.
- Broker desired state expresses the requested Device release and exactly one of two rollout rings: **canary** for a designated Device and **stable** for every other Device. Promotion requires healthy post-update reports from every installed canary component.
- A Device drains Developer work and buffers Intake, downloads over OS-validated TLS, verifies signature/hash/platform/architecture/compatibility, stages every component, and switches through the lifecycle runner. A combined Device waits while its Developer owner is logged out because it cannot complete whole-Device health.
- Every installed endpoint and the local-manager contract must pass. Any required failure restores every component to the previous Device release. An emergency policy may interrupt active work but cannot bypass signature, hash, TLS, compatibility, or rollback validation.
- Update success, failure, rollback, and current/minimum Device release are reported as observed state and audited.
- Signature verification is mandatory. A compromised broker may select or advertise a version but cannot cause an agent to install an unsigned, incorrectly signed, or tampered artifact.

## 14. Portal and mobile API surface

The broker must expose versioned APIs for:

- Authentication, session management, and role discovery.
- Pairing-key creation/reveal/revocation, transactional setup begin/prove/renew/step/finalize/cancel, and stuck-reservation release.
- Device and child endpoint listing, status, capabilities, friendly-name editing, assurance, activation, revocation, grouping, replacement linkage, and tombstones.
- Hub-directed force/drain role or Device decommission, pending-uninstall cancellation, cleanup choices, and stale force removal.
- Desired configuration drafting, validation, publication, history, and rollback.
- Command creation, acknowledgement status, progress, cancellation, retry, and results.
- Incident, occurrence, repository, run, artifact, provider-reference, and audit queries.
- Real-time subscriptions scoped by authorization.
- Mobile device registration and notification preferences.
- Repository checkout discovery, destination selection, clone progress, and checkout failures.
- Engine-account status, link/relink initiation, declared usage capabilities, per-run usage, and optional periodic usage snapshots.
- Device-release canary/stable policy, per-component update health, rollback, and update history.

All mutation endpoints must require an idempotency key. Sensitive actions must use explicit approval records rather than relying on a transient client confirmation dialog. Approval records identify the requester and approver for audit, but the identities may be the same and no distinct second approver is required.

Hosted web and mobile clients use the same standards-based identity system. The broker must integrate through OpenID Connect and OAuth 2.1-compatible flows rather than a homegrown cloud password store. Browser clients use Authorization Code flow with PKCE and secure server-managed sessions; native mobile clients use Authorization Code with PKCE and operating-system secure token storage. The implementation remains identity-provider-neutral, with a Keycloak-compatible deployment serving as an acceptable reference configuration.

## 15. Authorization model

Minimum broker permissions should distinguish:

- View incidents and agent status.
- Manage monitor configuration.
- Manage provider registrations, repository associations, and routing.
- Start, cancel, or retry investigations.
- Approve issue/work-item creation (per provider).
- Approve branch push and pull/merge-request creation (per provider).
- Manage Devices/endpoints, pairing keys, enrollment reservations, assurance visibility, add-role authorization, decommissioning, stale force removal, and Device-release rollout.
- Manage users and roles.
- View or download restricted artifacts.

The authorization check occurs when a command or desired-state revision is created and again when a sensitive side effect is authorized. The station then enforces the currently applied tenant-admin policy revision and rejects stale, malformed, or mismatched commands.

Faultline does not require a second human to approve an action. A properly authorized user's explicit request may constitute the required approval, and automatically generated publication work may wait for one authorized user. All approvals remain durable and auditable. Approval for pull/merge-request publication authorizes Faultline to create/open the request only. Faultline never invokes merge and has no policy concerning provider-side automatic merging after request creation.

## 16. Migration from the local prototype

The current local stack should remain a supported development topology during migration.

### 16.1 Preserve

- Port allocation `9680`–`9686` for local development.
- Existing incident normalization and fingerprinting.
- Existing broker job states where compatible.
- Duplicate search and dry-run behavior (currently GitHub-specific; migrates behind the tracker adapter with GitHub as the first implementation).
- Engine execution on the developer station via the Codex SDK and local login.
- The station's worktree harness (`worktree.ts`) and repository instruction discovery.
- The station-side verification gate.
- Current PM2 and flat-file monitoring as adapters.

### 16.2 Replace or relocate

- Replace broker-to-`127.0.0.1` control calls with broker command creation.
- Replace the shared internal bearer token with agent identities.
- Move operational desired state and source bindings into broker persistence.
- Extract GitHub-specific operations from station behavior into the first provider adapter behind the section 5 interface.
- Extract Codex-specific invocation from station behavior into the first engine adapter behind the section 6 contract.
- Replace the prototype's machine-local repository registry with broker-owned, tenant-admin-authored repository execution policies while keeping provider and engine credential material local.
- Replace process-local portal sessions with durable cloud sessions and RBAC.
- Replace Vite as the production portal host with a Node production server while retaining Vite for development. The live Ubuntu deployment places Apache/Certbot in front of the Node portal and broker so browsers and agents use one HTTPS origin.
- Convert the current developer polling loop into the shared agent session and command dispatcher.
- Preserve `GITHUB_WRITE_MODE=dry-run` as the GitHub adapter compatibility setting while introducing provider-neutral publication-mode policy; migration must not silently enable writes.
- Replace silent assumptions about existing clones with explicit checkout discovery and the hub destination-selection workflow.
- Replace one-step `FAULTLINE_ENROLLMENT_TOKEN` production enrollment with the 24-hour pairing-key reservation, setup scope, resumable transaction, all-role finalization, and Device/endpoint model. Keep the old route only as an explicitly enabled development/migration shim until packaged endpoints cut over.
- Backfill one Device for each existing Agent and link it as an endpoint. Do not infer that separately enrolled existing agents share hardware; consolidation requires explicit re-enrollment or tenant-admin migration.
- Replace per-agent release manifests with one compatibility-tested Device-release manifest while accepting old authenticated endpoints through a bounded migration window.
- Replace the Electron portal wrapper with the installed Windows/macOS local manager shell; the hosted portal remains the browser client served by `portal-host`.

### 16.3 Compatibility mode

A single-node development mode may start the broker, portal, monitor, and developer agent together, but they must still communicate through the same registration, desired-state, and command contracts used in distributed deployments. Local mode must not introduce a second control protocol.

## 17. Implementation phases

No phase begins until its blocking requirement decisions are recorded.

### Phase 0 — maintain the architecture baseline

Tasks:

- Maintain the accepted architecture decisions indexed in section 22 and the matching product decision log.
- Keep tenancy, transport, identity, persistence, queueing, configuration authority, deployment topology, scale, terminology, and ownership boundaries synchronized across requirements and ADRs.
- Keep the implementation-ready installer contract in `docs/user-installer.plan.md` and its Q1–Q41 decision log synchronized with this fabric plan.

Exit criteria:

- No unresolved decision changes the command envelope, Device/endpoint identity model, enrollment transaction, or primary data partition.
- Any later requirement change is recorded in the Q&A log, an ADR, and the applicable normative section before implementation begins.

### Phase 1 — shared contracts and state machines

Tasks:

- Define versioned agent, capability, desired-state, observed-state, command, acknowledgement, progress, and result schemas.
- Define Device, endpoint linkage, pairing-key, enrollment-transaction, assurance, decommission, and Device-release schemas and legal transitions.
- Make organization scoping mandatory in every contract and add negative cross-tenant fixtures.
- Define the provider adapter interface (section 5) and the execution engine contract (section 6) as shared contracts alongside the message schemas, so no later phase can embed provider- or engine-specific assumptions in core components.
- Define typed command unions; explicitly prohibit arbitrary shell commands.
- Define command and agent connection state machines.
- Define compatibility negotiation and schema-version rejection behavior.
- Add contract fixtures for each agent type, each adapter capability, and each terminal outcome.

Exit criteria:

- All message schemas and state transitions have automated contract tests and documented compatibility rules.
- The provider adapter interface and engine contract have conformance test suites that any implementation must pass.

### Phase 2 — broker control-plane foundation

Tasks:

- Add durable broker persistence, organization partitioning, migrations, and repository interfaces.
- Add lightweight first-occurrence triage, a tenant-configurable 24-hour-default sliding recurrence window, fatal/crash bypass, and audited promotion into the full investigation queue.
- Add nano-class per-log fatal/crash classification, mini-class incident triage, uncertain-duplicate hold state, and manual/severity/recurrence/age queue ordering.
- Use PostgreSQL for the initial system of record and command leasing, with transactional outbox and object-storage references.
- Add OIDC/OAuth-based web and mobile identity integration and tenant-scoped RBAC.
- Add Device and endpoint inventory, sealed-display pairing keys, setup-scoped enrollment transactions, algorithm-agile credentials, activation, revocation, assurance, and capability inventory.
- Add desired configuration revisions, observed state, and audit records.
- Add durable commands, leases, acknowledgements, retry, expiration, cancellation, and dead-letter handling.
- Add provider registrations, repository identities with dual SCM/tracker bindings, and provider object references.
- Add broker metrics for queue depth, lease age, reconnects, rejection reasons, and command latency.

Exit criteria:

- A simulated two-role Device can atomically reserve a pairing key, remain operationally blocked during setup, finalize both endpoints, reconnect, reconcile desired state, execute an idempotent command, and recover an abandoned command lease.

### Phase 3 — shared cross-platform agent runtime

Tasks:

- Implement outbound broker sessions, heartbeats, reconnect, long-poll fallback, and transport abstraction.
- Implement the packaged TPM/Secure Enclave P-256 provider bridge, reduced-assurance fallbacks, binding commitments, and endpoint credential adapters.
- Implement setup-only enrollment, Device/endpoint identity, pairing lease renewal, and all-role health/finalization clients.
- Implement command validation, dispatcher registration, and idempotency journal.
- Implement desired-state reconciliation and observed-state reporting.
- Add Windows, Linux, and macOS CI coverage.
- Add signed release-manifest verification, observed update state, and the updater/watchdog foundation needed for staged automatic updates.
- Add force/drain/cancel decommission hooks and the privilege-separated lifecycle runner contract.

Exit criteria:

- A minimal Device with either role passes transactional enrollment, setup-scope denial, clone resistance, offline recovery, duplicate delivery, expiration, cancellation, credential revocation, and lifecycle-runner tests on all three operating systems.

### Phase 4 — monitor migration

Tasks:

- Move monitor connectivity onto the shared runtime.
- Convert the three required first-release sources — PM2, flat-file, and Azure Application Insights / Log Analytics (section 2.5) — to the adapter contract, preserving the push/tail versus pull/poll distinction (section 4.2). App Insights support is a release requirement, not a deferred native-source enhancement.
- Apply broker desired-state revisions through validation and reconciliation.
- Add bounded disk-backed event buffering and delivery acknowledgements.
- Add supported monitor commands and structured results.
- Add machine-scoped supervision, setup-only activation, safe local status projection, Device-release coordination, and decommission behavior.
- Verify the adapter contract accommodates the deferred native sources (systemd journal, Windows Event Log, macOS unified logging, container logs) without contract changes; implementing them is post-first-release work.

Exit criteria:

- A remote broker can configure, pause, resume, and test a monitor source; the monitor survives broker loss without unbounded growth or duplicate incident creation.

### Phase 5 — developer-station migration

Tasks:

- Move developer connectivity and job assignment onto the shared runtime.
- Implement the GitHub provider adapter (SCM + tracker) as the first implementation of the section 5 interface, migrating the existing `gh`-based operations behind it.
- Implement the Jira tracker adapter as the second tracker implementation, validated against a repository configured with GitHub SCM and Jira tracking.
- Implement the Codex engine adapter as the first implementation of the section 6 contract, migrating the existing SDK invocation behind it.
- Implement the capability- and plugin-aware engine router. Default T3 nano/mini/duplicate classification and simple text-only backend fixes to Luna at `max`, and preserve run/worktree lineage when complexity or visual validation requires a higher-capability handoff.
- Receive repository authorization, checkout paths, verification commands, publication mode, and execution limits through authenticated desired state.
- Validate and apply those policies, then report the active revision and author as observed state.
- Discover assigned repositories under configured main source folders; report `checkout_required`; execute a provider-adapter clone only after the hub supplies a user-selected destination.
- Move investigation start, progress, cancellation, retry, and terminal results to typed commands.
- Implement tenant/repository/capability-based work claiming and configurable station concurrency with a default of one.
- Ensure lightweight triage never invokes the engine and that promoted work still passes claim-time tracker duplicate search before engine spend.
- Hold uncertain tracker matches for user review without invoking the engine.
- Preserve tracker duplicate search, the station worktree harness, engine execution, the independent station-side verification gate, dry-run behavior, and publication gates.
- Implement change-proportional verification and the pre-publication dirty-file/diff manifest.
- Implement generic engine authentication/link, active-account detection, required remaining-limit capability reporting, and secondary consumption reporting. For Codex, collect SDK per-turn token detail, prefer the app-server rate-limit snapshot, and fall back to the vendor usage endpoint using the CLI's current station-local authentication without modifying it.
- Add capacity and concurrency reporting for assignment decisions.
- Enforce owning-user-session lifetime, setup-only activation, Device-release coordination, and decommission behavior without copying user credentials into a system account.
- Keep provider credentials out of the engine process where feasible and perform the required post-run provider audit before publication.

Exit criteria:

- A broker-assigned dry-run investigation completes on a station whose applied desired state authorizes the repository; a command that references a repository absent from the active revision is rejected with no local mutation.
- No GitHub-, Jira-, or Codex-specific code remains in the station core; each lives only in its adapter.
- A repository bound to GitHub SCM with Jira tracking completes the full dry-run flow: Jira duplicate search, engine investigation, station verification, and dry-run publication records for both providers.

### Phase 6 — hosted portal migration

Tasks:

- Replace loopback proxy operations with broker command APIs.
- Add agent inventory, desired-versus-observed configuration, command history, approval queues, and audit views.
- Add Device/endpoint hierarchy, platform download selection, pairing-key create/copy/reveal/revoke, enrollment progress/reservation release, hostname/friendly-name distinction, assurance indicators, update state, force/drain decommission, cleanup choices, cancellation, tombstones, and stale force removal.
- Add central tenant-admin management for repository/source assignments and the full station execution policy, including checkout paths, verification commands, limits, engine settings, and publication mode.
- Expose model-routing defaults, per-tier adapter overrides, resolved route/handoff history, and capability/unavailability reasons without exposing engine credentials.
- Add the missing-checkout destination dialog, clone progress, engine-account linking/status, capability-aware usage views, triage classification, uncertain-duplicate flags, and queue-priority controls.
- Add provider registration and per-repository SCM/tracker binding management.
- Add durable authentication, RBAC, approval records, and secure session handling.
- Package the production frontend and Node host for Windows, Linux, macOS, and container deployment.

Exit criteria:

- The portal can administer a remote monitor and developer station without direct network connectivity to either agent.

### Phase 7 — mobile foundation

Tasks:

- Publish a typed broker client shared semantically with the web portal.
- Add iOS and Android authentication, secure token storage, device registration, and push notifications.
- Confirm that notification delivery never substitutes for authoritative broker state.

Exit criteria:

- Both mobile platforms can authenticate, restore protected state, register for push hints, inspect authoritative broker identity/state, and safely sign out.

### Phase 8 — operational hardening and rollout

Tasks:

- Add backup, restore, retention, migration rollback, and disaster-recovery procedures.
- Maintain the executable pilot backup, restore, migration rollback, and
  routine broker-outage procedure in `docs/recovery-operations.md`; the
  procedure must remain explicit that pilot RPO, RTO, geography, and data
  residency are unset.
- Add broker horizontal-scaling and session ownership behavior.
- Add rate limits, quotas, load shedding, and abuse controls.
- Add agent staged rollout, minimum version enforcement, and compatibility dashboards.
- Complete the signed Windows `.exe`, notarized macOS `.pkg`, and self-contained Linux `.run` for `x64` and `arm64`; protected release signing; tray/menu/TUI/CLI local management; Device-release canary/stable rings; logged-out pending behavior; drain-and-update; all-component health rollback; repair/add-role/removal; and emergency update policy.
- Deploy the real hosted hub at `faultline.example.com` on `ubuntu@hub.example.com` according to `docs/deployments/hub.md`: one public `443` origin, Apache path routing, Certbot issuance/renewal, loopback-only Node upstreams, PostgreSQL, durable artifacts, OIDC, and SMTP delivery.
- Deliver the cross-platform Node deploy orchestrator and idempotent Ubuntu update script. Deploy only immutable revisions, verify artifacts and migrations, health-check through the public origin, and automatically restore the previous application release after a failed cutover.
- Inventory every stub, mock, simulation, demo, seed, compatibility, JSON/in-memory, and fake-success path. Replace it, make it explicitly unsupported, or prove it unreachable in production; gate every live deployment with that production-realness check.
- Conduct security review, threat modeling, penetration testing, and failure injection.
- Migrate the local prototype through compatibility mode before removing direct control endpoints.

Disaster-recovery objectives and geographic-deployment constraints are intentionally unset for the pilot: make the fabric work before imposing production recovery targets. They must be defined before any production commitment to a paying tenant. The agent's bounded offline buffering and the broker's durable queue remain the required protection for routine broker outages during the pilot.

Exit criteria:

- Production readiness criteria, installer acceptance evidence from `docs/user-installer.plan.md`, security gates, and support procedures are approved and exercised. The live hub passes public TLS, routing, real OIDC/PostgreSQL/artifact/SMTP, production-realness, deterministic-update, rollback, and cross-platform client enrollment tests. Before a paying-tenant production commitment, this exit criterion is extended by an approved recovery/geography ADR with exercised objectives.

### Phase 9 — native mobile operations

This phase is intentionally sequenced after agent reliability, hosted web Hub
hardening, and live Hub deployment. The completed Phase 7 identity, protected
session, registration, push-hint, and authoritative-state foundation remains in
the product and must not be discarded or reimplemented.

Tasks:

- Define and complete the mobile control subset and approval UX per section 4.5.
- Add incident, run, agent, command, and approval screens according to the agreed scope.
- Include the complete first-release mobile control set from section 2.5, while omitting merge actions.
- Preserve the shared broker authorization, detail, command, and configuration contracts used by the hosted portal; do not create mobile-only control semantics.

Exit criteria:

- Both mobile platforms can inspect live broker state, submit every authorized first-release mobile command, and follow its durable outcome.

Deferred adapter implementations (Azure DevOps, Bitbucket, additional source adapters, and additional engines per sections 2.5, 5.2, and 6) are scheduled after Phase 5 proves the adapter and engine contracts with the first-release implementations, and may proceed in parallel with Phases 6–9 or after release.

## 18. Verification strategy

### 18.1 Contract and state tests

- Schema compatibility across broker and older/newer agents.
- Invalid, unknown, expired, duplicate, and out-of-order commands.
- Legal and illegal command-state transitions.
- Desired configuration supersession and rollback.
- Classifier schema and confidence handling for nano-class fatal/crash and mini-class severity/recovery/user-impact output.
- Queue ordering with manual priority, severity/recurrence/user-impact scoring, non-zero cleanup priority, and age tie-breaking.
- Idempotency after agent and broker restarts.
- Provider adapter conformance: every adapter passes the shared capability test suite.
- Engine contract conformance: every engine adapter passes the shared engine test suite.
- Remaining-limit schema compatibility: tolerate unknown vendor fields, preserve known windows, and represent unsupported or failed retrieval explicitly without estimates.
- Cross-tenant negative tests for every query, command claim, subscription, object-storage reference, and administrative mutation.
- Pairing/enrollment/decommission/Device-release legal and illegal transitions, setup-token scope denial, first-writer reservation, all-role atomic finalization, and cancellation-versus-revocation races.
- P-256/Ed25519 credential compatibility and platform-crypto provider conformance without any private-key export.

### 18.2 Cross-platform matrix

- Windows, Linux, and macOS for monitor and developer runtimes.
- Paths containing spaces and non-ASCII characters.
- Case-sensitive and case-insensitive filesystem behavior.
- Graceful shutdown through Windows services, systemd, launchd, and container signals.
- PM2 discovery where PM2 is installed and correct idle behavior where it is not.
- Signed update, drain, restart, rollback, and interrupted-update recovery on every supported operating system.
- Native `x64` and `arm64` clean install, add-role, repair, decommission, and removal for signed Windows `.exe`, notarized macOS `.pkg`, and Linux `.run`.
- Windows requires Desktop Experience; Linux setup and management must pass without X11/Wayland.
- Developer lock/logout behavior and Intake persistence under the separate user/machine scopes.

### 18.3 Distributed failure cases

- Agent offline before command creation.
- Connection loss before and after acknowledgement.
- Broker restart with active leases.
- Duplicate delivery after terminal success.
- Desired-state revision skipped or delivered out of order.
- Credential revocation during an active session.
- Mobile or portal retry after an ambiguous HTTP response.
- Queue backlog, rate limiting, and artifact upload failure.
- An eligible tenant work item remains unclaimed while stations are offline, can be administratively removed, and cannot be claimed by a station from another tenant.
- Broker or installer loss during every enrollment phase, including original-key expiration after valid reservation and setup-lease abandonment.
- One role fails during combined installation, then resumes after reboot without partial activation.
- Device-release staging while the Developer owner is logged out, followed by whole-Device update when the user returns.
- Hub drain uninstall, cancellation before revocation, force uninstall, stale force removal, and reconnect after tombstoning.

### 18.4 Safety cases

- Monitor event attempts to inject a local path, prompt, or test command.
- An investigation command references a repository absent from the station's currently applied desired-state revision.
- An investigation command attempts to inject a verification command rather than referencing the applied repository policy.
- Path traversal or symlink escapes the allowed checkout/worktree root.
- Live provider publication is requested while the currently applied repository policy remains in dry-run mode.
- Malicious log content attempts prompt injection.
- Cancellation arrives during worktree mutation or provider publication.
- The engine attempts a provider write directly from inside the worktree (for example, invoking `gh pr create` itself); the write must be prevented or detected, and publication must remain exclusively a station/adapter operation.
- After every engine run, the station detects any remote-branch commit it did not push and any issue or pull/merge request it did not create through the provider adapter; the audit is attached to the run result and any unexplained write fails the run.
- The engine reports a passing verification run but the station-side gate fails or was not executed; publication must be refused.
- A multi-file change receives only focused verification, or a UI-affecting change lacks a browser/computer-use result; publication must be refused.
- A repository clone is attempted before a tenant administrator selects a destination, or outside the selected station source folder; the clone must be refused.
- Codex limit fallback attempts to alter `auth.json`, export a token, include credentials in a broker message/log, or block an investigation after a limit-fetch failure; all such behavior must be refused or fail the conformance test.
- A forged, replayed, cross-tenant, or incorrectly targeted broker configuration is rejected before automatic application.
- A valid tenant-admin revision can add a repository, change checkout roots or verification commands, adjust resource limits, and enable live writes without machine-owner interaction; the agent records the applied revision and author.
- An unsigned, incorrectly signed, tampered, downgraded, or wrong-platform agent update is rejected without replacing the running version, even when an authenticated but compromised broker selected it.
- A setup-scoped client attempts desired-state access, job claim, telemetry ingestion, investigation, provider write, or active token minting; every attempt is rejected.
- Two machines race one pairing key; exactly one reserves it and the other cannot activate.
- A copied/clone installation cannot answer the enrolled hardware-bound challenge; software fallback cannot omit its warning or reduced-assurance indicator.
- The broker attempts to disable OS TLS validation, replace the release trust root, alter the authorized installation role set, or install an unsigned lifecycle runner; the Device rejects it.
- Decommission worktree cleanup is given a primary checkout, symlink/reparse escape, broad root, or unrecorded path; deletion is refused.
- Retained metadata after uninstall cannot use revoked keys to reconnect.

### 18.5 End-to-end acceptance environments

- Single-machine compatibility deployment.
- Live single-origin Ubuntu hub at `https://faultline.example.com`, with only `80`/`443` public, Certbot renewal, `/` portal routing, `/api` broker routing, WebSocket/long-poll transport, real OIDC/PostgreSQL/artifacts/SMTP, and no production-reachable stub or simulation.
- Cloud broker with a Windows monitor and Linux developer station.
- Cloud broker with a Linux monitor and macOS developer station.
- Portal and both mobile platforms observing the same command lifecycle.
- Broker outage and recovery with buffered monitor events and queued commands.
- Clean packaged Device enrollment for Developer-only, Intake-only, and both roles on Windows Desktop, macOS, and headless Linux, including add-role and repair.
- Hardware-bound and acknowledged reduced-assurance enrollment, custom CA trusted through the OS, and fail-closed untrusted TLS.

## 19. Observability and audit requirements

- Correlation IDs must connect portal/mobile requests, broker commands, agent attempts, incidents, and runs.
- Metrics must cover connected agents, heartbeat age, desired-state drift, queue depth, command latency, retries, expiration, rejection, and failure.
- Metrics must distinguish first-occurrence triage, recurrence-based promotion, low-priority non-user-impact cleanup, fatal/crash bypass, duplicate suppression, and full engine investigation.
- Structured logs must redact tokens and avoid raw environment dumps.
- V1 stores application-log content without PII/content redaction; access controls, tenant isolation, and the detailed-tier retention policy are the governing protections.
- Engine limit reporting must identify the linked account identity, adapter and retrieval method, every window's percent used and reset time, collection time, and an unavailable reason when retrieval fails. Consumption records must be labeled secondary and must not substitute for limit state.
- Audit events must be append-only and capture actor, action, target, reason, before/after revision, and outcome.
- Agent clocks may be skewed; broker receipt times are authoritative for ordering.
- Operators must be able to distinguish disconnected, unhealthy, idle, paused, rejected, and configuration-drift states.
- Operators must also distinguish Device setup, active, reduced assurance, identity mismatch, logged-out Developer, stale, decommission pending, decommissioned, update pending, and rolled-back states without conflating lifecycle, health, and readiness.
- Metrics and audit must cover pairing creation/reveal/reservation/consumption/revocation, enrollment lease age and step failures, setup-scope denials, assurance provider/fallback, Device-release component health, decommission drain/cancel/revoke, and stale force removal.
- Retention enforcement must be observable by category and tenant: detailed data defaults to 30 days, while high-level records and all audit history default to one year.

## 20. Initial acceptance criteria

The broker-controlled fabric is functionally established when:

1. A monitor and developer station on different machines enroll with unique identities through outbound-only connectivity.
2. The hosted portal publishes a versioned monitor configuration through the broker.
3. The target monitor applies it, reports the revision, and sends a matching error event.
4. The broker deduplicates a first non-fatal occurrence into lightweight triage without invoking an engine, promotes it after a second occurrence within the tenant's sliding recurrence window (24 hours by default), and immediately promotes a fatal/crash-class first occurrence.
5. The station confirms that its currently applied tenant-admin desired state authorizes the repository and command before accepting it.
6. If the assigned repository is absent, the station reports `checkout_required`, the hub obtains a tenant-admin-selected destination, and only then does the station clone it and become eligible for work.
7. At claim time, the station queries the configured tracker adapter for duplicate issues before invoking the engine, demonstrated against both first-release trackers: a GitHub-Issues-bound repository and a Jira-bound repository. An uncertain possible duplicate is flagged and performs no engine work.
8. For a novel issue, the station creates an isolated worktree, the engine investigates inside it, and the station independently applies change-proportional verification, all in dry-run mode.
9. Before publication, the station captures the complete modified/added/deleted/untracked file manifest and includes it in the run result and proposed request content.
10. Progress and terminal results are visible in the portal and mobile clients through broker state only.
11. Disconnecting either agent leaves commands and events recoverable without duplicated external side effects.
12. Revoking an agent prevents subsequent command delivery and event ingestion.
13. Tenant isolation tests demonstrate that users, agents, queues, subscriptions, and artifacts from one organization cannot access another organization's data or work.
14. An unclaimed investigation survives all developer stations being offline, can be removed by a broker administrator, and is claimed only by an eligible station when service returns.
15. Manual priority outranks computed severity/recurrence/user-impact priority, recovered non-user-impacting recurrence remains queued at low non-zero priority, and age resolves an effective tie.
16. The station defaults to one active investigation, honors a configured higher limit, and reports capacity to the broker.
17. Faultline can open an approved pull/merge request but exposes and invokes no merge operation; provider-side automatic merge behavior is not governed by Faultline.
18. The Codex adapter reports actual remaining-limit windows per linked account by preferring the app-server snapshot and falling back to the vendor usage endpoint with station-local CLI authentication. Failure displays `limit data unavailable` with a reason, never stale numbers, and never affects investigations. Per-turn SDK token usage is shown only as supplemental detail.
19. A signed canary agent update can drain work, install, report health, and roll back automatically after a failed health check.
20. A tenant administrator can download the correct signed platform/architecture installer, create and repeatedly copy a 24-hour pairing key, and complete Developer-only, Intake-only, or atomic two-role installation without a command-line secret.
21. A setup-stage process cannot use any operational API, a second machine cannot consume a reserved key, and expiration after valid reservation does not interrupt a progressing install.
22. The Device uses a hardware-bound TPM/Secure Enclave key when available; software fallback requires acknowledgment and is marked next to every Device/endpoint representation.
23. Developer stops and becomes ineligible when its owner logs out while Intake remains active; no engine/provider credential is copied to a system identity.
24. A Hub drain uninstall completes current work and accepts no new jobs except cancellation; force uninstall interrupts immediately; stale force removal revokes without claiming local deletion.
25. Worktrees are retained by default, other Faultline metadata is removed by default, primary repository checkouts and external engine/provider credentials are never removed, and retained keys remain revoked.
26. A signed compatibility-tested Device release updates every installed component, waits for a logged-out Developer owner, and rolls the entire Device back if any required health check fails.
27. Agents fail closed on an untrusted hub certificate and provide no TLS-validation bypass; a private CA works only after OS-level trust configuration.
28. `faultline.example.com` serves the authenticated portal and broker through one public HTTPS origin, keeps `9680`/`9681` private, delivers a real notification through the SMTP configuration, accepts a packaged client, and can deploy and automatically roll back an immutable revision through the Windows/macOS SSH deployment command with no enabled production stub or simulation.

## 21. Explicit non-goals for the first fabric release

- Arbitrary remote shell access.
- General-purpose device management.
- Direct portal/mobile-to-agent networking.
- Unsigned agent updates or updates without health-checked rollback.
- Multi-region active-active operation for the pilot; production recovery and geographic requirements are intentionally deferred.
- Replacing provider CLI or engine local authentication with centrally stored user credentials.
- Live provider publication by default.
- Provider adapters beyond the first-release set (GitHub SCM + tracker, Jira tracker), source adapters beyond PM2/flat files/App Insights, and engine adapters beyond Codex (all interfaces ship in the first release; additional implementations follow per sections 2.5, 5.2, and 6).
- Combining the monitor and developer-station agents into a single binary (two agents on one machine is the supported pattern).
- Customer self-hosting of the broker (possible future deployment mode; current target is the hosted broker).
- Invoking pull/merge-request merge operations or governing provider-side auto-merge behavior. Faultline responsibility ends after request creation.
- Application-log content or PII redaction in v1; mandatory credential, token, authorization-header, and raw-environment hygiene still applies.
- Separately installed or dynamically loaded source, provider, or engine plugins; adapters ship inside the applicable agent binary and share its version lifecycle.
- Headless Windows/Windows Server Core, 32-bit platforms, or an always-on Developer identity after the owning user logs out.
- Explicit HTTP/SOCKS proxy support, restricted-network relays, offline command transport, Faultline-managed custom CAs, or a TLS certificate-validation bypass.
- App Attest, MDM, ACME, or another vendor attestation service as a prerequisite for ordinary Device enrollment.
- Enterprise MSI/MDM deployment packaging in the first release; it may be added later without changing the pairing protocol.

## 22. Decision records and change process

The resolved fabric requirements are recorded in `docs/questions-and-answers.md`; the detailed installer decisions are recorded in `docs/user-installer.qna.md`. The normative installer execution contract is `docs/user-installer.plan.md`. Accepted ADRs are:

- `docs/adr/0001-multi-tenant-broker-and-user-identity.md`
- `docs/adr/0002-agent-trust-enrollment-and-transport.md`
- `docs/adr/0003-postgresql-work-queue-and-concurrency.md`
- `docs/adr/0004-central-configuration-authority.md`
- `docs/adr/0005-mobile-publication-and-approval-boundary.md`
- `docs/adr/0006-retention-tiers.md`
- `docs/adr/0007-signed-agent-updates.md`
- `docs/adr/0008-pilot-recovery-objectives-deferred.md`
- `docs/adr/0009-bundled-adapter-lifecycle.md`
- `docs/adr/0010-engine-provider-write-containment.md`
- `docs/adr/0011-lightweight-triage-and-investigation-promotion.md`
- `docs/adr/0012-tenant-admin-central-agent-policy.md`
- `docs/adr/0013-user-directed-repository-checkout.md`
- `docs/adr/0014-change-proportional-verification.md`
- `docs/adr/0015-engine-account-and-usage-capabilities.md`
- `docs/adr/0016-v1-telemetry-content-handling.md`
- `docs/adr/0017-user-scoped-developer-station-supervision.md`
- `docs/adr/0018-unified-cross-platform-device-installation.md`
- `docs/adr/0019-transactional-pairing-and-device-binding.md`
- `docs/adr/0020-hub-decommission-and-whole-device-releases.md`
- `docs/adr/0021-single-origin-hosted-hub-deployment.md`
- `docs/adr/0022-capability-and-plugin-aware-engine-routing.md`

Future requirement decisions follow the same process: record the answer in `docs/questions-and-answers.md`, capture architectural consequences in a new or superseding ADR, and revise the applicable normative sections before implementation. Resolved questions do not remain in this section.
