#!/bin/sh
# Check the public wire format without loading a backup key. Restore verifies the MAC.
set -eu

dump=$1
sidecar=$dump.hmac
[ -f "$dump" ] && [ -s "$dump" ] && [ -f "$sidecar" ] || exit 1
# Largest canonical line: v2, an 11-digit epoch, 32 hex digits, the tag and LF.
[ "$(wc -c < "$sidecar")" -le 93 ] || exit 1
# Some awk implementations truncate records at NUL. Map it to an invalid
# wire character so these hosts reject the same bytes as the archive reader.
LC_ALL=C tr '\000' '!' < "$sidecar" | LC_ALL=C awk -F '[ ]' '
  function tag(value) {
    return length(value) == 44 && value ~ /^[A-Za-z0-9+\/]+=$/
  }
  NR == 1 {
    valid = tag($0) || (NF == 4 && $1 == "v2" &&
      $2 ~ /^[0-9]+$/ && length($2) <= 11 &&
      $3 ~ /^[0-9a-f]+$/ && length($3) == 32 && tag($4))
  }
  END { exit !(NR == 1 && valid) }
'
