# Faultline backup, restore, and routine outage runbook

This runbook covers the pilot's operational backup, restore, migration
rollback, and routine broker-outage procedures. It does not define or imply a
recovery-point objective, recovery-time objective, geographic topology, or
data-residency commitment. Those decisions remain intentionally deferred
until before a production commitment to a paying tenant.

## Safety boundary

- These commands operate only in `NODE_ENV=production`.
- They require PostgreSQL and refuse compatibility/file state.
- Configure exactly one of `DATABASE_URL` or `DATABASE_URL_FILE`.
- PostgreSQL 17 deployments require compatible PostgreSQL 17 client tools
  (`pg_dump`, `pg_restore`, and `psql`) on the operator host.
- The configured database connection remains local to the process. It is
  passed to PostgreSQL tools through their environment and never written to
  the manifest or command arguments.
- Backup and restore use Faultline's all-tenant RLS scope with the existing
  non-superuser application credential. Do not substitute a superuser
  credential.
- Stop every broker process before restore. Keep monitors and developer
  stations disconnected until the restored broker has passed health and
  tenant-state checks.
- Use a backup destination and rollback destination dedicated to Faultline.
  The tools refuse existing output paths and never overwrite a prior backup.
- For local artifact storage, the operator must supply the exact configured
  artifact root during restore. The tool refuses filesystem roots, immediate
  children of a filesystem root, sources inside the artifact root, and
  rollback outputs inside the artifact root or source backup.

## Coordinated backup

PostgreSQL supplies a transactionally consistent database dump. A local
artifact directory is a separate filesystem boundary, so stop the broker
before a coordinated database-plus-artifact backup. This prevents artifact
metadata or bytes from changing between the two captures.

With the production environment already loaded:

```text
npm run backup -- --output /srv/faultline-backups/2026-07-24T120000Z
```

Successful local-storage output contains:

- `manifest.json`, a secret-free schema-v2 manifest;
- `database.dump`, a PostgreSQL custom-format all-tenant dump; and
- `artifacts.tgz`, a link-free, traversal-safe local artifact archive.

Every local payload carries its byte length and SHA-256 digest in the
manifest. The output directory appears only after all payloads and the
manifest are complete. A failed or interrupted backup removes its generated
partial directory. Reusing the output path fails.

When `FAULTLINE_OBJECT_BUCKET` selects external versioned object storage, the
backup contains the database dump and a one-way hash of the selected storage
boundary. Object bytes are not copied into the local backup. The operator must
retain the corresponding object-store version/backup under that provider's
policy.

## Restore

1. Stop every broker process.
2. Confirm the production environment selects the intended PostgreSQL
   database and artifact storage.
3. Choose a new, non-existing Faultline rollback-output directory.
4. Run restore with the exact database name and, for local storage, exact
   artifact root:

```text
npm run restore -- \
  --from /srv/faultline-backups/2026-07-24T120000Z \
  --rollback-output /srv/faultline-backups/pre-restore-2026-07-24T130000Z \
  --expected-database faultline \
  --expected-artifact-root /var/lib/faultline/artifacts \
  --confirm-restoration-overwrites-existing-state
```

PowerShell uses the same arguments on one line or with PowerShell's normal
line-continuation syntax.

Before any target mutation, restore:

- parses the fixed schema-v2 manifest and rejects unknown fields or files;
- verifies every payload's name, length, and SHA-256 digest;
- verifies database identity, artifact mode, object-store boundary, and local
  artifact-root confirmation; and
- creates a complete immutable backup of the current database and selected
  artifact boundary at `--rollback-output`.

PostgreSQL restore runs in one transaction. Local artifacts extract into a
generated sibling directory only after archive validation and then swap into
place. The mandatory structural health check verifies the restored Faultline
schema. If any post-mutation step fails, the tool restores the retained
database dump and prior artifact tree automatically.

An orchestrated environment may add:

```text
--health-url https://faultline.example/health
```

The URL must be HTTPS, except that loopback HTTP is allowed for local
verification. The response must report the Faultline broker online. A failed
probe triggers the same automatic rollback. The health endpoint must belong
to the broker instance managed as part of that restore procedure; never probe
an unrelated load-balancer target.

Keep the rollback backup after success until the operator has started exactly
one broker and verified `/health`, tenant configuration, queued work,
incidents, approvals, identity access, and representative artifact retrieval.
Then reconnect agents.

## Migration failure

Broker schema initialization runs under its migration advisory lock and one
database transaction. A failed migration must leave no partial new migration
objects. Stop rollout, retain the failing logs without credentials, keep
agents disconnected, and restore the last pre-migration backup when the prior
binary cannot continue against the unchanged schema.

The disposable recovery drill injects a schema conflict and verifies that the
migration transaction rolls back while the pre-existing object remains.

## Routine broker outage

- Monitors retain desired state and buffer stable event delivery IDs locally.
  They remove buffered events only after broker acknowledgement.
- Developer stations continue an already leased investigation only while its
  lease remains valid. A short outage does not create a second claim or engine
  run. If the outage outlives the lease, the station aborts before publication.
- Commands are durable and idempotent. An abandoned lease is reclaimed after
  broker restart and the same command ID is delivered again with an
  incremented attempt; command creation with the same idempotency key does not
  create another command.
- Configuration reconnect uses the latest desired-state revision. Superseded
  configuration revisions are not replayed as separate queued commands.

Run the live proofs:

```text
npm run test:integration:agent
npm run test:integration:developer
npm run test:integration:monitor
npx vitest run services/developer-agent/src/worker-outage.test.ts
```

## Disposable recovery drill

```text
npm run test:docker:recovery
```

The drill creates only validated, randomly suffixed
`faultline-recovery-*` containers, volumes, network, and image. It proves real
PostgreSQL 17 backup/restore, forced-RLS coverage, representative durable
tenant state, broker restart, artifact bytes and metadata, failed-health
rollback, transactional migration rollback, and preservation of an unrelated
database. Its `finally` path removes each exact resource, and the harness
fails if any matching resource remains.
