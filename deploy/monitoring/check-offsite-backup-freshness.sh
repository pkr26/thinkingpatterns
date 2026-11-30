#!/bin/sh
# Run on the host from the checkout. Arguments are Docker Compose options.
set -eu

textfile_dir=${BACKUP_TEXTFILE_DIR:-/var/lib/node_exporter/textfile_collector}
mkdir -p "$textfile_dir"
tmp=$(mktemp "$textfile_dir/.mindpattern_offsite_backup.XXXXXX")
trap 'rm -f "$tmp"' EXIT

status=0
if ! docker compose "$@" --profile backups-offsite exec -T backup-offsite \
    cat /tmp/mindpattern_offsite_backup.prom > "$tmp" ||
    ! grep -Eq '^mindpattern_offsite_backup_probe_ok [01]$' "$tmp"; then
  printf 'mindpattern_offsite_backup_probe_ok 0\n' > "$tmp"
  status=1
elif ! docker compose "$@" --profile backups-offsite exec -T backup-offsite \
    sh /usr/local/bin/check-backup-freshness --health; then
  status=1
fi

chmod 0644 "$tmp"
mv -f "$tmp" "$textfile_dir/mindpattern_offsite_backup.prom"
exit "$status"
