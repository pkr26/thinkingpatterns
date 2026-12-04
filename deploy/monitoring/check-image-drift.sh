#!/usr/bin/env bash
# Compare pinned image digests with their upstream tags. When a tag moves, use the pin date in
# deploy/README.md to enforce the refresh window. Use --selftest to exercise the lookup and age
# checks offline.
set -euo pipefail

SCRIPT_DIR=$(cd "$(dirname "$0")" && pwd -P)
REPO_ROOT=$(cd "$SCRIPT_DIR/../.." && pwd -P)
MAX_AGE_DAYS=90

status=0
note() { printf 'drift: %s\n' "$*"; }
fail() { printf 'drift: FAIL: %s\n' "$*" >&2; status=1; }

# Find the pin date in the inventory row for this digest. Other dates in the row can describe
# later reviews.
pin_age_days() {
  local digest="${1#sha256:}"   # caller passes the full sha256:<hex> form
  local prefix="${digest:0:12}"
  local row
  row=$(grep -F "$prefix" "$REPO_ROOT/deploy/README.md" 2>/dev/null \
    | grep '^[[:space:]]*|' | head -n 1 || true)
  if [ -z "$row" ]; then
    printf '%s\n' "unknown"
    return
  fi
  local pinned
  # Read the leading date from the first date cell.
  pinned=$(printf '%s\n' "$row" | awk -F'|' '{
    for (i = 1; i <= NF; i++) {
      cell = $i
      gsub(/^[[:space:]]+|[[:space:]]+$/, "", cell)
      if (cell ~ /^20[0-9][0-9]-[0-9][0-9]-[0-9][0-9]/) {
        if (match(cell, /20[0-9][0-9]-[0-9][0-9]-[0-9][0-9]/)) {
          print substr(cell, RSTART, RLENGTH)
          exit
        }
      }
    }
  }')
  if [ -z "$pinned" ]; then
    printf '%s\n' "unknown"
    return
  fi
  # Use epoch seconds for portable date arithmetic on BSD and GNU systems.
  local now_epoch pinned_epoch
  now_epoch=$(date +%s)
  pinned_epoch=$(date -j -f '%Y-%m-%d' "$pinned" +%s 2>/dev/null \
    || date -d "$pinned" +%s 2>/dev/null || printf '%s\n' 0)
  if [ "$pinned_epoch" -eq 0 ]; then
    printf '%s\n' "unknown"
    return
  fi
  printf '%s\n' $(( (now_epoch - pinned_epoch) / 86400 ))
}

registry_digest() {
  # Return a digest, NOTFOUND for a missing tag, or LOOKUP-FAIL for a registry error.
  local image="$1"  # repo:tag form
  local repo="${image%%:*}"
  local tag="${image##*:}"
  local registry auth_url service
  # Docker Hub stores unqualified official images under library/.
  case "$repo" in
    cgr.dev/*)
      repo="${repo#cgr.dev/}"
      registry=cgr.dev
      auth_url=https://cgr.dev/token
      service=cgr.dev
      ;;
    *)
      repo="${repo#docker.io/}"
      case "$repo" in
        *.*/*) printf '%s\n' "LOOKUP-FAIL"; return ;;
        */*) ;;
        *) repo="library/$repo" ;;
      esac
      registry='registry-1.docker.io'
      auth_url=https://auth.docker.io/token
      service=registry.docker.io
      ;;
  esac
  local attempt hdr token code digest
  hdr=$(mktemp)
  trap 'rm -f "$hdr"' RETURN
  for attempt in 1 2; do
    token=$( (curl -fsS --max-time 20 --get --data-urlencode "service=$service" \
      --data-urlencode "scope=repository:${repo}:pull" "$auth_url" 2>/dev/null \
      || true) | sed -n 's/.*"token":"\([^"]*\)".*/\1/p')
    if [ -z "$token" ]; then
      if [ "$attempt" -lt 2 ]; then sleep 2; continue; fi
      printf '%s\n' "LOOKUP-FAIL"
      return
    fi
    : > "$hdr"
    code=$(curl -fsS --max-time 20 \
      -H "Authorization: Bearer $token" \
      -H "Accept: application/vnd.docker.distribution.manifest.list.v2+json" \
      -H "Accept: application/vnd.oci.image.index.v1+json" \
      -H "Accept: application/vnd.docker.distribution.manifest.v2+json" \
      -H "Accept: application/vnd.oci.image.manifest.v1+json" \
      -D "$hdr" -o /dev/null -w '%{http_code}' \
      "https://${registry}/v2/${repo}/manifests/${tag}" 2>/dev/null || true)
    digest=$(tr -d '\r' < "$hdr" | awk 'tolower($1)=="docker-content-digest:" {print $2}' | head -n 1)
    case "$code" in
      200|201)
        if [ -n "$digest" ]; then
          printf '%s\n' "$digest"
          return
        fi
        ;;
      404|405)
        # Distinguish a deleted tag from a temporary registry failure.
        printf '%s\n' "NOTFOUND"
        return
        ;;
    esac
    if [ "$attempt" -lt 2 ]; then sleep 2; continue; fi
  done
  printf '%s\n' "LOOKUP-FAIL"
}

# Collect references from each deployment source before deduplicating registry lookups.
collect_pins() {
  local out="$1"
  local compose_file wf_file other_file
  : > "$out"
  for compose_file in "$REPO_ROOT/docker-compose.yml" \
                      "$SCRIPT_DIR/docker-compose.yml" \
                      "$REPO_ROOT/deploy/backup-offsite/docker-compose.yml"; do
    [ -f "$compose_file" ] || continue
    while IFS= read -r image_line; do
      image_ref="${image_line#*: }"
      image_ref="${image_ref%%#*}"
      image_ref="${image_ref//[[:space:]]/}"
      # Required environment references are checked separately by verify.sh.
      case "$image_ref" in
        *'$'*|*'@sha256:'*) ;;
        *) continue ;;
      esac
      case "$image_ref" in
        *'$'*) continue ;;
      esac
      printf '%s\n' "$image_ref" >> "$out"
    done < <(grep -E '^[[:space:]]*(image|source):[[:space:]]+[^[:space:]]' "$compose_file" || true)
  done

  # Collect tagged image pins from workflow services and commands.
  for wf_file in "$REPO_ROOT"/.github/workflows/*.yml "$REPO_ROOT"/.github/workflows/*.yaml; do
    [ -f "$wf_file" ] || continue
    grep -Eo '[a-zA-Z0-9][a-zA-Z0-9._/-]*:[a-zA-Z0-9][a-zA-Z0-9._-]*@sha256:[a-f0-9]{64}' \
      "$wf_file" >> "$out" || true
  done

  # Include image references in build and restore scripts.
  while IFS= read -r -d '' other_file; do
    # Exclude the synthetic image pins embedded in this script’s self-test.
    [ "$other_file" = "$SCRIPT_DIR/check-image-drift.sh" ] && continue
    grep -Eo '([a-zA-Z0-9][a-zA-Z0-9._/-]*:[a-zA-Z0-9][a-zA-Z0-9._-]*)?@sha256:[a-f0-9]{64}' \
      "$other_file" | sed 's/^@//' >> "$out" || true
  done < <(find "$REPO_ROOT/backend/Dockerfile" "$REPO_ROOT/deploy/backup-offsite/Dockerfile" \
    "$REPO_ROOT/deploy" "$REPO_ROOT/backend/scripts" "$REPO_ROOT/scripts" "$REPO_ROOT/backup" \
    -type f \( -name '*.sh' -o -name 'Dockerfile' \) -print0 2>/dev/null)

  sort -u -o "$out" "$out"
}

check_pin() {
  local image_ref="$1"
  repo_tag="${image_ref%@sha256:*}"
  pinned="${image_ref##*@sha256:}"
  current=$(registry_digest "$repo_tag")
  short="${repo_tag}@sha256:${pinned:0:12}"
  case "$current" in
    LOOKUP-FAIL|"")
      # Allow an offline run to skip transport failures only when explicitly requested.
      if [ "${DRIFT_ALLOW_NETWORK_FAIL:-0}" = "1" ]; then
        note "$short: registry unreachable (network fail allowed via DRIFT_ALLOW_NETWORK_FAIL=1) — skipped"
      else
        fail "$short: registry unreachable or auth failed after retry — the gate fails loud (set DRIFT_ALLOW_NETWORK_FAIL=1 to consciously skip)"
      fi
      return
      ;;
    NOTFOUND)
      fail "$short: tag no longer resolves at the registry (404) — stale pin, re-pin deliberately"
      return
      ;;
  esac
  if [ "$current" != "sha256:$pinned" ]; then
    age=$(pin_age_days "sha256:$pinned")
    if [ "$age" = "unknown" ]; then
      fail "$short: tag moved (registry ${current#sha256:}) AND the pin has no deploy/README.md inventory row — add the row, then re-pin deliberately"
    elif [ "$age" -lt 0 ]; then
      fail "$short: inventory date is in the future — fix the deploy/README.md row (bad data, not a window)"
    elif [ "$age" -gt "$MAX_AGE_DAYS" ]; then
      fail "$short: tag moved AND pin is ${age}d old (>${MAX_AGE_DAYS}d) — re-pin deliberately (deploy/README.md, 'Digest pinning')"
    else
      note "$short: tag moved (registry ${current#sha256:}); pin is ${age}d old (within the ${MAX_AGE_DAYS}d window)"
    fi
  else
    note "$short: current"
  fi
}

if [ "${1:-}" = "--selftest" ]; then
  # Use a temporary inventory and a registry stub to exercise each failure case offline.
  selftest_root=$(mktemp -d)
  trap 'rm -rf "$selftest_root"' EXIT
  # Keep the fresh-pin fixture within the age window on BSD and GNU systems.
  selftest_yesterday=$(date -j -v-1d +%Y-%m-%d 2>/dev/null || date -d '1 day ago' +%Y-%m-%d)
  # Keep the invalid inventory date in the future regardless of when the suite runs.
  selftest_next_year=$(date -j -v+1y +%Y-%m-%d 2>/dev/null || date -d '+1 year' +%Y-%m-%d)
  mkdir -p "$selftest_root/deploy"
  cat > "$selftest_root/deploy/README.md" <<'EOF'
# fixture inventory
| `stale:1@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa` | fixture | 2020-01-01 | fixture |
| `fresh:1@sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb` | fixture | FRESH_DATE_PLACEHOLDER | fixture |
EOF
  cat > "$selftest_root/docker-compose.yml" <<'EOF'
services:
  stale:
    image: stale:1@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa
  fresh:
    image: fresh:1@sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb
    volumes:
      - type: image
        source: donor:1@sha256:8888888888888888888888888888888888888888888888888888888888888888
        target: /usr/local/bin/program
        read_only: true
        image:
          subpath: usr/local/bin/program
  unknown:
    image: unknown:1@sha256:cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc
EOF
  # Substitute the current test date into the literal heredoc.
  sed -i '' "s/FRESH_DATE_PLACEHOLDER/${selftest_yesterday}/" "$selftest_root/deploy/README.md" 2>/dev/null \
    || sed -i "s/FRESH_DATE_PLACEHOLDER/${selftest_yesterday}/" "$selftest_root/deploy/README.md"
  # Place the fixture where the production Dockerfile search will find it.
  cat > "$selftest_root/deploy/Dockerfile" <<'EOF'
FROM gone:1@sha256:dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd
EOF
  # A future inventory date must fail even when the tag has only recently moved.
  cat >> "$selftest_root/docker-compose.yml" <<'EOF'
  future:
    image: future:1@sha256:ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff
EOF
  cat >> "$selftest_root/deploy/README.md" <<'EOF'
| `future:1@sha256:ffffffffffffffffffffffffffffffff` | fixture | FUTURE_DATE_PLACEHOLDER | fixture |
EOF
  sed -i '' "s/FUTURE_DATE_PLACEHOLDER/${selftest_next_year}/" "$selftest_root/deploy/README.md" 2>/dev/null \
    || sed -i "s/FUTURE_DATE_PLACEHOLDER/${selftest_next_year}/" "$selftest_root/deploy/README.md"
  # Use the fixture repository as the root for pin collection.
  REPO_ROOT="$selftest_root" SCRIPT_DIR="$selftest_root/deploy"
  registry_digest() {
    case "$1" in
      stale:1)  printf '%s\n' "sha256:1111111111111111111111111111111111111111111111111111111111111111" ;; # moved + old pin
      fresh:1)  printf '%s\n' "sha256:2222222222222222222222222222222222222222222222222222222222222222" ;; # moved + fresh pin
      unknown:1) printf '%s\n' "sha256:3333333333333333333333333333333333333333333333333333333333333333" ;; # moved + no inventory row
      gone:1)   printf '%s\n' "NOTFOUND" ;;                                                        # deleted tag
      netfail:1) printf '%s\n' "LOOKUP-FAIL" ;;                                                   # transport down
      future:1) printf '%s\n' "sha256:4444444444444444444444444444444444444444444444444444444444444444" ;; # moved + future-dated row
    esac
  }
  # Check each failure independently so one rejected pin cannot hide an accepted invalid pin.
  selftest_case() {
    # selftest_case <expect: fail|pass> <description> <image_ref...>
    local expect="$1"; shift
    local desc="$1"; shift
    status=0
    check_pin "$@"
    if [ "$expect" = "fail" ] && [ "$status" -eq 0 ]; then
      printf 'drift: SELFTEST FAILED — mode did NOT fail: %s\n' "$desc" >&2
      exit 1
    fi
    if [ "$expect" = "pass" ] && [ "$status" -ne 0 ]; then
      printf 'drift: SELFTEST FAILED — mode wrongly fails: %s\n' "$desc" >&2
      exit 1
    fi
  }
  selftest_case fail "moved + stale pin (>90d)" \
    "stale:1@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
  selftest_case pass "moved + fresh pin (<=90d) is a note, not a failure" \
    "fresh:1@sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
  selftest_case fail "moved + missing inventory row" \
    "unknown:1@sha256:cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc"
  selftest_case fail "deleted tag (registry 404)" \
    "gone:1@sha256:dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd"
  selftest_case fail "transport failure" \
    "netfail:1@sha256:eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee"
  selftest_case fail "future-dated inventory row" \
    "future:1@sha256:ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff"
  # Assert that the collector found both the Dockerfile and shell-script fixtures.
  pins_file=$(mktemp)
  collect_pins "$pins_file"
  if ! grep -q '^gone:1@' "$pins_file"; then
    printf 'drift: SELFTEST FAILED — Dockerfile/shell scan collected nothing\n' >&2
    exit 1
  fi
  if ! grep -q '^donor:1@' "$pins_file"; then
    printf 'drift: SELFTEST FAILED — Compose image mount source omitted\n' >&2
    exit 1
  fi
  rm -f "$pins_file"
  printf 'drift: selftest OK — every failure mode proven individually: moved/stale, missing-inventory, deleted-tag, transport, future-dated row\n'
  exit 0
fi

# Keep the minimum in sync with the pin inventory so an empty or partial scan fails.
MIN_PINS_EXPECTED=9

pins_file=$(mktemp)
trap 'rm -f "$pins_file"' EXIT
collect_pins "$pins_file"
pin_count=$(grep -c . "$pins_file" || true)
if [ "$pin_count" -lt "$MIN_PINS_EXPECTED" ]; then
  fail "collected ${pin_count} pins, expected at least ${MIN_PINS_EXPECTED} — the scan scope regressed (a whole pin class went invisible)"
fi

while IFS= read -r image_ref; do
  [ -n "$image_ref" ] || continue
  check_pin "$image_ref"
done < "$pins_file"

if [ "$status" -eq 0 ]; then
  note "ALL CHECKS PASSED"
else
  note "FAILURES ABOVE — re-pin the flagged images (update tag AND digest together)"
fi
exit "$status"
