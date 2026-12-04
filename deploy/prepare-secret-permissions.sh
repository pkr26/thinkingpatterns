#!/usr/bin/env bash
set -euo pipefail

if [[ $# -ne 2 ]]; then
  echo 'usage: prepare-secret-permissions.sh {application|prometheus|alertmanager|grafana|offsite} PATH' >&2
  exit 2
fi

# Local Compose bind mounts preserve numeric host IDs. For a rootless daemon
# the operator can supply the offset from its uid/gid namespace mapping.
offset=${MINDPATTERN_HOST_SECRET_GID_OFFSET:-0}
if [[ ! $offset =~ ^(0|[1-9][0-9]{0,9})$ ]] || ((offset > 4294921286)); then
  echo 'MINDPATTERN_HOST_SECRET_GID_OFFSET must fit a Linux GID after adding the reader group' >&2
  exit 2
fi

require_file() {
  if [[ ! -f $1 || -L $1 ]]; then
    printf 'expected a regular credential file: %s\n' "$1" >&2
    exit 1
  fi
}

grant_read() {
  local group=$1 file
  shift
  for file; do
    chmod -- 0600 "$file"
    chgrp -- "$((group + offset))" "$file"
    chmod -- 0640 "$file"
  done
}

secret_path=$2
case $1 in
  application)
    if [[ ! -d $secret_path || -L $secret_path ]]; then
      printf 'expected a private credential directory: %s\n' "$secret_path" >&2
      exit 1
    fi
    api_files=("$secret_path"/{token_secret,auth_token_secret,totp_wrap_secret,pairing_secret,decoy_secret,audit_mac_secret,audit_mac_previous_secrets,metrics_token,postgres_api_password})
    previous_totp_file=$secret_path/totp_wrap_previous_secret
    if [[ -e $previous_totp_file || -L $previous_totp_file ]]; then
      api_files+=("$previous_totp_file")
    fi
    for file in "${api_files[@]}" "$secret_path"/{backup_key,postgres_password,postgres_backup_password,postgres_migration_password,postgres_recovery_password}; do
      require_file "$file"
    done
    chmod -- 0700 "$secret_path"
    grant_read 46001 "${api_files[@]}"
    grant_read 46002 "$secret_path"/{backup_key,postgres_backup_password}
    grant_read 46008 "$secret_path/postgres_migration_password"
    grant_read 46009 "$secret_path/postgres_recovery_password"
    grant_read 46003 "$secret_path/postgres_password"
    ;;
  prometheus|alertmanager|grafana|offsite)
    require_file "$secret_path"
    case $1 in
      prometheus) grant_read 46004 "$secret_path" ;;
      alertmanager) grant_read 46006 "$secret_path" ;;
      grafana) grant_read 46007 "$secret_path" ;;
      offsite) grant_read 46005 "$secret_path" ;;
    esac
    ;;
  *)
    printf 'unknown credential reader: %s\n' "$1" >&2
    exit 2
    ;;
esac
