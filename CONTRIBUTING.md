# Contributing to Odin-Faultline

Start with the [architecture and source map](docs/architecture.md#3-workspace-layout)
and the [domain glossary](CONTEXT.md). Read the [repository guidance](AGENTS.md)
and [local test environment](code-thing.md) before changing or testing code.

## Develop locally

1. Install the [platform prerequisites](docs/setup.md#1-try-the-local-stack)
   and follow the [local development commands](README.md#local-development).
   Work from the repository root. The native identity module builds during
   `npm ci`.
2. Use a dedicated source folder, local compatibility mode, loopback and
   synthetic data. Keep `GITHUB_WRITE_MODE=dry-run` and verify each test
   repository's publication mode. A dry run can execute code and use model
   capacity.
3. Reproduce the behavior with the smallest relevant test. The
   [sample incident walkthrough](docs/user-guide.md#try-the-console)
   exercises the local broker without requiring a published installer.

## Locate a change

| If you are changing… | Inspect together |
| --- | --- |
| A serialized record or public payload | [Contracts](packages/contracts/src), [broker routes](services/broker/src/routes) and the consuming client |
| Triage, scheduling or delivery | [Broker store](services/broker/src), [agent runtime](packages/agent-runtime/src) and the affected [Intake](services/monitor-agent/src) or [Developer](services/developer-agent/src) worker |
| A user decision | [Console](apps/console/src), [mobile](apps/mobile), [MCP](services/broker/src/mcp) and server-side authorization |
| Installation or updates | [Lifecycle](packages/device-lifecycle), [local manager](packages/local-manager), [supervisor](services/agent-host) and [release playbooks](docs/deployments/device-release.md) |

Preserve organization scoping, duplicate checks before model work and
provider search before publication. Check retries against already accepted
events and existing provider operations. Keep repository paths and
executable commands under trusted configuration. Use local Codex sign-in.
Do not put account tokens, production logs or real customer data in fixtures.

## Verify and describe your change

During development, run a focused test for the affected behavior. For
example, to check the station's verification selection, run the following
after installing dependencies.

```sh
npm exec -- vitest run services/developer-agent/src/verification.test.ts
```

Run `npm run check` for source limits, production inventory, desktop package
policy, type checks, tests and workspace builds. For protocol work, see the
[sequential integration checks](README.md#verification) and their port and
credential-store requirements. For UI changes follow the
[interface verification requirements](code-thing.md#required-verification).

Before building or testing changes that affect the macOS Device, supervisor,
installer, lifecycle or updater, read and follow the entire [macOS testing
constitution](docs/macos-agent-testing-constitution.md). Hub deployment and
Device publication are separate operations. A local check does not authorize
either.

In the change description include the behavior observed, expected outcome,
smallest reproduction, checks run and any untested platforms. Update the
matching [product guide](docs/README.md) when behavior changes. Use relative
links and fenced Mermaid diagrams so readers can navigate the public source.
Remove private identifiers and secrets from examples and screenshots.

For a potential security problem, keep sensitive details out of public
issues and use a private channel to the maintainer. For ordinary failures,
the [troubleshooting checklist](docs/troubleshooting.md#recover-and-escalate)
lists useful diagnostic information.
