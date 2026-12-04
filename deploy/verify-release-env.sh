#!/usr/bin/env bash
# Validate the public release-image fragment without sourcing it.  It is
# intentionally limited to the release image variables so an operator cannot
# accidentally treat a downloaded release asset as executable shell input.
set -euo pipefail

usage() {
  echo "usage: $0 path/to/mindpattern-release-vX.Y.Z.env" >&2
  exit 64
}

[ "$#" -eq 1 ] || usage
env_file=$1
[ -f "$env_file" ] || {
  echo "release env file does not exist: $env_file" >&2
  exit 66
}

api_image=""
backup_image=""
db_image=""
# Every slash-delimited repository segment starts and ends with an
# alphanumeric. This excludes dot-path segments and empty segments.
image_pattern='^ghcr\.io/[a-z0-9]+([._-][a-z0-9]+)*(/[a-z0-9]+([._-][a-z0-9]+)*)*@sha256:[a-f0-9]{64}$'
while IFS= read -r line || [ -n "$line" ]; do
  case "$line" in
    ''|'#'*) continue ;;
    MINDPATTERN_API_IMAGE=*) name=api_image ;;
    MINDPATTERN_BACKUP_IMAGE=*) name=backup_image ;;
    MINDPATTERN_DB_IMAGE=*) name=db_image ;;
    *)
      echo "release env contains an unexpected line; it may only carry image references" >&2
      exit 65
      ;;
  esac
  key=${line%%=*}
  image_ref=${line#*=}
  if [ -n "${!name}" ]; then
    echo "release env repeats $key" >&2
    exit 65
  fi
  if [[ ! "$image_ref" =~ $image_pattern ]]; then
    echo "$key must be a lowercase ghcr.io image manifest digest (…@sha256:<64 lowercase hex>, without dot-path segments)" >&2
    exit 65
  fi
  printf -v "$name" '%s' "$image_ref"
done < "$env_file"

if [ -z "$api_image" ] || [ -z "$backup_image" ] || [ -z "$db_image" ]; then
  echo 'release env must contain MINDPATTERN_API_IMAGE, MINDPATTERN_BACKUP_IMAGE, and MINDPATTERN_DB_IMAGE' >&2
  exit 65
fi

printf 'validated immutable release image references:\n  API: %s\n  backup: %s\n  database: %s\n' \
  "$api_image" "$backup_image" "$db_image"
