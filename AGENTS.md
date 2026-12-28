# Faultline repository guidance

Faultline is pre-1.0 software. See [README.md](README.md) and
[docs/setup.md](docs/setup.md) for local development. Keep GitHub writes in
dry-run mode. Deployments and signed installer publication require separate
operator authorization. The sample profile contains example addresses.

Read `code-thing.md` before changing or testing this repository. Keep services within the assigned `9680`–`9686` port range.

Before any deployment, read `Deploy.md` and the one deployment playbook matching
the requested target. Hub deployment and Device installer release/publication
are separate authorization scopes. For any Device installer, also read
`docs/deployments/device-release.md` and the platform-specific playbook.

A deploy, fix, continue, or general production approval never authorizes
rebooting, shutting down, power-cycling, or performing an operating-system
restart of a production host. A kernel update or reboot-required marker is
informational only and must not block an otherwise healthy application deploy.
Faultline automation must never reboot production automatically. A coding agent
may reboot production only when the user explicitly instructs it to reboot that
production host.

For any change that can affect a macOS Device, agent, supervisor, lifecycle,
installer, updater, package, or release, read and follow
`docs/macos-agent-testing-constitution.md` in full before building or testing.
Every gate in that document is mandatory. `npm run check`, successful signing,
and successful Installer execution are not substitutes for its runtime gates.

## Engineering rules

- Preserve the pre-Codex deduplication and GitHub duplicate-search gates.
- Treat repository mappings and test commands as trusted developer-station configuration; never accept local paths or commands from monitor events.
- Human-guided coding sessions in this repository must use the primary
  checkout. Do not create or use Git worktrees for assistant-led or
  operator-guided session work.
- Faultline product automation must continue to perform its automated code
  changes in isolated Git worktrees.
- Do not add GitHub Actions workflows. Verification and release automation must
  run locally or in a separately managed build environment.
- Keep `GITHUB_WRITE_MODE=dry-run` as the default.
- Do not add an `OPENAI_API_KEY` requirement. Codex SDK work must reuse the local Codex login.
- Avoid logging credentials, raw environment variables, or access tokens.

## Verification

Run `npm run check`. For UI changes, also validate the live console at desktop and portrait-mobile viewports.
