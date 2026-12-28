# Install or move a Faultline Hub

Start with the [Azure guide](azure.md) or [AWS guide](aws.md). Return here
when the Ubuntu VM has a persistent disk, a static address, DNS and trusted
SSH access. Follow the [deployment entry point](../../Deploy.md) and
[Hub preconditions](hub.md#preconditions) before any remote operation.
Use an approved maintenance window for a move. No step needs a host reboot.

| Situation | Path after staging |
| --- | --- |
| Empty Hub | [Provision the two input files](#new-hub), then activate. |
| Existing production Compose Hub | [Move the stopped Hub](#existing-hub), then activate. Allow time for transfer, DNS, TLS, image builds and recovery. |
| Local trial, different database engine or custom storage | Stop and plan a separate data conversion. The physical copy below assumes the [reference mounts](../../deploy/ubuntu/compose.production.yml) and matching engine versions and architecture. |

## Stage the destination

**Operator workstation.** Use a private deployment repository and a clean
primary checkout. Install [the build prerequisites](../setup.md#1-try-the-local-stack)
and run `npm ci`. Configure the [site profile and its exact validation rules](hub.md#configure-the-reference-deployment).
Keep the `odin-production` profile ID, database names, role and paths.
Change the example SSH host, application DNS name, origins and contacts
together in the profile, validator, templates and tests. Commit the site
configuration without secrets and verify the commit on your private remote.

For a move, keep the same application revision, administrator email, HTTPS
origin, realm, client ID, callback URLs and release trust. Change the staging
SSH target to a **distinct destination name**. Check the source and target
PostgreSQL and Keycloak image digests against the running containers. Resolve
any mismatch before proceeding. Perform upgrades separately.

Set `SSH_HOST` and `HUB_FQDN` to the two bare DNS names in that profile.
The SSH name must resolve to the new VM. The application name must resolve
to a public IPv4 address, which can still be the source while staging.
Run these local checks and stop on any failure.

```bash
npm run check
npm run check:production-inventory
npm run deploy:hub -- --preflight-only \
  --host "ubuntu@${SSH_HOST:?}" --domain "${HUB_FQDN:?}" \
  --ref "$(git rev-parse HEAD)"
```

Compare the destination's SSH host key with the cloud console fingerprint
on first connection. Then check from the workstation that the deployment
account can connect without prompts and returns the expected hostname.

```bash
ssh -o BatchMode=yes -o StrictHostKeyChecking=yes "ubuntu@${SSH_HOST:?}" 'sudo -n hostname'
```

**Destination VM.** Wait for cloud-init to finish. Set `HUB_FQDN` in this
shell too. Refresh package metadata on a new image.

```bash
cloud-init status --wait
sudo -n apt-get update
timedatectl show --property=NTPSynchronized --value
getent ahostsv4 "${HUB_FQDN:?}"
df -h /opt /var /etc
sudo -n ss -lntp
```

Expect synchronized time (`yes`), an idle package manager, no HTTP, HTTPS
or ALL proxy variables, and at least 5 GiB free on each backing filesystem
**after** budgeting for data and backups. On a fresh VM keep 80, 443 and
9680 through 9682 free. The [host preflight](../../deploy/ubuntu/lib/host-preflight.sh)
also checks Ubuntu package availability, including `docker-compose-v2`.
Allow outbound DNS, time sync, Ubuntu packages, npm, Docker Hub, Quay,
ACME, the configured API providers and authenticated STARTTLS SMTP
(typically TCP 587). Update external sender and API allowlists for the new
egress address.

**Operator workstation.** The next command changes the remote host. Confirm
the destination once more. It prepares the directories, installs Docker
and Compose when needed and stages the committed release.

```bash
npm run stage:hub:private
```

Record the reported 40-character release ID. It must match the verified
commit. Do not start the production stack until the chosen path below is
complete. If your workload uses ClamAV, provision the host scanner and
verify access to `/run/clamav/clamd.ctl`. Compose mounts the socket directory.

## New Hub

Use the [first deployment instructions](hub.md#first-deployment) to supply
the two files under `/etc/faultline/secrets` **after staging**. Use your
secret manager, root-controlled regular files and restrictive permissions.

- `smtp.env` supplies the seven mail settings listed there, including
  `SMTP_STARTTLS=true`. Confirm the administrator can receive reset mail.
- `email_classifier_api_key` must contain at least 20 characters without
  whitespace. Review the provider endpoint and model in the
  [renderer](../../deploy/ubuntu/render-runtime-config.py). This credential
  is separate from the Developer machine's T3 or Codex login.

The renderer creates the remaining installation-specific secrets on first
activation. Back them up immediately afterwards. The template disables
registration and defaults the portal role to `tenant-admin`. Restrict access
to trusted administrators until you have verified your role policy.
Continue to [Activate the destination](#activate-the-destination).

## Existing Hub

First rehearse the restore in isolation with production delivery, mail,
webhooks and job execution blocked. Record the time required, recovery
point, latest acceptable rollback time and the person making that decision.
Compare tenant and Device counts, a known incident, a saved attachment,
installer hashes, pending approvals and queued work before and after.

### Capture one recovery set

The [application backup](../recovery-operations.md) covers the application
database and configured artifact boundary. A whole Hub also needs Keycloak,
host secrets and signed downloads. For the reference installation, capture
all of the following at the same write boundary.

| Source | Required contents |
| --- | --- |
| `faultline-postgres-data` | Complete PostgreSQL 17 cluster including `faultline` and `faultline_identity`. The realm import file alone cannot recover users. |
| `faultline-broker-data` | All of `/app/data`, including `/app/data/artifacts`. Copying only the host directory `/var/lib/faultline/artifacts` misses these bytes. |
| `/var/lib/faultline/device-releases` | Entire bind mount including manifests, archives, installers and hidden candidate directories. Keep signing private keys on the signing machines. |
| `/etc/faultline/secrets` and `/etc/faultline/runtime.env` | Preserve database, bootstrap, session, pairing, OIDC, mail encryption and provider secrets. The renderer regenerates release-specific values and reads previous settings. |

Include any external object versions and custom configuration separately.
Keep a verified off-host backup. Reissue TLS below and keep the original
certificate available on the source. Leave the new VM's SSH keys, ownership
markers, Compose configuration and activation pointers under its own control.

**Source VM only.** Pause intake, Developer jobs, webhooks, scheduled work,
releases and user traffic. Drain or record in-flight work. Prevent automation
from restarting the source. With the approved outage underway, stop the
writers first and PostgreSQL last. These examples use Bash on Ubuntu.

```bash
(
  set -eu
  stack=(sudo docker compose --project-name faultline
    --env-file /etc/faultline/runtime.env --file /etc/faultline/compose.yml)
  "${stack[@]}" stop --timeout 120 portal broker identity
  "${stack[@]}" stop --timeout 120 postgres
  "${stack[@]}" ps --all
)
```

Confirm a clean PostgreSQL shutdown and no process writing either volume.
If shutdown was forced or failed, stop and resolve it before copying.
Never use `down -v`. A [physical PostgreSQL backup](https://www.postgresql.org/docs/17/backup-file.html)
requires the complete stopped cluster for this procedure.

### Transfer the data

On both hosts, read the PostgreSQL image from the verified Compose file.
Check that both values match the full PostgreSQL 17 tag and digest in the
staged release. Run the copy commands in the same Bash sessions.

```bash
PG_IMAGE=$(sudo awk '$1 == "image:" && $2 ~ /^postgres:17[.].*@sha256:/ {print $2}' /etc/faultline/compose.yml)
printf '%s\n' "${PG_IMAGE:?Missing pinned PostgreSQL 17 image}"
```

Use the pinned image as
a [volume copy helper](https://docs.docker.com/engine/storage/volumes/#back-up-restore-or-migrate-data-volumes)
with its entrypoint overridden. It runs `tar` without starting a database.
Set `TRANSFER` on each machine to a new, empty operator-only directory
(mode `0700`) on encrypted storage outside the installation.

**Source VM only.** The volume inspections guard against accidentally
archiving newly created empty volumes. Keep this data out of Git and logs.

```bash
(
  set -euC
  umask 077
  cd "${TRANSFER:?}"
  for volume in faultline-postgres-data faultline-broker-data; do
    sudo docker volume inspect "$volume" >/dev/null
    sudo docker run --rm --network none --user 0:0 \
      --mount "type=volume,src=$volume,dst=/transfer,readonly" \
      --entrypoint tar "${PG_IMAGE:?}" --numeric-owner -C /transfer -cpf - . \
      > "$volume.tar"
  done
  sudo tar -C / -cpf - etc/faultline/secrets etc/faultline/runtime.env \
    var/lib/faultline/device-releases > host.tar
  sha256sum faultline-postgres-data.tar faultline-broker-data.tar host.tar > SHA256SUMS
)
```

Transfer the three archives and checksum file using authenticated encrypted
transport between verified hosts. Compare the manifest against the source
via a trusted channel. Treat the archives as production credentials. Inspect
the expected paths privately and reject unexpected entries or links.

**Destination VM only.** Require a freshly staged host with empty secret
and release directories and no runtime file. Restore once, before activation.
If anything fails, keep traffic closed and investigate. Never merge a retry
into partially populated volumes.

```bash
(
  set -eu
  cd "${TRANSFER:?}"
  sha256sum --check SHA256SUMS
  sudo test ! -e /etc/faultline/runtime.env
  for dir in /etc/faultline/secrets /var/lib/faultline/device-releases; do
    sudo test -d "$dir"
    first=$(sudo find "$dir" -mindepth 1 -print -quit)
    test -z "$first"
  done
  existing=$(sudo docker volume ls --format '{{.Name}}')
  for key in postgres-data broker-data; do
    if grep -Fxq "faultline-$key" <<< "$existing"; then
      echo "Destination volume already exists. Stop and inspect." >&2
      exit 1
    fi
  done
  sudo docker pull "${PG_IMAGE:?}"
  for key in postgres-data broker-data; do
    volume="faultline-$key"
    sudo docker volume create --label com.docker.compose.project=faultline \
      --label "com.docker.compose.volume=$key" "$volume"
    sudo docker run --rm -i --network none --user 0:0 \
      --mount "type=volume,src=$volume,dst=/transfer" \
      --entrypoint tar "$PG_IMAGE" --numeric-owner -C /transfer -xpf - \
      < "$volume.tar"
  done
  sudo tar -C / --keep-old-files -xpf host.tar etc/faultline/secrets \
    etc/faultline/runtime.env var/lib/faultline/device-releases
)
```

Preserve numeric container ownership in the volumes. Check that the
restored host files map to the destination's `faultline` group by name.
Secrets and runtime configuration should be root-controlled, release
files readable by the service, and neither tree world-readable. Verify
the original secrets are present before starting. Missing generated keys
can be silently replaced and break authentication or decryption.

## Activate the destination

1. **DNS operator.** Keep source services stopped. For a move, replace
   the application A record with the destination static IP now. Remove
   stale A or AAAA answers that lead elsewhere. Check resolution from the
   VM and an external network before proceeding. Keep general traffic
   paused and permit the operator, VM and approved test clients on 443.
2. **Destination VM.** Set `RELEASE_ID` to the recorded commit and
   `CERTBOT_EMAIL` to the certificate contact. Run the TLS command in
   [First deployment](hub.md#first-deployment) once. It accepts ACME
   terms. [HTTP-01](https://letsencrypt.org/docs/challenge-types/#http-01-challenge)
   requires public port 80. The [bootstrap](../../deploy/ubuntu/lib/certificate-activation.sh)
   also requests the challenge and HTTPS name from the VM itself.
   Resolve any routing or DNS failure before continuing.
3. **Operator workstation.** Confirm HEAD still matches that release and
   run `npm run deploy:hub:production`. It stages again, renders configuration,
   starts the stack, reconciles Keycloak, then checks TLS and public routes.
   Activation may write data immediately. A failed public check can occur
   after the new release has started.

## Verify before reopening

On the destination, compare the release link and marker with
`releases/<commit>` and `faultline-runtime-v1:<commit>`. Check all four
services and the broker directly.

```bash
sudo readlink /opt/faultline/current
sudo cat /etc/faultline/runtime.active
sudo docker compose --project-name faultline \
  --env-file /etc/faultline/runtime.env --file /etc/faultline/compose.yml ps
curl -fsS -o /dev/null http://127.0.0.1:9681/health
```

Confirm the [public checks](../../scripts/deployment/production-hub-deploy.ts)
from the workstation. HTTP `/health` redirects with 308 to HTTPS. HTTPS
`/health` reports `portal-host` online. The anonymous `/api/auth/session`
reports `login` and `oidc`. Discovery under
`/identity/realms/faultline/.well-known/openid-configuration` names the
expected issuer and login redirects to its authorization endpoint.

- Test password reset, sign-in, role boundaries and **Devices**. For a
  move, compare the recorded tenant data, pending work and artifact hashes.
  Confirm existing macOS, Windows and Linux Devices reconnect with their
  original identities and receive live updates. Do not re-pair as a first fix.
- Test one controlled intake event and duplicate handling. If enabled,
  verify [Odin ingestion](../odin-ingestion.md) and a Developer station's
  local T3 connection. Keep GitHub writes in dry-run during acceptance.
- Restore intended HTTPS access, then resume paused integrations and jobs
  gradually. Watch errors, queue growth and duplicate processing. Restore
  the normal DNS TTL after stability. Keep the source fenced and retain
  recovery copies through the rollback window. Remove temporary copies
  according to the approved retention policy.

For a new Hub, [build and publish the three clients](../setup.md#3-build-the-three-installers)
as a separate release. The installer embeds `FAULTLINE_BROKER_ORIGIN`.
Changing the public name requires a separate client and callback migration,
including OIDC, mail OAuth, integrations and signed installers.

## Roll back a move

- **Before destination activation**, keep the destination inactive, revert
  DNS if changed, and restart the unchanged source stack with its original
  configuration. Verify TLS, login and data against the baseline before
  resuming writers.
- **After activation**, fence both sides and stop destination writers.
  Capture its state and check for migrations, background jobs, user changes
  and external deliveries. If writes occurred or are uncertain, reconcile
  them or approve a specific recovery point and data loss before switching.
  Never run both brokers against separate writable copies. Respect the
  [engine downgrade limits](hub.md#rollback). DNS reversal alone cannot
  transfer later writes.

Once a single authoritative copy is selected, route traffic only to that
host, repeat acceptance and record the outcome. Keep the inactive side
isolated even while resolvers still cache its address.
