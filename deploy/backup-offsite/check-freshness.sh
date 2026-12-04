#!/bin/sh
# Run inside the replication worker. The read-only listing does not require BACKUP_KEY.
set -eu

report=${BACKUP_OFFSITE_REPORT:-/tmp/mindpattern_offsite_backup.prom}
max_age=${BACKUP_OFFSITE_MAX_AGE_SECONDS:-93600}
interval=${BACKUP_OFFSITE_INTERVAL_SECONDS:-3600}

positive_seconds() {
  case "$1" in
    ''|0|0*|*[!0-9]*) return 1 ;;
  esac
  [ "${#1}" -le 8 ]
}

if ! positive_seconds "$max_age" || ! positive_seconds "$interval"; then
  echo 'backup-offsite: maximum age and replication interval must be positive seconds' >&2
  exit 1
fi

if [ "${1:-}" = --health ]; then
  [ -s "$report" ] || exit 1
  now=$(date -u +%s)
  awk -v now="$now" -v max_age="$max_age" -v limit="$((interval * 2 + 120))" '
    $1 == "mindpattern_offsite_backup_probe_timestamp_seconds" { checked = $2 }
    $1 == "mindpattern_offsite_backup_timestamp_seconds" { backup = $2 }
    $1 == "mindpattern_offsite_backup_probe_ok" { ok = $2 }
    END { exit !(ok == 1 && checked <= now && now - checked <= limit &&
      backup > 0 && backup <= now && now - backup <= max_age) }
  ' "$report"
  exit
fi

copy_ok=${1:-1}
case "$copy_ok" in 0|1) ;; *) exit 64 ;; esac

backup=0
listing_ok=0
if listing=$(rclone lsf "$BACKUP_OFFSITE_REMOTE" --files-only --max-depth 1 \
     --format sp --separator '|' --contimeout 10s --timeout 30s --retries 1 \
     --low-level-retries 1 2>/dev/null); then
  listing_ok=1
  newest=$(printf '%s\n' "$listing" | LC_ALL=C awk -F '|' '
    NF == 2 && $1 ~ /^[0-9]+$/ && $1 > 0 && $2 ~ /^mindpattern-[0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9]T[0-9][0-9][0-9][0-9][0-9][0-9]Z\.dump\.enc(\.hmac)?$/ {
      if ($2 ~ /\.hmac$/) {
        # A legacy tag is 44 bytes. v2 adds its version, 1-11 epoch digits,
        # 32 hex digits of salt and three spaces. Either may end in one LF.
        if ($1 == 44 || $1 == 45 || ($1 >= 82 && $1 <= 93))
          tags[substr($2, 1, length($2)-5)] = 1
      } else {
        dumps[$2] = 1
      }
    }
    END {
      for (name in dumps) if (tags[name] && name > newest) newest = name
      if (newest) print substr(newest, 13, 4) "-" substr(newest, 17, 2) "-" substr(newest, 19, 2) " " \
        substr(newest, 22, 2) ":" substr(newest, 24, 2) ":" substr(newest, 26, 2)
    }
  ')
  if [ -n "$newest" ]; then
    backup=$(date -u -d "$newest" +%s 2>/dev/null) ||
      backup=$(date -j -u -f '%Y-%m-%d %H:%M:%S' "$newest" +%s 2>/dev/null) || backup=0
  fi
fi

now=$(date -u +%s)
probe_ok=0
if [ "$listing_ok" -eq 1 ] && [ "$copy_ok" -eq 1 ] && [ "$backup" -gt 0 ] &&
   [ "$backup" -le "$now" ] && [ "$((now - backup))" -le "$max_age" ]; then
  probe_ok=1
fi

tmp=$(mktemp "${report}.XXXXXX")
trap 'rm -f "$tmp"' EXIT
{
  printf 'mindpattern_offsite_backup_timestamp_seconds %s\n' "$backup"
  printf 'mindpattern_offsite_backup_probe_timestamp_seconds %s\n' "$now"
  printf 'mindpattern_offsite_backup_listing_ok %s\n' "$listing_ok"
  printf 'mindpattern_offsite_backup_copy_ok %s\n' "$copy_ok"
  printf 'mindpattern_offsite_backup_probe_ok %s\n' "$probe_ok"
  printf 'mindpattern_offsite_backup_max_age_seconds %s\n' "$max_age"
  printf 'mindpattern_offsite_backup_probe_max_gap_seconds %s\n' "$((interval * 2 + 120))"
} > "$tmp"
mv -f "$tmp" "$report"

if [ "$probe_ok" -ne 1 ]; then
  echo "backup-offsite: recovery copy unavailable or stale (copy=$copy_ok listing=$listing_ok snapshot_epoch=$backup)" >&2
  exit 1
fi
