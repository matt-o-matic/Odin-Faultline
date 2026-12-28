# Faultline documentation

Faultline groups errors and reports into incidents. A Developer station
can investigate a selected incident, run checks in a Git worktree and
propose a change. Your team reviews and merges changes on the Git host.

## Choose a starting point

| I want to… | Start here | What to check |
| --- | --- | --- |
| Try the product locally | [Local setup](setup.md#1-try-the-local-stack) → [First incident](user-guide.md#try-the-console) | Four sample events become three incidents on a fresh store |
| Use an existing Hub | [User guide](user-guide.md) → [Review a publication request](user-guide.md#review-a-publication-request) | Evidence, destination, verification and PR status |
| Add a machine | [Install and pair](setup.md#5-install-and-pair-each-device) → [Configure roles](administration.md#prepare-a-developer-station) | Each endpoint is online with the expected revision |
| Connect a source | [Paired Intake test](administration.md#test-intake-without-starting-an-investigation) → [Other sources](administration.md#connect-other-sources) | Repository mapping, environment and occurrence count |
| Enable provider writes | [Verification rules](administration.md#choose-verification-commands) → [Live publication](administration.md#enable-live-publication-deliberately) | A reviewed dry run and explicit PR approval choice |
| Diagnose a problem | [Troubleshooting](troubleshooting.md) → [Operations](operations.md) | The last confirmed stage and any existing provider effects |

## Understand or extend Faultline

- [Architecture and diagrams](architecture.md) trace the boundaries between
  clients, Hub and Devices, including leases, data ownership and recovery.
- [Domain glossary](../CONTEXT.md) defines the terms used by the product.
  [Decision records](adr) explain earlier design choices. Use the architecture
  guide for current behavior where the implementation has evolved.
- [Odin ingestion](odin-ingestion.md) covers delivery, attachments and
  reopened reports. [MCP and connected apps](mcp.md) covers delegated
  access, example tool calls and revocation.
- [Contributing](../CONTRIBUTING.md) links the workspace map, local commands
  and verification policy. The [acceptance evidence](acceptance-evidence.md)
  maps product requirements to implementation and checks.

## Host and operate a Hub

| Task | References |
| --- | --- |
| Install a shared service | [Setup](setup.md#2-prepare-one-shared-hub) · [Deployment overview](../Deploy.md) · [Hub playbook](deployments/hub.md) · [Ports and routes](ports.md) |
| Move to a cloud host | [Migration plan](deployments/cloud-migration.md) · [Azure](deployments/azure.md) · [AWS](deployments/aws.md) |
| Manage accounts and evidence | [Access and data](administration.md#access-and-data) · [Retention](operations.md#retention-operations) · [Threat model](code-thing-threat-model.md) |
| Review readiness | [Production inventory](production-readiness.md) · [Safety controls and evidence](security-safety-case-matrix.md) |
| Monitor or recover | [Broker observability](operations.md#broker-observability) · [Backup and restore](recovery-operations.md) · [Migration failure](recovery-operations.md#migration-failure) |

## Build and release Devices

A Hub deployment does not publish installers. Follow the [Device release
process](deployments/device-release.md) and [versioning policy](deployments/device-versioning.md),
then the playbook for the target platform.

- [macOS](deployments/macos.md) requires the [macOS testing constitution](macos-agent-testing-constitution.md).
- [Windows](deployments/windows.md) covers the signed Windows build.
- [Linux](deployments/linux.md) covers Linux packaging and installation.

Check the [rollout and rollback procedure](operations.md#whole-device-release-rollout-and-rollback)
before changing the fleet.

[Project home](../README.md) · [Apache License 2.0](../LICENSE)
