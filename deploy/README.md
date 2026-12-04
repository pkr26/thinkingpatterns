# Production deployment

The checked-in `docker-compose.yml` is a **production deployment contract**:
it has no `build:` stanza. It requires immutable `@sha256` references in
`MINDPATTERN_API_IMAGE`, `MINDPATTERN_BACKUP_IMAGE`, and
`MINDPATTERN_DB_IMAGE`. A tagged GitHub release publishes the exact
`mindpattern-release-vX.Y.Z.env` fragment containing those references, plus
the verified patient-web and therapist-portal archives, SHA-256 manifests,
an in-toto/SLSA provenance statement, and Sigstore bundles. Checksums detect
corruption; the bundles authenticate the GitHub Actions publisher identity.

> **Compliance documents**: before first public service, complete the
> operator/compliance pack — `docs/OPERATOR_PACK.md` indexes the privacy
> policy template, data-retention schedule, subprocessor/BAA register,
> security policy, `security.txt` example, the signable DPIA template, and
> the incident runbook. deploy/README.md covers the mechanics; the pack
> covers the obligations.

## Digest-pin inventory & re-pin dates

Every image in the production contract is digest-pinned; each pin has a
deliberate re-pin discipline (Dependabot has no compose-ecosystem digest
updates for service images):

| Image | Pinned where | Pinned on | Re-pin procedure |
|---|---|---|---|
| API, backup worker, and database | release env asset (`mindpattern-release-vX.Y.Z.env`), consumed by `docker-compose.yml` | each release, with provenance, SBOMs, and keyless Cosign signatures | deploy the next tagged release |
| `postgres:16-alpine@sha256:f2f98726820d…` | `backup/Dockerfile` (base for the database and backup worker) and the direct PostgreSQL test fixtures in `.github/workflows/{ci,release,backend-native-postgres}.yml` | 2026-12-04 (PostgreSQL 16.16, multi-architecture index verified against Docker Hub) | inspect `postgres:16-alpine` using `docker buildx imagetools inspect` and update the pins together |
| `python:3.14-slim@sha256:f57c4c23b985d…` | `backend/Dockerfile` (both stages) | 2026-12-04 (Python 3.14.10, multi-architecture index verified against Docker Hub) | same inspect-and-replace discipline |
| `prom/prometheus:main@sha256:fe2a0cb67e7b…` | `deploy/monitoring/docker-compose.yml` + `.github/workflows/ci.yml` (promtool copy step) | 2026-12-04 (upstream build with patched Go dependencies) | same inspect-and-replace discipline; `deploy/monitoring/verify.sh --production` (CI's monitoring-verify job) fails any mutable reference |
| `grafana/grafana:nightly-ubuntu@sha256:b2065c3121c9…` and `grafana/grafana:nightly-ubuntu-slim@sha256:0ac4751d8260…` | `deploy/monitoring/grafana-image/Dockerfile` | 2026-12-04 (matching Grafana OSS 13.4.0-47235982807 builds with patched OpenFGA) | update both pins to matching builds, scan the assembled image, and verify dashboard queries |
| `prom/blackbox-exporter:master@sha256:8b002c7b5c5b…` | `deploy/monitoring/docker-compose.yml` | 2026-12-04 (upstream build with patched Go dependencies) | same inspect-and-replace discipline |
| `prom/node-exporter:v1.13.1@sha256:7296504d4ada…` | `deploy/monitoring/docker-compose.yml` | 2026-12-04 (security refresh) | same inspect-and-replace discipline |
| `prom/alertmanager:main-distroless@sha256:a15a75086a83…` | `deploy/monitoring/docker-compose.yml` | 2026-12-04 (upstream distroless build removes BusyBox) | same inspect-and-replace discipline |
| `cgr.dev/chainguard/minio:latest@sha256:33c0bd052ced…` | `deploy/minio/Dockerfile` (development/CI server binary) | 2026-12-04 (security refresh) | resolve the Chainguard index and verify readiness, persistence, and encrypted object storage |
| `cgr.dev/chainguard/bash:latest@sha256:7bdd2786df87…` | `deploy/minio/Dockerfile` (development/CI server runtime) | 2026-12-04 (security refresh) | resolve the Chainguard index and run the same development storage checks |
| `rclone/rclone:beta@sha256:72b04b2794ce…` | `deploy/backup-offsite/docker-compose.yml` | 2026-12-04 (only the static rclone executable is mounted into the signed Debian runtime) | inspect and scan the replacement digest, then verify S3 copy, freshness, and fetch |
| `aquasec/trivy:0.61.0@sha256:6967db29ce52…` | `.github/workflows/ci.yml` + `.github/workflows/release.yml` (image scanner) | 2026-09-22 (final verification) | version- and sha256-pinned scanner; re-pin deliberately |
| gitleaks 8.30.1, cosign-installer (`@c56c2d3e…` v3.8.0) | CI workflows | 2026-09-22/26 | version- and sha256-pinned external tools; bump on review |

**Drift gate (2026-09-26; workflows added 2026-09-27):**
`deploy/monitoring/check-image-drift.sh` (a CI step in the
monitoring-verify job, and runnable standalone) resolves every
`repo:tag@sha256` pin above — in the production compose, both operator
overlays, AND every `.github/workflows/*.yml` image reference — against the
live registry and FAILS when a tag has moved and the pin is older than 90
days per this table — a re-pin is now a scheduled obligation, not an
accident discovered by a failing Trivy scan. Update the "Pinned on" column
whenever you re-pin (the gate reads it, matching on the first 12 digest hex
characters, so each row above must keep its `@sha256:<12hex>…` form).

`docker-compose.dev.yml` is the only source-build overlay. It is for local
development and CI integration testing; never add it to a production command.
Likewise, never use `--build` when deploying a tagged release: that would
replace a provenance/SBOM-attested image with an unreviewed local build.

The public release env asset contains image references only. All credentials
are file-mounted from an operator-owned directory outside the checkout; never
put `MINDPATTERN_*_SECRET`, a database password, a metrics token, or
`BACKUP_KEY` in any Compose env file. Non-secret proxy settings and the secret
directory path may live in an owner-only operator env file.

## Database workload roles

The stock Compose database is dedicated to this application. PostgreSQL alone
runs continuously with access to the bootstrap password. The one-shot
`db-roles` job connects as the bootstrap administrator, provisions four
independent SCRAM logins, and transfers existing application tables owned by
the bootstrap administrator to the migration owner. The job refuses unknown
owners and collisions with previously unmanaged login names. It does not
transfer unrelated tables or database ownership.

The `migrate` job runs Alembic as `mindpattern_migrator`, then grants the API
and the offline recovery operator row-level operations on application tables
and read access to the schema revision. The backup login can read tables and
sequences to take a dump. The API and backup can read quarantine status. Only
the offline recovery operator can publish approval among the four workloads.
The API starts after migration succeeds. The API and backup workers have
neither DDL ownership nor credentials for the other roles.

For an existing Compose installation, stop the old API and backup worker in
a maintenance window. Preserve an authenticated backup and the existing
bootstrap file. Generate four fresh passwords using the commands below, run
the secret permission helper, and deploy the matching new images and Compose
file. Run `docker compose run --rm db-roles`, then
`docker compose run --rm migrate` before starting the API and backup. Review
an unexpected table owner or role-name collision with the database operator.
Retire copies of the old shared administrator credential and change it in
PostgreSQL and its secret file together. If application objects were
previously granted to unrelated roles, review those site-specific grants.
Restore staging provisions the roles on an empty target and restores objects
under the migration owner. Use the separate recovery service for approval.

## The audit journal volume

The api service mounts the named `auditjournal` volume at
`/var/lib/mindpattern/audit` and appends every committed access-log row to
`journal.log` there (the out-of-DB tail anchor: a journal AHEAD of the
database head is tail truncation — deletion of the newest audit rows,
invisible to the forward chain alone). Threat model, stated honestly: the
anchor binds an attacker with DATABASE-only write access; anyone who can
write the volume can truncate it too. The api's daily sweep compacts the
file at the retention boundary (minus a 7-day margin), atomically — do not
edit or rotate it by hand unless the api is stopped.

Outside development, startup creates and fsyncs a probe in that directory
before the service becomes available. An append or compaction I/O failure
increments `mindpattern_audit_journal_failures_total` and makes `/readyz`
return 503 while an append is outstanding or the independent file is unhealthy.
Committed positions survive restarts in the database outbox. The API replays
them in order per account and acknowledges each batch after file fsync. The
migration starts this guarantee for new appends. Existing independent journal
gaps require a recovery review against trustworthy evidence before deployment. Monitoring ships
an S2 alert for any counter increase as well as the readiness probe; do not
bypass either signal to keep a deployment serving.

## Audio object-storage lifecycle release gate

If kept recordings are enabled, set
`MINDPATTERN_AUDIO_RETENTION_DAYS` (30 by default) and
`MINDPATTERN_AUDIO_LIFECYCLE_CEILING_DAYS` (must be greater than retention;
`0` derives retention + 1). The application commits deletion tombstones,
retries provider deletes, inventories both S3 and local stores, and removes
untracked `audio/` objects older than that ceiling. Prometheus alerts on a
queue lasting 30 minutes and on an oldest tombstone above two hours.

That loop is not an independent guarantee during a prolonged API or credential
outage. Before production enablement, configure the object-storage provider's
native lifecycle policy for prefix `audio/` to expire objects no later than the
same ceiling. For versioned or suspended buckets, configure noncurrent-version
expiry and expired delete-marker cleanup as well. S3 introduces day boundaries
and evaluates noncurrent-version age from the time the version became noncurrent.
Account for both when setting the disclosed maximum. Configure equivalent limits
and deletion checks on every replica, and check retention locks against the
deadline. Permanent version deletes in the source need independent handling at
replication destinations. The API needs bucket versioning status, current and
version listing access scoped to recording keys, and object and object-version
deletion (s3:GetBucketVersioning, s3:ListBucket, s3:ListBucketVersions,
s3:DeleteObject, s3:DeleteObjectVersion). A partial or locked version remains
eligible for retry. Confirm source and replica histories with a synthetic object.
A self-hosted local store needs an independent host policy with
the equivalent age ceiling covering final and interrupted temporary writes. The development MinIO service is not a production
backstop. Record the deployed values, provider rule export, and a drill that
deletes both a tracked expired object and an untracked object in
`docs/OPERATOR_PACK.md`. Keep recording storage disabled while that evidence is
missing.

## Operator tooling (opt-in, outside the release contract)

Two directories add opt-in operator capabilities without weakening the
digest-pinned contract above — both pin their overlay images to the same
`repo:tag@sha256:…` form as the release contract (2026-09-22, audit
G-7/NEW-4; the overlays' former mutable tags — one of which,
`rclone/rclone:v1.69.1`, did not exist on Docker Hub at all — are now
pinned), and upgrades are deliberate re-pins (`docker buildx imagetools
inspect` → replace tag and digest together). CI enforces this:
`deploy/monitoring/verify.sh --production`, run by the `monitoring-verify`
job in `.github/workflows/ci.yml`, fails any mutable image reference in
the production compose or either overlay:

- `deploy/monitoring/` — Prometheus + optional Grafana/blackbox stack
  (profile-gated compose file of its own), alert rules grounded in the
  API's `/metrics` exposition, and backup-freshness scripts. See
  `deploy/monitoring/README.md` for boot, token wiring, and severity
  mapping against `docs/INCIDENT_RUNBOOK.md`.
- `deploy/backup-offsite/` — hourly `rclone copy` replication of the
  `pgbackups` volume (ciphertext only) to an S3-compatible remote, as a
  compose overlay layered onto the main file. See
  `deploy/backup-offsite/README.md` for the layered enable command and the
  host-gone recovery path.

## Deploy a tagged release

The following initial-install sequence is for a Linux host with Docker Compose
v2, `docker buildx`, `sha256sum`, `jq`, `cosign` 3.x, and the GitHub CLI
(`gh`). For a private repository or package, authenticate `gh` and Docker to
the organization that owns the release; this repository cannot safely invent
those credentials.

```bash
REPOSITORY=pkr26/thinkingpatterns       # change for a fork
TAG=vX.Y.Z                              # exact published release tag
APP_DIR=/srv/mindpattern
ASSET_DIR="$APP_DIR/release-assets/$TAG"

git clone --branch "$TAG" --depth 1 "https://github.com/$REPOSITORY.git" "$APP_DIR"
mkdir -p "$ASSET_DIR"
gh release download "$TAG" --repo "$REPOSITORY" --dir "$ASSET_DIR" \
  --pattern "mindpattern-portal-${TAG}.tar.gz*" \
  --pattern "mindpattern-web-${TAG}.tar.gz*" \
  --pattern "mindpattern-browser-${TAG}.provenance.json*" \
  --pattern "mindpattern-release-${TAG}.env*"

RELEASE_ENV="$ASSET_DIR/mindpattern-release-${TAG}.env"
"$APP_DIR/deploy/release.sh" verify "$REPOSITORY" "$TAG" "$ASSET_DIR"
```

The checked entry point verifies the release tag, signatures on the seven release assets, archive checksums, provenance subjects and source commit, and signatures on all three immutable image references. Keep the checkout and asset directory writable only by the trusted deployment operator.

Create a file-only secret directory and generate every required purpose key
independently. The checked-in production Compose file has no plaintext secret
environment fallback: a missing file makes Compose refuse to start, and CI
also rejects empty files and rendered plaintext values.

```bash
SECRET_DIR=/etc/mindpattern/secrets
install -d -m 0700 "$SECRET_DIR"
umask 077
for name in token_secret auth_token_secret totp_wrap_secret pairing_secret decoy_secret; do
  openssl rand -hex 32 > "$SECRET_DIR/$name"
done
openssl rand -hex 32    > "$SECRET_DIR/audit_mac_secret"  # exactly 32 bytes as hex
: > "$SECRET_DIR/audit_mac_previous_secrets"              # empty until first rotation
openssl rand -hex 16    > "$SECRET_DIR/metrics_token"
openssl rand -hex 32    > "$SECRET_DIR/postgres_password" # bootstrap administrator
for purpose in api migration backup recovery; do
  openssl rand -hex 32 > "$SECRET_DIR/postgres_${purpose}_password"
done
openssl rand -base64 32 > "$SECRET_DIR/backup_key"
sudo bash "$APP_DIR/deploy/prepare-secret-permissions.sh" application "$SECRET_DIR"
for name in token_secret auth_token_secret totp_wrap_secret pairing_secret \
            decoy_secret audit_mac_secret metrics_token postgres_password postgres_{api,migration,backup,recovery}_password backup_key; do
  test -s "$SECRET_DIR/$name" || { echo "empty secret: $name" >&2; exit 1; }
done
test -f "$SECRET_DIR/audit_mac_previous_secrets"
```

Local Compose preserves ownership and modes from Linux file-backed mounts.
The helper keeps the existing owner and private `0700` directory, and sets
each mounted file to `0640` with its dedicated numeric reader group. Use
`46001` for API files, `46002` for backup files, `46003` for the bootstrap
password, `46008` for the migration password and `46009` for recovery. The database image
reads its password during its existing entrypoint privilege drop. Keep these
groups reserved for the containers and keep the host files free of custom
ACLs. The helper changes permissions without reading or printing secret bytes.

On standard rootful Docker, use the command above as written. With a rootless
or user-namespace-remapped daemon, put the files on its Linux filesystem and
ensure the daemon can traverse the source directory. Inspect
`/proc/self/gid_map` in a disposable container started on that daemon. For the
row that covers container groups 46001–46009, subtract its inside start GID
from its outside start GID. Pass the difference as
`sudo env MINDPATTERN_HOST_SECRET_GID_OFFSET=<difference> bash ...` when
running the helper. If the groups span different rows, set the file groups
to their individual mapped host GIDs. Leave the Compose `group_add` values
as container IDs. On Docker Desktop, use the Linux daemon's filesystem if the
host file share cannot preserve those groups.

After replacing a secret file, rerun the helper and recreate each container
that mounts it. An existing bind mount can still refer to the previous inode
after an atomic rename. Use the same procedure when adding the optional
previous TOTP key.

Keep the dedicated audit-MAC key stable. Production requires it so rotating
the bearer/root token does not invalidate historical audit verification. Audit
rows record `MINDPATTERN_AUDIT_MAC_KEY_VERSION`; the default first version is
`1`. During a deliberate rotation, increment that non-secret version, move the
old key into `audit_mac_previous_secrets` as `old-version:64hex`, and only then
replace `audit_mac_secret`. Duplicate versions, duplicate key material, and
malformed historical entries fail boot. Follow `docs/INCIDENT_RUNBOOK.md` for
the pre/post verification and retirement procedure.

Create `/etc/mindpattern/operator.env` with mode `0600`. It contains paths and
non-secret deployment choices only—never credential values:

```dotenv
MINDPATTERN_SECRETS_DIR=/etc/mindpattern/secrets
MINDPATTERN_AUDIT_MAC_KEY_VERSION=1
MINDPATTERN_TRUST_PROXY_HEADERS=0
MINDPATTERN_TRUSTED_PROXY_IPS=
```

If monitoring is enabled, copy the exact API metrics credential to the
Prometheus file sink and assert equality (Prometheus does not expand env vars):

```bash
install -m 0600 "$SECRET_DIR/metrics_token" "$APP_DIR/deploy/monitoring/token"
sudo bash "$APP_DIR/deploy/prepare-secret-permissions.sh" prometheus "$APP_DIR/deploy/monitoring/token"
cmp -s "$SECRET_DIR/metrics_token" "$APP_DIR/deploy/monitoring/token"
```

The database password never enters the static container configuration: the
API entrypoint assembles its database URL in-process from the mounted file,
Postgres reads `POSTGRES_PASSWORD_FILE`, and the backup worker builds a
temporary pgpass file. Likewise, application credentials resolve only through
their `_FILE` variables and the backup key is passed to OpenSSL by file. An
explicitly supplied `MINDPATTERN_DB_URL` remains a custom/development override;
do not use that override in the production Compose contract.

Use a shell function so an exported host variable cannot override the release
image references. The public release env file is passed after the non-secret
operator env file and therefore remains authoritative for image digests.

```bash
OPERATOR_ENV=/etc/mindpattern/operator.env
compose() {
  "$APP_DIR/deploy/release.sh" compose "$REPOSITORY" "$TAG" "$ASSET_DIR" "$OPERATOR_ENV" "$@"
}

compose pull
compose up -d --wait
```

> **Recorded decision required (2026-10-01 audit M19):** the default
> deployment ships WITHOUT backups and without stale-backup alerting — the
> `backups` profile and the heartbeat alert group are both opt-in. Before
> serving real journal traffic, either enable them
> (`docker compose --profile backups up -d backup`, uncomment the
> `MindPatternBackupHeartbeat*` alert rules) or write down, here in your
> deploy notes, that this instance deliberately runs without backups. A
> silent default is not a decision.

```bash
curl --fail --silent --show-error http://127.0.0.1:8000/readyz

# Optional, profile-gated encrypted backups; this uses the independently
# attested backup-worker digest from the same release env fragment.
compose --profile backups up -d backup

# The rehearsal forwards these files to Compose without sourcing either one.
# It reads the live db service's role/database rather than assuming defaults.
bash "$APP_DIR/backend/scripts/rehearse_restore.sh" \
  --env-file "$OPERATOR_ENV" --env-file "$RELEASE_ENV"
```

The per-service checks and digest-based pulls verify which release artifacts
Compose consumes. Retain the GitHub release URL, digest fragment, and
deployment record together for audit.

The portal archive contains the verified `dist/` tree. Extract it to the path
served by the nginx template; extraction invokes no Node build tool:

```bash
"$APP_DIR/deploy/release.sh" install-static "$REPOSITORY" "$TAG" "$ASSET_DIR" &&
  nginx -t && systemctl reload nginx
```

For later releases, use a clean checkout of that exact tag, download and
verify that tag's archives, checksum files, Sigstore bundles, provenance
statement, and release-env fragment again, and repeat the same identity,
subject-digest, and manifest checks.
Use an atomic static-content promotion procedure if the site cannot tolerate
replacing `portal/dist` in place; do not rebuild the portal on production.

## Local source-build stack

Local development intentionally uses different image names and an explicit
overlay. These names are not deployable release references.

```bash
cd /path/to/thinkingpatterns
mkdir -p deploy/secrets
umask 077
for name in token_secret auth_token_secret totp_wrap_secret pairing_secret decoy_secret; do
  openssl rand -hex 32 > "deploy/secrets/$name"
done
openssl rand -hex 32 > deploy/secrets/audit_mac_secret
: > deploy/secrets/audit_mac_previous_secrets
openssl rand -hex 16 > deploy/secrets/metrics_token
openssl rand -hex 32 > deploy/secrets/postgres_password
for purpose in api migration backup recovery; do
  openssl rand -hex 32 > "deploy/secrets/postgres_${purpose}_password"
done
openssl rand -base64 32 > deploy/secrets/backup_key
sudo bash deploy/prepare-secret-permissions.sh application deploy/secrets
cat > .env <<EOF
MINDPATTERN_API_IMAGE=mindpattern-api:local
MINDPATTERN_BACKUP_IMAGE=mindpattern-backup:local
MINDPATTERN_DB_IMAGE=mindpattern-db:local
MINDPATTERN_AUDIT_MAC_KEY_VERSION=1
EOF

docker compose --env-file .env \
  -f docker-compose.yml -f docker-compose.dev.yml config --quiet
docker compose --env-file .env \
  -f docker-compose.yml -f docker-compose.dev.yml up --build

# Optional local backup worker:
docker compose --env-file .env \
  -f docker-compose.yml -f docker-compose.dev.yml \
  --profile backups up -d backup

bash backend/scripts/rehearse_restore.sh --env-file .env --dev
```

## Branch protection (operator step — the repo cannot enable it for you)

Every guarantee above (digest pinning, CI gates, secret scanning, the
contract tests that pin the README's claims) is enforced by CI — and CI
only protects `main` if branch protection requires it. A repository
admin (not this checkout) must run, once per repository:

```bash
REPO=pkr26/thinkingpatterns    # change for a fork

# 1. Discover the exact check names your commits report (the workflow
#    is "CI"; each job surfaces as its own check, e.g. "backend",
#    "contract-gates", "web-contract-vectors"):
SHA=$(gh api "repos/$REPO/commits/main" --jq '.sha')
gh api "repos/$REPO/commits/$SHA/check-runs" --jq '.check_runs[].name'

# 2. Require them on main, plus one approving review, no direct pushes
#    past the checks (repeat the checks[] line for EVERY name step 1
#    listed that you want required — requiring all of them is the
#    honest default; the names below are illustrative):
gh api --method PUT "repos/$REPO/branches/main/protection" \
  -H "Accept: application/vnd.github+json" \
  -f 'required_status_checks[strict]=false' \
  -f 'required_status_checks[checks][][context]=backend' \
  -f 'required_status_checks[checks][][context]=backend-postgres' \
  -f 'required_status_checks[checks][][context]=contract-gates' \
  -f 'required_pull_request_reviews[required_approving_review_count]=1' \
  -f 'required_pull_request_reviews[dismiss_stale_reviews]=true' \
  -f 'enforce_admins=false' \
  -F 'restrictions=null'

# 3. Verify:
gh api "repos/$REPO/branches/main/protection" \
  --jq '.required_status_checks, .required_pull_request_reviews'
```

Notes: `checks[][context]` is the current schema (the older plain
`contexts[]` string array also works); `strict=false` keeps the checks
required while allowing merges of up-to-date branches without
head-branch freshness enforcement — set it to `true` if you want
"branch is up to date" forced too. Until this is done, anyone with
push access can bypass every gate this document describes.

## The patient web client (2026-09-25, WEB_PLAN P10)

The web app ships exactly like the portal: a static bundle extracted onto
the host, served by the same nginx, each app on its own subdomain with its
own `/api` proxy (the `app.example.com` server block in
`nginx/mindpattern.conf.example`). Same-origin proxying means
`MINDPATTERN_CORS_ORIGINS` stays empty — do not add a web origin to it.

- Release artifact: `mindpattern-web-<tag>.tar.gz` (+ `.sha256`) attached
  to the GitHub release. Verify the digest, then extract `dist/` to
  `/srv/mindpattern/web/dist` — never build on the prod host.
- The header set must stay aligned with `web/public/_headers` and the
  `index.html` meta fallback (pinned by `web/tests/securityConfig.test.ts`).
- No backend, container, or environment changes: the web client needs
  nothing beyond the existing API service and this static hosting.

Two operator steps were added with the 2026-09-26 hardening pass:

- **HSTS preload (optional, deliberate):** the patient app's HSTS header
  now carries `preload`. Submitting the domain at
  <https://hstspreload.org> is an operator decision — it is effectively
  irreversible at scale (removal takes months to propagate) and commits
  every subdomain of the registered domain to HTTPS. The header ships
  ready; submit only when that commitment is intended.
- **security.txt contact:** there is no committed public placeholder. A
  generic `npm run build` omits the file; tagged release builds run
  `npm run build:release`, which refuses to build unless repository variables
  `SECURITY_TXT_CONTACT` (`mailto:` or HTTPS), `SECURITY_TXT_CANONICAL`
  (HTTPS and ending `/.well-known/security.txt`), and
  `SECURITY_TXT_EXPIRES` (future ISO-8601, no more than 366 days out) are
  present and non-placeholder. Configure and test the monitored contact before
  tagging; the generated file is inside the signed web archive.
- The built shell carries Subresource Integrity hashes on every local
  subresource (stamped by `web/tools/add-sri.mjs` during
  `npm run build`). If you serve an `index.html` you did not build from
  this repo's pipeline, re-stamp or drop the attributes deliberately —
  a stale hash blocks the bundle.

## Production edge configuration

`nginx/mindpattern.conf.example` is the checked-in edge configuration for a
single HTTPS origin: the static therapist portal and `/api/` are served from
the same hostname. It enforces a restrictive CSP, disables request-inventory
access logs, and keeps the API on the host's loopback interface.

Before enabling it, replace `portal.example.com`, install a valid TLS
certificate, provision every file-mounted secret above, and keep
`MINDPATTERN_TRUST_PROXY_HEADERS=0` unless nginx is the only path to the API.
If enabling proxy headers, set `MINDPATTERN_TRUSTED_PROXY_IPS` to the nginx
source address/CIDR as observed **inside the API container**. This is not
automatically `127.0.0.1` when host nginx enters through a Docker published
port; it is often a controlled Docker bridge gateway. Verify the direct peer
in your topology and allowlist only that address/CIDR. The API refuses a
proxy-header deployment without this allowlist.

The template cannot provision a DNS record, certificate, clinician identity
provider, MFA service, mobile signing keys, or app-store accounts. Those are
release prerequisites owned by the deploying organization, not values that
can safely be invented in source control.

The API's Uvicorn entrypoint intentionally uses `--no-proxy-headers`; its
own middleware must inspect the raw socket peer before it can trust a
forwarded address. The template also sets a 30-second `client_body_timeout`
to match the API's complete-body deadline. Keep both controls in place when
adapting this configuration.

## Rollback (2026-09-21 audit G-3)

The entrypoint auto-upgrades on every boot (`alembic upgrade head`), so a
rollback is NOT "redeploy the old image and boot it": the NEW image has
already auto-upgraded the schema before any rollback decision is made, and
an old image — lacking the new migration files — can neither apply nor
undo them; booting it against the upgraded schema is not a rollback. The
safe procedure:

1. **Restore the database from a pre-migration dump** (the one thing that
   actually reverses a migration). Take a manual dump BEFORE any deploy
   that includes new migrations — the backup image has no one-shot dump
   script (its dump loop IS the compose entrypoint), so exec the same
   pipeline the service itself runs, then verify the artifact before you
   rely on it (final verification 2026-09-22: the previous text named a
   nonexistent `backup.sh` and pointed at the monitoring `verify.sh`):
   ```bash
   docker compose --profile backups exec backup sh -ceu '
     set -o pipefail
     umask 077
     export BACKUP_SNAPSHOT_STARTED=$(date -u +%s)
     stamp=$(date -u +%Y%m%dT%H%M%SZ)
     out="/backups/mindpattern-$stamp.dump.enc"; tmp="$out.tmp"
     printf "db:5432:%s:%s:%s\n" "$POSTGRES_DB" "$POSTGRES_USER" \
       "$(cat /run/secrets/postgres_backup_password)" > "$PGPASSFILE"
     chmod 600 "$PGPASSFILE"
     pg_dump -h db -U "$POSTGRES_USER" -d "$POSTGRES_DB" -Fc --exclude-schema=mindpattern_recovery \
       | mindpattern-backup-mac encrypt "$tmp" "$out.hmac.tmp"
     mv "$out.hmac.tmp" "$out.hmac"; mv "$tmp" "$out"   # sidecar first, ciphertext last
     mindpattern-backup-mac verify "$out"
   '
   ```
   This is your restore point. Rehearse it with the file-mounted key and
   `bash backend/scripts/rehearse_restore.sh --env-file "$OPERATOR_ENV" --env-file "$RELEASE_ENV"`.
   Use the [quarantined recovery procedure](../backup/README.md#quarantined-recovery)
   for a replacement database. An off-site dump uses the same procedure with
   `--remote`.
2. **Select a compatible tagged release** with its complete signed asset set.
   Use its matching checkout and the verified installer to run `compose up -d`.
   The rollback release must include the signed API, backup and database image
   references and support the restored database schema and PostgreSQL major
   version. The API checks the Alembic schema at startup.
3. **Never `alembic downgrade`** against live data — the migrations are
   expand-only where possible, but a downgrade path is NOT tested for
   data preservation. Database restore is the rollback story.

Long-term policy: prefer expand/contract migrations (add column, dual-
write, drop later) so a rollback only needs step 2 — tracked as
follow-up work.

### Which header config actually serves (2026-09-25 audit note)

Under the nginx deployment in this repository, **nginx is the enforcer**:
its `add_header ... always` lines at server level reach every response.
`web/public/_headers` ships inside the tarball but nginx never reads it —
it is the contract for a NON-nginx static host (e.g. a CDN object store)
and exists so the three configs (nginx, `_headers`, index.html meta
fallback) are pinned identical by `web/tests/securityConfig.test.ts`.
Do not "clean up" any one of the three: the test fails if they drift.
