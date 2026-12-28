# Hub Deployment

Scope: Faultline broker, portal host, console assets, database migrations,
container/runtime configuration, and public-origin health at
`https://faultline.example.com`.

This procedure does not build, install, sign, notarize, publish, or promote
Windows, macOS, or Linux Device installers. Device releases are governed by
[`device-release.md`](device-release.md) and its platform playbooks.

For a fresh cloud VM or a move between hosts, start with the
[Azure guide](azure.md) or [AWS guide](aws.md). Both use the same
[Hub installation and migration procedure](cloud-migration.md).

## Preconditions

1. Follow the repository's mandatory remote-production-safety instructions.
2. Identify the exact immutable commit, host, domain, and intended services.
3. Require a clean worktree at that exact commit.
4. Run `npm run check`.
5. Run `npm run check:production-inventory`.
6. Review schema changes, backup/restore impact, environment requirements, and
   rollback boundaries.
7. State the exact remote host, action, reason, scope, and expected impact
   before connecting.

The Hub deployment workflow must never reboot, shut down, or power-cycle the
production Hub host. A deploy, fix, continue, or general production approval
does not authorize a coding agent to do so. A pending kernel activation or
reboot-required package marker does not block a healthy Hub application deploy.
Report it without mutating the host unless the user separately and explicitly
instructs the coding agent to reboot that production host.

Never print production secrets, raw environments, database credentials, OIDC
credentials, SMTP credentials, or signing material.

## Configure the reference deployment

The checked-in `odin-production` profile is an example. Its identifier is
shared by the local and remote scripts. You can use it without an Odin server.
Use a dedicated Ubuntu host with a public IPv4 DNS record, synchronized time,
ports 80 and 443 reachable for Apache/Certbot, and a verified SSH host key.
See [host prerequisites](../../deploy/ubuntu/lib/host-preflight.sh). The
deployment account must support noninteractive SSH and the privileged
installation commands used by the deployment scripts.

1. In a private deployment fork, set the SSH target, host, HTTPS domain,
   public origin and administrator and certificate contacts in
   [the deployment profile](../../deploy/ubuntu/odin-production.profile.json).
   Use an administrator mailbox you control.
2. Keep the exact allowed values in
   [the profile validator](../../scripts/deployment/deployment-profile.ts)
   synchronized. Update the corresponding hostnames in the Ubuntu templates,
   runtime renderer, Keycloak reconciler, Apache configuration, Compose file
   and deployment tests. Review every match before replacing it.

   ```sh
   git grep -nE 'faultline[.]example[.]com|hub[.]example[.]com|admin@example[.]com' -- deploy/ubuntu scripts/deployment scripts/test-hub-*
   ```

3. Keep secrets off Git. Commit and verify your site configuration, run the
   checks and publish the deployment revision to your private remote.
   The deployment archives the committed tree. Uncommitted edits are rejected.

## Preflight

Substitute the configured target, domain and full commit hash. This command
validates locally without contacting the server.

```text
npm run deploy:hub -- --preflight-only --host ubuntu@hub.example.com --domain faultline.example.com --ref <full-40-character-HEAD>
```

The preflight must reject a dirty worktree, moving or non-HEAD ref, alternate
target, unsafe remote path, altered database identity, or invalid SSH plan.

## First deployment

Run `npm run stage:hub:private` from the clean deployment checkout. This is
a remote operation that prepares the host and stages the release. Record the
reported 40-character release ID. On the host, provision two root-controlled
regular files in the new `/etc/faultline/secrets` directory using your secret
manager. Use restrictive permissions. Do not use symlinks.

- `smtp.env` contains one assignment per line for `SMTP_HOST`, `SMTP_PORT`,
  `SMTP_USER`, `SMTP_PASS`, `SMTP_STARTTLS=true`, `MAIL_FROM_ADDRESS`, and
  `MAIL_FROM_NAME`. This is the identity provider's password-reset mailer.
- `email_classifier_api_key` contains the classifier credential. The reference
  [runtime renderer](../../deploy/ubuntu/render-runtime-config.py) requires it
  and sets a Responses endpoint and model. Review those values for your
  provider before staging. This credential is separate from T3 authentication.

Review the realm settings before allowing sign-in. Registration is disabled
and the default portal role in this template is tenant administrator. Restrict
realm access to trusted administrators until you configure role mapping.

From an administrative shell on the host, set `RELEASE_ID` to the staged ID
and `CERTBOT_EMAIL` to your certificate contact. Run the bootstrap once to
configure Apache, obtain a public certificate and enable renewal. This
requests a certificate and accepts the ACME terms.

```sh
sudo bash "/opt/faultline/releases/${RELEASE_ID:?}/deploy/ubuntu/bootstrap.sh" \
  --activate-tls --profile odin-production --certbot-email "${CERTBOT_EMAIL:?}"
```

## Activate or update

Back in the clean deployment checkout run the following command.

```text
npm run deploy:hub:production
```

Routine updates verify the existing certificate, Apache TLS site, Certbot
renewal timer, and public HTTPS health without reissuing the certificate or
rewriting/reloading Apache. The release-owned Compose definition is promoted
atomically with each release so service configuration changes and rollbacks
track the immutable commit. Activation also runs the selected release's own
runtime script rather than a bootstrap-era copy. Certificate issuance remains
a bootstrap-only operation.

Do not replace it with ad-hoc SSH commands. The deployment must preserve the
documented backup, migration, health-check, atomic release switch, and rollback
behavior in [the operations runbook](../operations.md).

## Acceptance

Open the configured HTTPS origin. On first sign-in, use the identity
provider's password reset flow for the administrator email. Verify delivery,
sign-in, and access to **Devices** before publishing installers.

Verify through the public HTTPS origin:

- portal and API health;
- WebSocket upgrade and live delivery;
- expected deployed commit/release;
- PostgreSQL connectivity and migration state;
- no compatibility, demo, seed, fake-success, or local-password path is active;
- broker CPU, memory, connection, and transaction behavior is stable; and
- a failed public-origin health check triggers or preserves rollback.

If the deployment includes a database migration, verify the persisted schema
and application behavior after the release switch. If it changes broker-agent
protocol behavior, verify representative enrolled Devices reconnect, but do not
install or promote a Device release unless that separate deployment was also
requested.

## Rollback

Before any release or rollback, compare its Compose image pins with the running
images, `/etc/faultline/compose.yml` and the Keycloak database migration model.
Stop if the target would downgrade either engine. To revert application code,
prepare a compatible release with the current verified engine pins. Never start
the older Keycloak against a migrated database. Restoring the previous engines
requires approval, stopped writers, verified matching pre-migration backups and
reconciliation of later writes. Check the restored volume name and mount against
the target Compose file before reopening the Hub.

Rollback affects the Hub application release and its documented database
boundary only. It does not downgrade enrolled Devices or replace release
artifacts. Record the restored commit, migration/restore outcome, and public
health evidence.
