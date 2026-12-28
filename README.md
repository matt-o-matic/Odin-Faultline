# Odin-Faultline

**Faultline by Matthew Bradford** · [Apache License 2.0](LICENSE)

Faultline collects errors and bug reports, groups duplicates, and checks the
tracker for existing work. A Developer station can investigate with T3 Code,
verify a fix in an isolated Git worktree, and open a pull request after the
configured approvals. Faultline never merges pull requests.

## Start here

| Goal | Guide |
| --- | --- |
| Try the console and inspect a sample error | [Local setup](docs/setup.md#1-try-the-local-stack) · [First incident](docs/user-guide.md#try-the-console) |
| Triage, investigate and review a fix | [User guide](docs/user-guide.md) · [Troubleshooting](docs/troubleshooting.md) |
| Host a Hub and connect your first repository | [Installation](docs/setup.md) · [Administration](docs/administration.md) |
| Understand how the system works | [Architecture and diagrams](docs/architecture.md) · [Domain glossary](CONTEXT.md) |
| Connect another application | [Odin ingestion](docs/odin-ingestion.md) · [MCP and OAuth](docs/mcp.md) |
| Develop or operate Faultline | [Contributing](CONTRIBUTING.md) · [All documentation](docs/README.md) |

Start with the local walkthrough to try the console. For a shared Hub, follow
the signing and publication steps to populate **Devices → Install Device**.
This source distribution includes the builders. You supply the hosting,
credentials and signing identities.

## Components

- hosted React portal (`9680`), Electron local Device manager and command-line manager
- Node.js broker (`9681`) with PostgreSQL durability, organization isolation, OIDC identity, durable queues, outbound Device WebSockets, audit, retention, notifications, and signed rollout control
- cross-platform Intake agent (loopback `9682`) for PM2, explicit flat files, and Azure Application Insights / Log Analytics
- cross-platform developer station (`9683`) with trusted broker policy, repository discovery/clone selection, duplicate gates, operator-managed T3 Code/T3 Connect execution, adaptive verification, publication approvals, and provider-write auditing
- Expo iOS/Android control client using the same OIDC identity as the portal
- builders for signed native agent packages, platform service installers, health-checked self-update with rollback, Docker broker/portal deployment, backup/restore, and operational runbooks

See the [runtime connections](docs/architecture.md#1-system-context) and
[design decisions](docs/adr).

## Local development

Install the [platform prerequisites](docs/setup.md#1-try-the-local-stack).
Use an empty working directory for the clone.

```sh
git clone https://github.com/matt-o-matic/Odin-Faultline.git
cd Odin-Faultline
npm ci
```

On macOS or Linux, run the following command.

```sh
FAULTLINE_BROKER_HOST=127.0.0.1 FAULTLINE_COMPATIBILITY_MODE=true npm run dev
```

On Windows, use PowerShell.

```powershell
$env:FAULTLINE_BROKER_HOST = "127.0.0.1"
$env:FAULTLINE_COMPATIBILITY_MODE = "true"
npm run dev
```

Open [the console](http://127.0.0.1:9680) and create a local administrator.
This mode uses local JSON storage and local agents. Use it only for development.
See [local configuration](code-thing.md) for CLI authentication and test steps.

The primary station execution path attaches to the operator-managed T3 Code environment and sends exact provider/model routes through T3's orchestration protocol. Faultline discovers T3's complete provider/model catalog and exact option identifiers through authenticated `server.getConfig`; no static model catalog is configured. Faultline never installs, updates, starts, stops, repairs, or substitutes T3 or provider CLIs, and never requires `OPENAI_API_KEY`. The legacy native Codex adapter is retained for explicitly selected compatibility runs. Configure `T3_SERVER_URL`, `T3_PROJECT_ID`, and optionally `T3_ACCESS_TOKEN_FILE` in the station environment. Raw T3 transcript/orchestration artifacts default to 90 days and derived session rollups to 180 days; `.env` overrides are `T3_RAW_SESSION_RETENTION_DAYS` and `T3_SESSION_ROLLUP_RETENTION_DAYS`.

Internal routing-analysis raw access is deny-by-default and uses the separate
`FAULTLINE_ROUTING_ANALYSIS_CAPABILITY_FILE` (default
`./data/routing-analysis-capability.json`) rather than ordinary portal
authorization. Only an operator-provisioned, permission-restricted capability
with explicit actor, organization scope, raw-read permission, and expiry can
cross organization boundaries; normal artifact access remains tenant-scoped.

## Broker deployment

To install a new Hub or move an existing one with its users, Devices and
signed downloads, follow the [Azure migration guide](docs/deployments/azure.md)
or the [AWS migration guide](docs/deployments/aws.md).

Production mode requires PostgreSQL, one OIDC identity shared by portal and
mobile, HTTPS public URLs, deployment-managed secrets, and signed agent
releases. The reference containers live in `deploy/docker`; start with
[Deploy.md](./Deploy.md), then use
[docs/operations.md](./docs/operations.md) for required secrets, enrollment,
release signing, backup/restore, and rollout behavior. macOS Device releases
are additionally governed by the mandatory
[macOS Agent Testing Constitution](./docs/macos-agent-testing-constitution.md).

## Safety defaults

Keep `GITHUB_WRITE_MODE=dry-run` for local compatibility. For a managed
station, confirm **Repos → Publication → Mode → Dry run** on each repository.
A live run can create a tracker issue before investigation. PR approval
is optional and applies to the change request. Dry runs still use model
capacity and can execute repository code in an isolated worktree.

Administrators control roots, checkout destinations and allowed commands.
The station validates the published policy. Telemetry cannot supply paths
or commands. [Configure independent checks](docs/administration.md#choose-verification-commands)
before relying on automatic publication.

## Verification

Run `npm run check` for the project checks, tests and workspace builds.
The following additional integration tests use those builds and disposable
local data. Run them sequentially with ports 9684 and 9686 free. The Intake
test needs access to the platform credential store. On macOS, run it in a
signed-in session where Keychain permits noninteractive storage.

```powershell
npm run test:integration:agent
npm run test:integration:developer
npm run test:integration:monitor
```

See [code-thing.md](./code-thing.md) for local setup and interface-verification expectations.
The criterion-by-criterion implementation and verification index is in
[docs/acceptance-evidence.md](./docs/acceptance-evidence.md).


## License

Copyright 2026 Matthew Bradford. Distributed under the [Apache License,
Version 2.0](LICENSE). Dependencies retain their respective licenses.
