#!/bin/sh
# Check the newest encrypted dump and its HMAC sidecar in the supplied directory or the Compose
# backup volume. Exit 0 for a fresh pair, 1 for a stale or incomplete pair, and 2 for
# configuration errors. Match BACKUP_MAX_AGE_HOURS to the alert threshold. Set
# BACKUP_TEXTFILE_DIR to publish a heartbeat on success.
set -eu

SCRIPT_DIR=$(cd "$(dirname "$0")" && pwd -P)

max_age_h=${BACKUP_MAX_AGE_HOURS:-26}
case "$max_age_h" in
  ''|*[!0-9]*)
    echo "check-backup-freshness: BACKUP_MAX_AGE_HOURS must be a positive whole number (got '$max_age_h')" >&2
    exit 2
    ;;
esac
[ "$max_age_h" -ge 1 ] || {
  echo "check-backup-freshness: BACKUP_MAX_AGE_HOURS must be at least 1" >&2
  exit 2
}
max_age_min=$((max_age_h * 60))

dir=${1:-${BACKUP_DIR:-}}
if [ -z "$dir" ]; then
  if command -v docker >/dev/null 2>&1; then
    project=${MINDPATTERN_COMPOSE_PROJECT:-mindpattern}
    dir=$(docker volume inspect --format '{{.Mountpoint}}' "${project}_pgbackups" 2>/dev/null) || dir=""
  fi
fi
if [ -z "$dir" ] || [ ! -d "$dir" ]; then
  echo "check-backup-freshness: backups directory not found (pass it as \$1, set BACKUP_DIR, or run where 'docker volume inspect ${MINDPATTERN_COMPOSE_PROJECT:-mindpattern}_pgbackups' works)" >&2
  exit 2
fi

newest=
for dump in "$dir"/mindpattern-*.dump.enc; do
  [ -f "$dump" ] || continue
  if [ -z "$newest" ] || find "$dump" -newer "$newest" -print | grep -q .; then
    newest=$dump
  fi
done
if [ -z "$newest" ]; then
  echo "check-backup-freshness: STALE — no mindpattern-*.dump.enc in $dir (has the backups profile ever run?)" >&2
  exit 1
fi

# Check for nonempty ciphertext and a well-formed HMAC sidecar before reporting freshness.
if ! sh "$SCRIPT_DIR/check-backup-pair.sh" "$newest"; then
  echo "check-backup-freshness: STALE — newest dump $(basename "$newest") requires nonempty ciphertext and a well-formed .hmac sidecar" >&2
  exit 1
fi

# Use minute resolution for the freshness boundary on both BSD and GNU find.
if find "$newest" -mmin "-$max_age_min" 2>/dev/null | grep -q .; then
  echo "check-backup-freshness: OK — newest dump $(basename "$newest") has its sidecar and is younger than ${max_age_h}h ($dir)"
  if [ -n "${BACKUP_TEXTFILE_DIR:-}" ]; then
    if ! "$SCRIPT_DIR/backup-heartbeat.sh" "$newest"; then
      # Report a heartbeat write failure separately from the archive freshness result.
      echo "check-backup-freshness: warning — backup-heartbeat.sh failed for BACKUP_TEXTFILE_DIR=$BACKUP_TEXTFILE_DIR" >&2
    fi
  fi
  exit 0
fi

echo "check-backup-freshness: STALE — newest dump $(basename "$newest") is older than ${max_age_h}h ($dir)" >&2
exit 1
