# Administer a Faultline Hub

Start with [setup](setup.md) for installation and signing. This guide takes
a working Hub from its first paired Device to a controlled investigation.
Use a dedicated test repository and synthetic data. Keep automated
publication off until you have reviewed a complete dry run.

## Access and data

Sign in to the correct organization. Roles combine within a membership.
The [permission definitions](../packages/contracts/src/identity.ts) are
authoritative. A hidden or disabled action can also depend on record state.

| Role | Typical use | Additional capabilities |
| --- | --- | --- |
| Viewer | Observe incidents, runs, Devices, configuration, approvals and audit history | View evidence metadata and manage personal notifications |
| Approver | Review a proposed provider write | Viewer access plus artifact downloads and publication decisions |
| Operator | Triage and manage investigations | Approver capabilities plus incident actions, commands and operational controls |
| Tenant administrator | Configure the organization | All permissions, including membership, Device, repository, routing, email intake, cleanup and release management |

Choose roles based on evidence sensitivity as well as write access. A
viewer can read operational information. Use a separate test organization
when production details should stay private.

- **Hub** stores incident history, configuration, account bindings,
  approvals and audit events. Its artifact volume can contain message
  bodies, attachments, patches and transcripts.
- **Device** stores identity material and local state. Intake can spool
  errors to disk. A Developer can retain worktrees, sessions and CLI access
  under its operating-system account.
- **External services** can receive evidence through classification,
  model prompts, issue descriptions or PRs. Limit the sources and
  repository instructions you authorize. Review samples before connecting
  customer data.

Confirm [retention windows](operations.md#retention-operations), backup
scope and evidence access before rollout. Changing Hub retention does not
remove copies from a Git host, mailbox, model service or backup.

## Pair a Device

1. In **Devices → Install Device** select a signed installer for the
   machine's OS and architecture. An empty catalog requires a publisher to
   [build and publish a release](setup.md#3-build-the-three-installers).
2. Select **Developer**, **Intake**, or both. Use **Create pairing key**
   for each machine. Keys expire after 24 hours. Enter the key only in
   the installer. Keep it out of shell history, tickets and screenshots.
3. Follow the [OS-specific installation steps](setup.md#5-install-and-pair-each-device).
   Install Developer as the person whose Git and model tooling the service
   will use. Intake needs access under its own service identity.
4. Confirm that the Device and each selected role appear in **Devices**.
   Compare the expected version, health and most recent connection. One
   healthy role does not establish that the other one started.

## Prepare a Developer station

1. As the station owner confirm Git, `gh auth status` and the local Codex
   sign-in. Lightweight classification uses the native Codex path even
   when T3 handles investigations. A Jira binding also needs the owning
   user's authenticated `acli`, exact site origin and project key.
2. Start and sign in to the operator-managed T3 Code environment. Check
   T3 Connect, the project and the advertised provider accounts. Faultline
   expects orchestration protocol 2. Follow the [station settings](setup.md#6-make-the-roles-ready-for-work)
   for local connection and token-file details. Do not put a token in
   repository instructions.
3. Open **Devices → Developer → Configure** for the station. Set the
   permitted source roots, engine routes and concurrency. Start with one
   investigation slot. Publish the configuration and compare its revision
   with the revision reported by the station.
4. Open **Repos → Providers**. Use **Manage providers** under **Settings →
   Integrations** to register the Git host if needed. Return to **Repos**
   and use **Refresh GitHub** with an authorized station.
5. Select the test repository and assign the station. Confirm the source
   root, base branch, issue tracker and checkout. Discovery matches the
   Git remote. If the status is `checkout-required`, choose a destination
   within an approved root and wait for the station to report the checkout.
6. Review **Publication → Mode** and select **Dry run**. Choose **Ask for
   approval** for PR creation if you want a human decision once live.
   Configure checks below, choose **Save repository** and wait for the new
   revision to be applied before sending eligible work.

A repository can execute code on this machine. Use only trusted checkouts,
instruction files and verification commands. A telemetry payload cannot
select a local path or command.

## Choose verification commands

Enter one simple command per line or a JSON argument array. The station
passes arguments directly to an executable. Shell pipelines, redirects,
variable expansion and `&&` are inappropriate here. Put more complex logic
in a reviewed script in the target repository.

For example, in a repository where `npm test -- checkout` runs checkout
tests and `npm run check` runs the full checks, use these values.

| Field | Example |
| --- | --- |
| Focused path patterns | `src/checkout/**` |
| Focused commands | `npm test -- checkout` |
| Full-suite commands | `npm run check` |

If one checkout file and one unrelated file change, the checkout match
still selects the focused commands. The station combines and deduplicates
all matching focused commands. Only when none match does it fall back to
the full suite or legacy commands. With no commands it can continue on the
model's report alone.

For a mandatory check, include it in every applicable focused path and
the fallback, or use only the full suite. Include browser checks explicitly
for UI changes. Test the selected commands as the station user in a clean
checkout. Check the run's **Verification** tab to see what actually ran.

## Test Intake without starting an investigation

Use a paired Intake endpoint and a dedicated readable directory on that
machine. The following example uses a POSIX shell. On Windows, create an
empty file and append the same two JSON lines with a text editor.

1. In a directory the Intake service can read, create a new file. Keep
   this shell open.

   ```sh
   demo_log="$(mktemp "$PWD/faultline-demo.XXXXXX")"
   printf '%s\n' "$demo_log"
   ```

   `mktemp` typically creates an owner-only file. Ensure the service can
   traverse the directory and read this single file before continuing.

2. Choose **Sources → Add source → Telemetry → Flat files**. Enter a unique
   **Display name**, change **Environment** from the production default to
   `demo`, choose the test repository and select one Intake target. Put
   the printed path in **Absolute log paths**. Choose **Publish source**.
3. Wait for the Intake revision to be applied and the watcher to start.
   New watchers begin at the end of a file. Now append two records.

   ```sh
   printf '%s\n' '{"level":"error","message":"Cart total failed"}' >> "$demo_log"
   printf '%s\n' '{"level":"error","message":"Cart total failed"}' >> "$demo_log"
   ```

4. Find the service in **Incidents**. Expect one incident with two
   occurrences and no normal telemetry triage for `demo`. Verify the
   repository, service and environment. If it is missing, [check the
   watcher](troubleshooting.md#no-incident-arrives).
5. Remove or disable the test source before removing its file. To exercise
   classification and investigation, use a separate test source in
   `staging` and a new message. That can trigger automation and model
   charges. Confirm dry-run policy first, then [follow the run](user-guide.md#start-an-investigation).

## Connect other sources

| Input | Where it runs | What to configure and verify |
| --- | --- | --- |
| PM2 | Intake | Under **Sources**, select the PM2 adapter and the intended Device. Verify the service can read the right user's PM2 log directory and that the process maps to the expected repository. |
| Application Insights | Intake | Supply the Log Analytics workspace, query and credential reference. Return `TimeGenerated` and `Message`. Include a stable `EventId` where possible and optionally `Service`, `Stack` and `Severity`. Review the [Azure polling requirements](operations.md#production-prerequisites). |
| Email | Hub | In **Sources → Email**, configure **Mailboxes**, then **Routing filters**. Verify credential protection, classifier settings and ClamAV access before enabling collection. Check **Intake review** for matches, proposed issues and scan results. |
| Azure DevOps | Hub | In **Sources → Azure DevOps**, configure **Accounts**, **Project monitors** and **Routing filters**. Review any outbound state mappings before saving. Check **Intake review** with a test work item. |
| Odin | Hub | **Settings → Odin ingestion → Add Odin project** binds the tenant, project, repository and HTTPS Bug Reporter origin. Store the displayed key with the sender. Follow the [API guide](odin-ingestion.md) for retries, resolution and reopening. |

Application Insights reads telemetry. Azure DevOps synchronizes work items.
A dry-run GitHub repository does not disable configured Azure DevOps
write-back. Assess each integration separately. For a delegated assistant
or external tool see [MCP and connected apps](mcp.md).

## Enable live publication deliberately

- Confirm a dry run used the correct checkout, account, base branch, model,
  tests and evidence. Check what the tracker search found and review the
  generated patch.
- Verify provider permissions, branch protection and who can approve.
  **Pull request creation** can be automatic after verification. Select
  **Ask for approval** if required. Live runs can create tracker issues
  before the investigation, regardless of the PR approval choice.
- Set **Publication → Mode** to live only for the intended repository,
  save and verify the applied revision. The effective repository policy
  governs writes. `GITHUB_WRITE_MODE=dry-run` is a compatibility default.
- Observe the first live run through the [review procedure](user-guide.md#review-a-publication-request).
  To suspend future publication, restore **Dry run**, confirm application
  and review active runs and provider references. A policy change cannot
  undo existing issues, branches or PRs.

## Maintain the installation

Use **Devices** to check versions and applied revisions. Drain work and
review retained changes before retiring a station. Revoke authorization
and confirm local removal separately. For upgrades, follow the
[Hub](deployments/hub.md) and [Device](deployments/device-release.md)
playbooks independently. Exercise [coordinated recovery](recovery-operations.md)
in an isolated environment before relying on a backup.

[User guide](user-guide.md) · [Troubleshooting](troubleshooting.md) ·
[Documentation index](README.md)
