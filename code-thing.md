# Local test environment

Start with [the setup guide](docs/setup.md) for a development stack or a shared
Hub with signed Devices. This reference covers local integrations and testing.

## Prerequisites

- Node.js 22 or later
- Git
- GitHub CLI (`gh`); authenticate with `gh auth login` before live GitHub tests
- Atlassian CLI (`acli`) for Jira-tracker repositories; authenticate the
  owning user with `acli jira auth login`
- T3 Code server and T3 Connect client installed and maintained by the
  workstation operator; confirm the operator-managed endpoint is reachable
  before starting a Developer station
- Provider CLIs required by the selected T3 environment installed on `PATH`
  and authenticated by the workstation operator
- PM2 is installed by the workspace dependencies
- Linux source builds require a C++ compiler and `libtss2-dev`; signed end-user
  installers bundle the TSS runtime libraries and do not require `tpm2-tools`

The primary developer execution path uses the operator-managed T3 Code
environment through its public environment, project, thread, snapshot,
command, and resumable domain-event protocol. Faultline speaks only T3
orchestration protocol 2 (T3 Code V2); a station whose T3 server reports
another `orchestrationProtocolVersion` shows its engine as unavailable with
an update instruction instead of starting work. Faultline selects the exact
provider instance, model, reasoning effort, runtime settings, and trusted
worktree; T3 either executes that route or rejects it. Faultline never starts,
stops, installs, updates, repairs, or substitutes T3 or a provider CLI, and it
does not require an `OPENAI_API_KEY`. For investigations an administrator
can explicitly select the native Codex adapter. Lightweight classification
uses native Codex independently of that choice.

Set the operator-managed endpoint and project in the station environment as
needed:

```powershell
$env:T3_SERVER_URL = "http://127.0.0.1:3773"
$env:T3_PROJECT_ID = "project-id"
# Faultline discovers provider instances, models, and model options from the
# running T3 server through its authenticated server.getConfig RPC.
```

Provider usage windows from `server.getConfig` appear under **Devices >
Developer > Engine accounts and limits**. The station refreshes them every five
minutes by default, or on **Refresh limits**. Faultline preserves T3's collection
time and shows missing data explicitly. Usage limits do not affect routing or
block investigations.

`T3_ACCESS_TOKEN_FILE` may point to a permission-restricted operator-managed
credential file. Faultline reads the opaque file reference only when making a
T3 request; the token is never placed in service metadata, logs, health, or
artifacts. An installed Device reads the same references from
`t3-settings.json` in the persistent Developer data root when environment
overrides are absent:

```json
{
  "schemaVersion": 1,
  "serverUrl": "http://127.0.0.1:3773",
  "accessTokenFile": "/absolute/path/to/operator-managed/t3-credential",
  "projectId": "optional-project-id"
}
```

The settings file is shared by native macOS, Linux, and Windows Device builds
and deliberately cannot contain a raw T3 token. Raw canonical T3 transcript
and orchestration artifacts default to
90 days; derived session rollups default to 180 days. Override those windows
with `T3_RAW_SESSION_RETENTION_DAYS` and `T3_SESSION_ROLLUP_RETENTION_DAYS` in
`.env`.

Internal cross-organization routing analysis is deny-by-default. The broker
reads its separate least-privilege capability from
`FAULTLINE_ROUTING_ANALYSIS_CAPABILITY_FILE`, defaulting to
`./data/routing-analysis-capability.json` relative to the project root. The
operator must provision that permission-restricted file with an authenticated
actor, allowed organization scope, raw-read capability, and expiration; ordinary
portal artifact permissions remain organization-scoped.

## One-time setup

```powershell
npm ci
$env:FAULTLINE_BROKER_HOST = "127.0.0.1"
$env:FAULTLINE_COMPATIBILITY_MODE = "true"
```

Use the console's **Repos** screen to discover repositories through the existing `gh` login and associate them with PM2 processes, individual log paths, or structured-log service aliases. Repository policy is broker-owned and revisioned in the broker data store. The developer and monitor agents reconcile that desired state and report the applied revision; `config/repositories.example.json` is now a compatibility/reference fixture only. Commands must be argument arrays, for example `[["npm", "ci"], ["npm", "test"]]`; the worker does not accept shell command strings from incident data.

Set `FAULTLINE_SOURCE_FOLDERS` to the developer station's main source roots (semicolon-separated on Windows). The station searches those roots for an existing checkout by Git remote. If none exists, it reports `checkout-required`; the portal asks an administrator to choose one of the configured roots, and cloning occurs only after that choice.

Keep `GITHUB_WRITE_MODE=dry-run` for local compatibility and verify
**Repos → Publication → Mode → Dry run** for every managed repository.
Dry-run mode can create and edit an isolated worktree, run the selected T3
route and execute configured checks without publishing to GitHub.

For a repository whose centrally configured tracker is Jira, configure the
exact Jira HTTPS site origin and project key in the Hub. The developer station
reports its local `acli` authentication state, and the broker will not assign
that repository to the station until Jira authentication is healthy. Jira
credentials remain in the owning user's Atlassian CLI account and never enter
Faultline configuration or reports. A read-only live probe is available after
setting `FAULTLINE_JIRA_TEST_BASE_URL` and `FAULTLINE_JIRA_TEST_PROJECT`:

```powershell
npm run test:integration:jira-read
```

## Run the browser client

Intake configuration uses `FAULTLINE_INTAKE_PORT`,
`FAULTLINE_INTAKE_BUFFER_FILE`, `FAULTLINE_INTAKE_BUFFER_MAX`,
`FAULTLINE_INTAKE_BUFFER_BYTES`, and `FAULTLINE_INTAKE_DESIRED_STATE_FILE`.
Each corresponding `FAULTLINE_MONITOR_*` name remains an input alias; the
Intake name takes precedence when both are set. The CLI uses `intake` and
normalizes legacy `--role monitor` and `--component monitor` arguments.

The `services/monitor-agent` package coordinate, PM2 process name, persisted
identity/buffer/cursor paths, signed agent type, capability IDs, command names,
permission identifiers, and desired-state field names retain their existing
wire/storage spelling for installed-device compatibility. Do not rename those
stored identities or signed payloads as a source-code cleanup. Runtime policy
and desired-state store exports use Intake names with explicit legacy aliases.

```powershell
npm run dev
```

Open `http://127.0.0.1:9680` and create the local administrator. Keep the
console and broker on loopback. The broker loads optional settings from
`.env` at the repository root. Export agent settings in the launching shell.
Seed representative incidents from a second terminal in the project root.

```powershell
npm run seed
```

## Run the Electron client

```powershell
npm run dev:desktop
```

## PM2 test

```powershell
npm run pm2:start
pm2 status
pm2 logs
```

Create and assign a PM2 source in the Hub before expecting production intake.
The monitor scans the current service user's PM2 log directory
(`PM2_HOME/logs`, defaulting to `~/.pm2/logs`) without launching the PM2 CLI or
another console process. It begins at the current end of each newly discovered
file, then preserves bounded durable cursors across restart and rotation.
Process filters, environment, and repository association come from broker
desired state. Explicit non-PM2 paths belong in a separate flat-file source;
`FLAT_LOG_PATHS` remains compatibility-mode-only.

Stop the local PM2 stack with:

```powershell
npm run pm2:stop
```

## Application Insights test

Create and assign an App Insights source in the Hub, then authenticate the
monitor using a mechanism supported by `DefaultAzureCredential` (for example,
managed identity). The KQL result must project `TimeGenerated` and `Message`;
it may also project `Service`, `Stack`, `Severity`, and the strongly
recommended `EventId`. `AZURE_LOG_ANALYTICS_WORKSPACE_ID`, `AZURE_LOG_QUERY`,
and `AZURE_LOG_QUERY_INTERVAL_MS` remain local compatibility-mode inputs only.

For an installed system monitor that cannot use an interactive developer identity, create a restricted local credential registry containing named service-principal entries and install with `--azure-credentials-file <path>`. The broker sends only the selected reference name; the secret file remains on the monitor machine. See `docs/operations.md` for the schema and protection rules.

## Required verification

```powershell
npm run check
```

For any code that can ship in or affect a macOS Device release, also read and
follow `docs/macos-agent-testing-constitution.md` in full. Its focused
regression, pre-package runtime, signed-upgrade, sustained-health, prompt, and
publication gates are mandatory; this general verification command is not a
substitute for them.

For interface changes, run the stack and check:

- desktop width around `1440 × 900`
- portrait-mobile width around `390 × 844`
- loading, empty, populated, offline, filtering, sorting, pagination, and inspector states
- visible keyboard focus and tooltip access

Investigation verification gates the first automatic PR creation. Follow-up
turns on an open PR update its feature branch without repeating the configured
full verification suite. Use **Run verification** on the investigation when
another full check is needed; prior results remain historical evidence.

**Babysit PR automatically** is checked by default when launching an investigation.
The Hub saves this choice and starts the existing loop when the run completes
with an open GitHub PR and its retained thread and worktree. Existing runs keep
their saved state. Toggle babysitting beside the incident PR or with the
investigation checkbox. **Reviews clear** records the last evaluated review;
its tooltip shows the assessment time and commit, and merge checks still apply. It addresses medium-or-higher Copilot findings,
requests another review after the repair turn, and waits for a completed
review of the current commit. It stops when that review has no such findings.
Switching it off cancels a queued repair and lets an active repair finish,
with no further review requests or turns. Review polling uses GitHub directly
every 300 seconds, without model turns or full verification reruns. A
temporary read failure retries; an unconfirmed review request or unknown
severity needs operator attention without failing the investigation.
Review turns reply directly to PR comments, resolve findings they have fixed,
and explain disputed findings without resolving those threads. If the model
finds nothing actionable and makes no review fixes, it emits
`PR REVIEW ITEM CONFLICT` on its own line at the start of its final response.
The Hub then stops babysitting for operator attention before requesting
another review. The investigation itself is not marked failed.

Once a run has recorded a pull request, **Accept current work** marks it
complete as it stands from any state that is not executing on a station; the
run then only waits for the PR to merge. A merged PR completes its run whatever
state the run was left in and closes the incident. **Stop now** is final:
nothing queued restarts the engine afterwards, and a turn interrupted from the
T3 client parks the run the same way. An expired station lease never resumes an
engine either; the run parks under operator control with its session retained.

Retained runs also check GitHub for a PR opened from their Faultline branch
after an operator takes over the thread. The run's last Hub activity sets the
pace: every five minutes for a day, hourly until thirty days without activity,
then not at all. New activity on the run restores the five-minute pace. Discovery matches the
run's repository, exact branch, and configured base branch, and rejects forks
and ambiguous matches. It records the PR without resuming the engine or claiming
verification passed. Normal PR status and merge tracking then continue.

Run details display **Follow-ups before merge** beside estimated API cost.
This is one total for additional submitted prompts, including operator
instructions and automated repair or review prompts, after the initial prompt.
Tool calls, review polling, and replayed observations do not add follow-ups.
The count includes retained T3 takeover activity and stops at the actual merge
timestamp. Incomplete history is labelled explicitly; older cleaned-up threads
may be unavailable. The total describes the investigation, including any model
changes, and is not a count of review rounds or model failures.

## Live GitHub automation

Live mode can create issues, commits, pushes and pull requests. Confirm
the target repository and `gh` identity with the read-only probe first.

```powershell
gh auth status
npm run test:integration:github-read
```

The GitHub integration command is read-only: it probes the existing `gh`
identity, resolves the current repository, and performs a unique duplicate
search without creating an issue, branch, or pull request. Use
`FAULTLINE_GITHUB_TEST_REPOSITORY=owner/repository` to select another
read-accessible repository.

For managed stations the repository's effective publication policy controls
writes. Follow the [activation checklist](docs/administration.md#enable-live-publication-deliberately).
A live run can create a tracker issue before the optional PR approval.
