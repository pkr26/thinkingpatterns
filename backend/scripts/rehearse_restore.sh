#!/usr/bin/env bash
# Backup RESTORE rehearsal (2026-09-17).
#
# The compose backup service writes encrypted pg_dump -Fc archives; the
# README says "rehearse pg_restore before you need it" — this script IS
# the rehearsal. It restores the newest dump into a THROWAWAY postgres
# container, asserts the expected schema is usable, reports the restored
# snapshot's row counts beside the live database, decrypts nothing to the
# HOST (it validates the backup KEY works by restoring an ENCRYPTED dump),
# and tears everything down. A backup is necessarily older than the live
# database after ordinary writes, so count differences are evidence of its
# recovery point — not a false "restore failed" verdict.
#
# Usage:
#   bash backend/scripts/rehearse_restore.sh [--env-file FILE]... [--dev] [--remote]
#
# `--env-file` is repeatable and is passed directly to `docker compose` — the
# script never sources an env artifact.  A production rehearsal can therefore
# safely combine an owner-only secrets file and the public release image-ref
# fragment.  `--dev` explicitly adds docker-compose.dev.yml for a local
# source-built stack.  Without it, the production compose contract is used.
#
# `--remote` rehearses the runbook's "Recovery when the HOST is gone" steps
# instead of the local volume: the off-site ciphertext is FETCHED through the
# backup-offsite overlay's one-shot mode into a throwaway Docker volume
# (mounted at /restore, the container-side path of the documented commands),
# then authenticated, decrypted, and restored from there.  The
# BACKUP_OFFSITE_REMOTE / BACKUP_OFFSITE_RCLONE_CONFIG values must reach
# compose via one of the passed --env-file arguments (they are never read by
# this script itself).
#
# Needs Docker. Only a local rehearsal compares counts against the live `db`.
# Crypto tooling comes from the checked-in backup image; this rehearsal never
# installs packages at runtime.
set -euo pipefail

SCRIPT_DIR=$(cd "$(dirname "$0")" && pwd -P)
REPO_ROOT=$(cd "$SCRIPT_DIR/../.." && pwd -P)
CALLER_DIR=$(pwd -P)
COMPOSE=(docker compose -f "$REPO_ROOT/docker-compose.yml")
REMOTE_MODE=0
QUARANTINE=0
DEV_MODE=0
FETCH_VOLUME=""
ENV_FILES=()

usage() {
  cat >&2 <<'EOF'
usage: bash backend/scripts/rehearse_restore.sh [--env-file FILE]... [--dev] [--remote] [--quarantine]

Pass each Compose env file explicitly; files are forwarded as arguments and
are never sourced by this script. For production, pass the owner-only secrets
file first and the validated release image-ref asset second. Use --dev only
for a stack started with docker-compose.dev.yml. Use --remote to rehearse the
off-site (host-gone) recovery: fetch from the BACKUP_OFFSITE remote via the
overlay's one-shot mode, then verify/decrypt/restore through the /restore
container path without accessing the source database. Add --quarantine only
on the replacement host, with the empty Compose target database running and
the API stopped. The restore stays quarantined until recovery approval.
EOF
  exit 64
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --env-file)
      [ "$#" -ge 2 ] || usage
      env_file=$2
      case "$env_file" in
        /*) ;;
        *) env_file="$CALLER_DIR/$env_file" ;;
      esac
      [ -f "$env_file" ] || {
        echo "compose env file does not exist: $env_file" >&2
        exit 66
      }
      ENV_FILES+=("$env_file")
      COMPOSE+=(--env-file "$env_file")
      shift 2
      ;;
    --dev)
      COMPOSE+=(-f "$REPO_ROOT/docker-compose.dev.yml")
      DEV_MODE=1
      shift
      ;;
    --remote)
      REMOTE_MODE=1
      shift
      ;;
    --quarantine)
      QUARANTINE=1
      shift
      ;;
    --help|-h)
      usage
      ;;
    *)
      echo "unknown option: $1" >&2
      usage
      ;;
  esac
done

if [ "$DEV_MODE" = 0 ]; then
  if [ "${#ENV_FILES[@]}" -ne 2 ]; then
    echo 'production recovery requires the operator env and the signed release env' >&2
    exit 64
  fi
  release_env=${ENV_FILES[1]}
  release_file=${release_env##*/}
  if ! [[ "$release_file" =~ ^mindpattern-release-(v[0-9][a-zA-Z0-9._-]*)\.env$ ]]; then
    echo 'invalid release environment filename' >&2
    exit 65
  fi
  tag=${BASH_REMATCH[1]}
  # Use the installer verification and Compose precedence, including helper services.
  "$REPO_ROOT/deploy/release.sh" compose "${FATHOM_RELEASE_REPOSITORY:-pkr26/thinkingpatterns}" "$tag" "$(dirname "$release_env")" "${ENV_FILES[0]}" config --quiet
  unset MINDPATTERN_API_IMAGE MINDPATTERN_BACKUP_IMAGE MINDPATTERN_DB_IMAGE
fi

# Clean up only the container and volume IDs returned by Docker for this run.
cleanup() {
  local status=$?
  if [ -n "${RESTORE_CONTAINER:-}" ]; then
    # The PostgreSQL image stores the restored plaintext in an anonymous volume.
    docker rm --force --volumes "$RESTORE_CONTAINER" >/dev/null || status=1
  fi
  if [ -n "${FETCH_VOLUME:-}" ]; then
    docker volume rm "$FETCH_VOLUME" >/dev/null || status=1
  fi
  exit "$status"
}
trap cleanup EXIT

cd "$REPO_ROOT"

# Resolve the same database image Compose uses before fetching or decrypting
# a backup. Quarantine restores use the already-running Compose database.
if [ "$QUARANTINE" = 0 ]; then
  POSTGRES_IMAGE=$("${COMPOSE[@]}" config --images db)
  if [ -z "$POSTGRES_IMAGE" ] || [[ "$POSTGRES_IMAGE" =~ [[:space:]] ]] ||
    { [ "$DEV_MODE" = 0 ] && [[ ! "$POSTGRES_IMAGE" =~ @sha256:[a-f0-9]{64}$ ]]; }; then
    echo 'Compose must resolve exactly one database image, pinned by digest for production' >&2
    exit 1
  fi
fi

# Where the newest backup lives INSIDE the backup-service container, plus the
# extra `compose run` flags that make that true. Local mode: the compose
# pgbackups volume, already mounted at /backups (no extra flags). Remote
# mode: the fetched scratch volume mounted at /restore — the runbook's
# container-side path, deliberately not the host path (that confusion is the
# exact class of bug the remote rehearsal exists to catch).
SRC_DIR=/backups
BACKUP_RUN_ARGS=(--no-deps)

if [ "$REMOTE_MODE" = 1 ]; then
  echo "==> REMOTE rehearsal: fetching the newest ciphertext from the off-site store"
  FETCH_VOLUME=$(docker volume create)
  [ -n "$FETCH_VOLUME" ] || { echo 'Docker did not report a scratch volume name' >&2; exit 1; }
  # Initialize with the backup image's /backups ownership. The off-site
  # reader and backup worker use the same unprivileged account, so both can
  # use the scratch volume without relaxing any host directory permissions.
  "${COMPOSE[@]}" --profile backups run --rm --no-deps -T \
    -v "$FETCH_VOLUME":/backups --entrypoint sh backup -ceu 'test -w /backups'
  "${COMPOSE[@]}" -f "$REPO_ROOT/deploy/backup-offsite/docker-compose.yml" \
    --profile backups-offsite run --rm --no-deps -T \
    -v "$FETCH_VOLUME":/restore \
    -e BACKUP_OFFSITE_MODE=fetch -e BACKUP_FETCH_DIR=/restore backup-offsite \
    || {
      echo "off-site fetch failed — are BACKUP_OFFSITE_REMOTE / BACKUP_OFFSITE_RCLONE_CONFIG present in a passed --env-file?" >&2
      exit 1
    }
  SRC_DIR=/restore
  BACKUP_RUN_ARGS+=(-v "$FETCH_VOLUME":/restore)
fi

echo "==> locating the newest authenticated backup in the compose volume"
NEWEST=$("${COMPOSE[@]}" --profile backups run --rm -T "${BACKUP_RUN_ARGS[@]}" \
  --entrypoint sh backup -ceu '
  LC_ALL=C; export LC_ALL
  newest=""
  for f in "$1"/mindpattern-*.dump.enc; do
    if test -s "$f" && test -s "$f.hmac"; then newest=$f; fi
  done
  printf "%s" "$newest"
' sh "$SRC_DIR")
[ -n "$NEWEST" ] || { echo "no authenticated mindpattern-*.dump.enc + .hmac found in compose backup volume" >&2; exit 1; }
FILE=$(basename "$NEWEST")
echo "==> newest backup: $FILE"

if [ "$QUARANTINE" = 1 ]; then
  case "$FILE" in
    mindpattern-[0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9]T[0-9][0-9][0-9][0-9][0-9][0-9]Z.dump.enc) ;;
    *) echo "refusing unrecognized backup filename" >&2; exit 1 ;;
  esac
  running_services=$("${COMPOSE[@]}" --profile backups ps --status running -q api backup)
  if [ -n "$running_services" ]; then
    echo 'stop the API and backup worker before placing the replacement database in quarantine' >&2
    exit 1
  fi
  archive_identity=$("${COMPOSE[@]}" --profile backups run --rm -T "${BACKUP_RUN_ARGS[@]}" \
    -e FILE="$FILE" -e SRC_DIR="$SRC_DIR" --entrypoint sh backup -ceu \
    'mindpattern-backup-mac identify "$SRC_DIR/$FILE"')
  if ! [[ "$archive_identity" =~ ^([a-f0-9]{64})[[:space:]]([0-9]{1,11})$ ]]; then
    echo 'could not obtain the recovery archive identity' >&2
    exit 1
  fi
  archive_sha256=${BASH_REMATCH[1]}
  snapshot_started=${BASH_REMATCH[2]}
  # Install restricted logins before the quarantine table grants access.
  "${COMPOSE[@]}" run --rm -T --no-deps db-roles
  target_sql() {
    "${COMPOSE[@]}" exec -T db sh -ceu \
      'exec psql -X -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB" "$@"' sh "$@"
  }
  target_sql -v "snapshot_started=$snapshot_started" -v "archive_name=$FILE" -v "archive_sha256=$archive_sha256" \
    < "$REPO_ROOT/backup/recovery_stage.sql"
  "${COMPOSE[@]}" --profile backups run --rm -T "${BACKUP_RUN_ARGS[@]}" \
    -e FILE="$FILE" -e SRC_DIR="$SRC_DIR" -e BACKUP_EXPECTED_SHA256="$archive_sha256" \
    --entrypoint sh backup -ceu 'mindpattern-backup-mac decrypt "$SRC_DIR/$FILE"' \
    | "${COMPOSE[@]}" exec -T db sh -ceu \
      'exec pg_restore -U "$POSTGRES_USER" -d "$POSTGRES_DB" --role=mindpattern_migrator --no-owner --no-privileges --single-transaction --exit-on-error'
  target_sql <<'SQL'
UPDATE mindpattern_recovery.quarantine SET restored_at = clock_timestamp() WHERE id = 1
RETURNING archive_name, archive_sha256, quarantined_at, restored_at;
SQL
  echo 'Restore staged in quarantine. Apply the offline migration and workload grants, then reconcile and approve the recovery evidence before starting the API.'
  echo '  compose run --rm --no-deps migrate python provision_db_roles.py migrate-recovery'
  exit 0
fi

echo "==> authenticating then decrypting $FILE (to /dev/null in backup image)"
"${COMPOSE[@]}" --profile backups run --rm -T "${BACKUP_RUN_ARGS[@]}" \
  -e FILE="$FILE" -e SRC_DIR="$SRC_DIR" --entrypoint sh backup -ceu '
    mindpattern-backup-mac decrypt "$SRC_DIR/$FILE" > /dev/null
  ' || { echo "DECRYPTION FAILED — is the backup service key mounted correctly?" >&2; exit 1; }

echo "==> proving the authentication tag rejects ciphertext tampering"
"${COMPOSE[@]}" --profile backups run --rm -T "${BACKUP_RUN_ARGS[@]}" \
  -e FILE="$FILE" -e SRC_DIR="$SRC_DIR" --entrypoint sh backup -ceu '
    TAMPER_DIR=$(mktemp -d "$SRC_DIR/.rehearse-tamper.XXXXXX")
    trap "rm -rf \"$TAMPER_DIR\"" EXIT
    cp "$SRC_DIR/$FILE" "$TAMPER_DIR/tampered.dump.enc"
    cp "$SRC_DIR/$FILE.hmac" "$TAMPER_DIR/tampered.dump.enc.hmac"
    printf x >> "$TAMPER_DIR/tampered.dump.enc"
    if mindpattern-backup-mac verify "$TAMPER_DIR/tampered.dump.enc"; then
      echo "tampered backup unexpectedly verified" >&2
      exit 1
    fi
  '

# Throwaway restore target: same image as the Compose server, no
# published port, removed by the EXIT trap above.
RESTORE_CONTAINER=$(docker run --rm -d --network none \
  -e POSTGRES_HOST_AUTH_METHOD=trust \
  "$POSTGRES_IMAGE" -c "listen_addresses=")
[ -n "$RESTORE_CONTAINER" ] || { echo 'Docker did not report a scratch container ID' >&2; exit 1; }
ready=0
attempt=1
while [ "$attempt" -le 60 ]; do
  if docker exec "$RESTORE_CONTAINER" sh -ceu 'test "$(cat /proc/1/comm)" = postgres && pg_isready -h /var/run/postgresql -U postgres' >/dev/null 2>&1; then
    ready=1
    break
  fi
  sleep 0.5
  attempt=$((attempt + 1))
done
if [ "$ready" -ne 1 ]; then
  echo "throwaway Postgres did not become ready within 30 seconds; recent logs follow" >&2
  docker logs "$RESTORE_CONTAINER" >&2 || true
  exit 1
fi

# Verify and decrypt inside the checked-in backup image, then pipe straight
# into pg_restore in the throwaway database (decrypted bytes never touch the
# host disk). Verify MUST precede EVERY decrypt operation. -iter is pinned to
# the compose backup service's encryptor — the counts must match exactly or
# decryption fails closed.
"${COMPOSE[@]}" --profile backups run --rm -T "${BACKUP_RUN_ARGS[@]}" \
  -e FILE="$FILE" -e SRC_DIR="$SRC_DIR" --entrypoint sh backup -ceu '
    mindpattern-backup-mac decrypt "$SRC_DIR/$FILE"
  ' | docker exec -i "$RESTORE_CONTAINER" pg_restore -U postgres -d postgres --no-owner --no-privileges --exit-on-error >/dev/null

echo "==> asserting the restored schema and reporting snapshot row counts"
# A count of arbitrary public tables is not a useful schema proof: extensions
# or unrelated application tables could satisfy it while an essential data
# table is absent. Check the actual application contract and require a
# stamped migration version before treating pg_restore as successful.
for t in users entries insights access_log alembic_version; do
  PRESENT=$(docker exec "$RESTORE_CONTAINER" psql -U postgres -tAc \
    "select to_regclass('public.$t')")
  [ "$PRESENT" = "$t" ] || {
    echo "restored DB is missing required table $t — restore incomplete" >&2
    exit 1
  }
done
RESTORED_VERSION=$(docker exec "$RESTORE_CONTAINER" psql -U postgres -tAc \
  "select version_num from alembic_version limit 1")
[ -n "$RESTORED_VERSION" ] || {
  echo "restored DB has no Alembic version — restore incomplete" >&2
  exit 1
}
echo "    alembic_version: $RESTORED_VERSION"

# Live counts come from the compose `db` service with the role the
# compose file defines (POSTGRES_USER=mindpattern; there is no `postgres`
# role and no mindpattern-db-1 container name to fall back on). Unreadable
# live counts are a script failure, not a SKIP.  The values are deliberately
# informational: a daily dump can be perfectly restorable while current
# production already contains later writes.
for t in users entries insights access_log; do
  RESTORED=$(docker exec "$RESTORE_CONTAINER" psql -U postgres -tAc "select count(*) from $t")
  if [ "$REMOTE_MODE" = 1 ]; then
    echo "    $t: restored=$RESTORED"
  else
    LIVE=$("${COMPOSE[@]}" exec -T db sh -ceu \
      'exec psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -tAc "$1"' sh "select count(*) from $t")
    echo "    $t: live=$LIVE restored=$RESTORED"
  fi
done
if [ "$REMOTE_MODE" = 1 ]; then
  echo "==> REMOTE RESTORE REHEARSAL PASSED (off-site ciphertext fetched into a private volume, authenticated, and restored into a stamped, usable schema)"
else
  echo "==> RESTORE REHEARSAL PASSED (authenticated archive restored into a stamped, usable schema)"
fi
