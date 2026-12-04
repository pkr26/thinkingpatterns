#!/usr/bin/env bash
# Verify the signed release before each production install or Compose invocation.
set -euo pipefail
if (( $# < 4 )); then
  echo 'usage: release.sh verify|install-static|compose REPOSITORY TAG ASSET_DIR [OPERATOR_ENV [COMPOSE_ARGS...]]' >&2
  exit 64
fi
action=$1 REPOSITORY=$2 TAG=$3
ASSET_DIR=$(cd "$4" && pwd -P)
shift 4
APP_DIR=$(cd "$(dirname "$0")/.." && pwd -P)
[[ "$REPOSITORY" =~ ^[a-zA-Z0-9_.-]+/[a-zA-Z0-9_.-]+$ && "$TAG" =~ ^v[0-9][a-zA-Z0-9._-]*$ ]]
release_commit=$(git -C "$APP_DIR" rev-parse "refs/tags/${TAG}^{commit}")
checkout_commit=$(git -C "$APP_DIR" rev-parse HEAD)
test "$release_commit" = "$checkout_commit"
git -C "$APP_DIR" diff --quiet "$release_commit" -- \
  docker-compose.yml deploy/release.sh deploy/verify-release-env.sh \
  deploy/backup-offsite/docker-compose.yml deploy/backup-offsite/check-freshness.sh \
  backend/scripts/rehearse_restore.sh backup/recovery_stage.sql
(
  cd "$ASSET_DIR"
  # Verify publisher identity FIRST. Do not use an identity regexp: the exact
  # repository, workflow path, and tag ref are part of the trust decision.
  CERT_IDENTITY="https://github.com/$REPOSITORY/.github/workflows/release.yml@refs/tags/$TAG"
  OIDC_ISSUER="https://token.actions.githubusercontent.com"
  for asset in \
    "mindpattern-portal-${TAG}.tar.gz" \
    "mindpattern-portal-${TAG}.tar.gz.sha256" \
    "mindpattern-web-${TAG}.tar.gz" \
    "mindpattern-web-${TAG}.tar.gz.sha256" \
    "mindpattern-browser-${TAG}.provenance.json" \
    "mindpattern-release-${TAG}.env" \
    "mindpattern-release-${TAG}.env.sha256"; do
    cosign verify-blob \
      --bundle "$asset.sigstore.json" \
      --certificate-identity "$CERT_IDENTITY" \
      --certificate-oidc-issuer "$OIDC_ISSUER" \
      "$asset"
  done

  # Then verify byte-level checksums and bind the provenance subjects to the
  # two archives actually downloaded.
  sha256sum -c "mindpattern-portal-${TAG}.tar.gz.sha256"
  sha256sum -c "mindpattern-web-${TAG}.tar.gz.sha256"
  sha256sum -c "mindpattern-release-${TAG}.env.sha256"
  portal_sha=$(sha256sum "mindpattern-portal-${TAG}.tar.gz" | awk '{print $1}')
  web_sha=$(sha256sum "mindpattern-web-${TAG}.tar.gz" | awk '{print $1}')
  commit=$(git -C "$APP_DIR" rev-parse HEAD)
  jq -e \
    --arg portal "mindpattern-portal-${TAG}.tar.gz" --arg portal_sha "$portal_sha" \
    --arg web "mindpattern-web-${TAG}.tar.gz" --arg web_sha "$web_sha" \
    --arg repository "https://github.com/$REPOSITORY" --arg commit "$commit" '
      ._type == "https://in-toto.io/Statement/v1" and
      .predicateType == "https://slsa.dev/provenance/v1" and
      .predicate.buildDefinition.buildType ==
        "https://slsa-framework.github.io/github-actions-buildtypes/workflow/v1" and
      any(.subject[]; .name == $portal and .digest.sha256 == $portal_sha) and
      any(.subject[]; .name == $web and .digest.sha256 == $web_sha) and
      any(.predicate.buildDefinition.resolvedDependencies[];
        .uri == $repository and .digest.gitCommit == $commit)
    ' "mindpattern-browser-${TAG}.provenance.json" >/dev/null
)
RELEASE_ENV="$ASSET_DIR/mindpattern-release-${TAG}.env"
"$APP_DIR/deploy/verify-release-env.sh" "$RELEASE_ENV"
API_IMAGE=$(sed -n 's/^MINDPATTERN_API_IMAGE=//p' "$RELEASE_ENV")
BACKUP_IMAGE=$(sed -n 's/^MINDPATTERN_BACKUP_IMAGE=//p' "$RELEASE_ENV")
DB_IMAGE=$(sed -n 's/^MINDPATTERN_DB_IMAGE=//p' "$RELEASE_ENV")
for image in "$API_IMAGE" "$BACKUP_IMAGE" "$DB_IMAGE"; do
  cosign verify \
    --certificate-identity "https://github.com/$REPOSITORY/.github/workflows/release.yml@refs/tags/$TAG" \
    --certificate-oidc-issuer https://token.actions.githubusercontent.com "$image"
  docker buildx imagetools inspect "$image"
done
case "$action" in
  verify) ;;
  install-static)
    for app in portal web; do
      install -d -m 0755 "$APP_DIR/$app"
      tar -C "$APP_DIR/$app" -xzf "$ASSET_DIR/mindpattern-${app}-${TAG}.tar.gz"
      test -f "$APP_DIR/$app/dist/index.html"
    done
    ;;
  compose)
    (( $# >= 2 ))
    operator_env=$1
    shift
    unset MINDPATTERN_API_IMAGE MINDPATTERN_BACKUP_IMAGE MINDPATTERN_DB_IMAGE
    compose=(docker compose --env-file "$operator_env" --env-file "$RELEASE_ENV" -f "$APP_DIR/docker-compose.yml")
    # Global Compose options can replace the verified model, even after a
    # subcommand. Accept only the operations used by this production installer.
    while [[ ${1:-} == --profile ]]; do
      case "${2:-}" in backups|recovery) compose+=(--profile "$2"); shift 2 ;; *) exit 64 ;; esac
    done
    operation=${1:-}
    case "$operation" in
      run)
        shift
        # Recovery accepts exactly the documented migration or evidence command.
        if [[ $# == 6 && $1 == --rm && $2 == --no-deps && $3 == migrate &&
              $4 == python && $5 == provision_db_roles.py && $6 == migrate-recovery ]]; then
          :
        elif [[ $# == 9 && $1 == --rm && $2 == --no-deps && $3 == --volume &&
                $4 =~ ^/[^:]+:/recovery:ro$ && $5 == recovery && $6 == ./docker-entrypoint.sh &&
                ( $7 == --reconcile-recovery || $7 == --approve-recovery ) &&
                $8 == --evidence && $9 == /recovery ]]; then
          evidence_dir=${4%:/recovery:ro}
          [[ -d "$evidence_dir" ]] || { echo 'missing recovery evidence directory' >&2; exit 66; }
        else
          echo 'unsupported release recovery invocation' >&2; exit 64
        fi
        ;;
      config|pull|up)
        shift
        for option in "$@"; do
          case "$operation/$option" in
            config/--quiet|config/-q|up/-d|up/--detach|up/--wait|up/--no-build) ;;
            pull/api|pull/db-roles|pull/migrate|pull/recovery|pull/db|pull/backup|up/api|up/db-roles|up/migrate|up/recovery|up/db|up/backup) ;;
            *) echo "unsupported release argument: $option" >&2; exit 64 ;;
          esac
        done
        ;;
      *) echo 'expected config, pull, up, or a documented recovery command' >&2; exit 64 ;;
    esac
    "${compose[@]}" --profile recovery --profile backups config --format json |
      jq -e --arg api "$API_IMAGE" --arg backup "$BACKUP_IMAGE" --arg db "$DB_IMAGE" '
        .services as $s |
        (["api", "db-roles", "migrate", "recovery"] | all(.[]; $s[.].image == $api))
        and $s.backup.image == $backup and $s.db.image == $db
      ' >/dev/null
    exec "${compose[@]}" "$operation" "$@"
    ;;
  *) echo "unknown release action" >&2; exit 64 ;;
esac
