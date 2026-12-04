# Off-site backup replication (opt-in overlay)

The production `backup` service writes daily encrypted dumps into the
`pgbackups` named volume — **on the same host as the database**. A host
loss takes the database and its backups together. This overlay replicates
that volume to an S3-compatible remote (AWS S3, MinIO, Backblaze B2,
Cloudflare R2, …) hourly with `rclone`, so a host fire no longer ends the
recovery story.

It is a **separate overlay file, deliberately outside the digest-pinned
production contract**: the main `docker-compose.yml` must keep rendering
only `@sha256` release images, and a mutable `rclone` tag (or a digest
TODO placeholder) would weaken that. Layer this file onto the main one
explicitly.

## What ships, and what does not

- **Ciphertext only.** Every `mindpattern-*.dump.enc` is client-side
  encrypted by the backup service (AES-256-CBC/PBKDF2 under `BACKUP_KEY`)
  and travels with its `.dump.enc.hmac` sidecar, so a restore can verify
  integrity before decrypting. This service never sees `BACKUP_KEY`.
  Therefore: **the off-site copy makes `BACKUP_KEY` custody matter more** —
  losing the host and the key together loses the journal corpus. See
  `docs/INCIDENT_RUNBOOK.md`, "BACKUP_KEY second-location custody".
- **`rclone copy`, never `sync`.** Replication can never delete from the
  remote. Local retention pruning (35 days by default) does **not**
  propagate off-site; set the remote lifecycle/retention policy yourself
  and make it match the deletion promise you give users.
- The volume is mounted **read-only**: replication cannot alter local dumps.

## Enable

Confirm that the host supports the [read-only rclone image mount](#digest-pinning).
Create the credential-bearing rclone INI as a private file. There is
no environment fallback because that would expose provider credentials through
`docker inspect`:

```bash
SECRET_DIR=/etc/mindpattern/secrets
install -d -m 0700 "$SECRET_DIR"
install -m 0600 deploy/secrets/rclone_config.example "$SECRET_DIR/rclone_config"
# Edit $SECRET_DIR/rclone_config: replace every placeholder and configure the
# exact remote named below before starting the service.
sudo bash deploy/prepare-secret-permissions.sh offsite "$SECRET_DIR/rclone_config"
```

The helper sets mode `0640` and the off-site reader GID 46005. The replica
runs as the same unprivileged filesystem owner as the backup worker so it
can read encrypted dumps in the read-only backup volume. It receives only
the rclone config. Reapply its file permissions and recreate the replica
after replacing the INI.

Add only the non-secret destination and behavior choices to the owner-only
operator env (`/etc/mindpattern/operator.env`, mode 0600):

```dotenv
# rclone destination spec; the remote must exist in the config below.
BACKUP_OFFSITE_REMOTE=s3-offsite:mindpattern/backups
# Optional: replication interval in seconds (default 3600, minimum 60).
# BACKUP_OFFSITE_INTERVAL_SECONDS=3600
```

Then layer the overlay onto the main file (the deploy/README.md `compose`
function with one extra `-f`; the offsite service has its own
`backups-offsite` profile so the existing `--profile backups` behavior is
unchanged):

```bash
docker compose \
  --env-file /etc/mindpattern/operator.env \
  --env-file "$RELEASE_ENV" \
  -f "$APP_DIR/docker-compose.yml" \
  -f "$APP_DIR/deploy/backup-offsite/docker-compose.yml" \
  --profile backups --profile backups-offsite \
  up -d backup backup-offsite
```

A copy runs immediately. The replica becomes healthy after a successful
copy, a successful remote listing, and detection of a recent backup with
both nonempty ciphertext and a sidecar of the expected size. The remote
listing accepts 44–45 bytes for a historical bare tag and 82–93 bytes for
v2 with a 1–11 digit epoch, salt and tag. These ranges allow an optional
final newline. The check uses the UTC
generation stamp in the file name, so uploading an old dump today does not
make it fresh. The default acceptable age is 26 hours
(`BACKUP_OFFSITE_MAX_AGE_SECONDS=93600`). The listing checks remote inventory.
An object of the expected size can still contain invalid data. The
authenticated restore rehearsal checks the contents. Layer this overlay
with the main file so it uses the same Compose backup volume.

**Restart policy (audit round 2 F-10).** The service defaults to
`restart: no` via `BACKUP_OFFSITE_RESTART` — the push loop keeps itself
alive in-process, so a restart policy adds nothing for it. If you do set
`BACKUP_OFFSITE_RESTART=unless-stopped` (or `always`) for the push loop,
**never combine it with `BACKUP_OFFSITE_MODE=fetch`**: fetch is a one-shot
container by design, and a restart policy would re-run it forever,
hammering the remote. The runbook's fetch path uses
`docker compose run --rm`, which carries no restart policy at all —
prefer that shape for recovery.

## Digest pinning

The worker runs the Debian shell and awk from the signed API release image.
Compose mounts only `/usr/local/bin/rclone` from the pinned upstream image.
This optional overlay requires Docker Engine 28 or later with the containerd
image store and Docker Compose 2.35 or later. On an existing host, inspect
`docker info --format '{{json .DriverStatus}}'` for
`io.containerd.snapshotter.v1` before enabling the overlay. Compose retrieves
the donor for the worker's architecture. [Docker image mount requirements](https://docs.docker.com/engine/storage/image-mounts/)

The donor digest `rclone/rclone:beta@sha256:72b04b2794ce…d406` provides
the static rclone `v1.77.0-beta.10869.2884f218a` binary built with Go 1.27.4.
The drift check tracks changes to the upstream tag. Review and retest each replacement
before updating the tag and digest together.

```bash
docker buildx imagetools inspect rclone/rclone:<new-tag>
# Update the image mount source in deploy/backup-offsite/docker-compose.yml.
bash ../monitoring/verify.sh --production
```

`deploy/monitoring/verify.sh --production` fails this file on any mutable
image reference, and CI's `monitoring-verify` job
(`.github/workflows/ci.yml`) runs that assertion on every push.

## Recovery when the HOST is gone

Follow [the host-loss runbook](../../docs/INCIDENT_RUNBOOK.md#off-site-replication).
Use a fresh replacement database and recover the backup key separately.
Stage the authenticated restore in quarantine. Recover the independent
audit and object evidence, reconcile post-snapshot erasures, and run approval
before starting the API.

## Rehearse

An off-site copy that has never been restored from is a hypothesis, not a
backup. Quarterly, run the fetch → verify → decrypt → restore sequence from
the **remote** copy into a scratch Postgres (mirroring
`backend/scripts/rehearse_restore.sh --remote`), and confirm during it that the
second `BACKUP_KEY` location can actually produce the key. This rehearsal
requires no live source database.

## Monitor the remote copy

Run the host publisher on a schedule, for example every five minutes. Pass
the same Compose options and files used for the replica:

```bash
sh deploy/monitoring/check-offsite-backup-freshness.sh \
  --env-file "$OPERATOR_ENV" --env-file "$RELEASE_ENV" \
  -f docker-compose.yml -f deploy/backup-offsite/docker-compose.yml
```

The command exits nonzero when the replica can't confirm a fresh remote
generation. It publishes remote generation and probe timestamps,
copy/listing status, and failure signal to the node exporter's textfile
directory. Enable the [host scrape and off-site alert](../monitoring/README.md#off-site-backup-freshness)
and verify an alert receipt with a synthetic failed or stale copy.
