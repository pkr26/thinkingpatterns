#!/bin/sh
# Stock Compose checks the schema installed by its migration job before serving.
# Standalone custom deployments retain the historical migrate-before-serve mode.
set -eu

# The stock Compose API and offline recovery job each receive only their own login.
role_mode=${MINDPATTERN_DB_WORKLOAD:-custom}
case "$role_mode" in
  api) role_secret=postgres_api_password; db_role=mindpattern_api ;;
  recovery) role_secret=postgres_recovery_password; db_role=mindpattern_recovery_operator ;;
  custom) role_secret=postgres_password; db_role=${POSTGRES_USER:-mindpattern} ;;
  *) echo "unknown database workload" >&2; exit 78 ;;
esac
if [ -z "${MINDPATTERN_DB_URL:-}" ] && [ -s "/run/secrets/$role_secret" ]; then
  db_password=$(cat "/run/secrets/$role_secret")
  # Command substitution already strips trailing newlines; trim any other
  # trailing whitespace (a space, tab, or CR an editor or CRLF conversion
  # left behind) the same way — anything else would silently corrupt the
  # URL's password component. The value itself must stay hex-only
  # (openssl rand -hex 16); the entrypoint interpolates it verbatim, so
  # URL-reserved characters would break the connection string (2026-09-19
  # audit, L-86 — see the compose header).
  while :; do
    case "$db_password" in
      *[[:space:]]) db_password=${db_password%?} ;;
      *) break ;;
    esac
  done
  # 2026-10-01 audit LOW: hex-only is a hard contract here (the value is
  # interpolated verbatim into the URL); a non-hex password used to
  # produce a corrupt URL that crash-looped the API with an opaque error.
  case "$db_password" in
    ''|*[!0-9a-fA-F]*)
      echo "ERROR: postgres_password must be hex only (openssl rand -hex 16) — URL-reserved characters would corrupt MINDPATTERN_DB_URL" >&2
      exit 78 ;;
  esac
  export MINDPATTERN_DB_URL="postgresql+asyncpg://${db_role}:${db_password}@db:5432/${POSTGRES_DB:-mindpattern}"
fi

if [ "$role_mode" = recovery ]; then
  case "${1:-}" in
    --reconcile-recovery|--approve-recovery) ;;
    *) echo "choose --reconcile-recovery or --approve-recovery" >&2; exit 64 ;;
  esac
fi
case "${1:-}" in
  --migrate-recovery|--reconcile-recovery|--approve-recovery)
    recovery_action=${1#--}
    shift
    exec python -m app.recovery "${recovery_action%-recovery}" "$@"
    ;;
esac

upgrade_database() {
  case "${MINDPATTERN_DB_URL:-}" in
    postgresql+asyncpg://*) python -m app.recovery check || return 1 ;;
  esac
  if [ "$role_mode" = api ]; then
    python -c 'import asyncio, os; from sqlalchemy import text; from app.db import SCHEMA_HEAD, build_engine
async def check():
    engine = build_engine(os.environ["MINDPATTERN_DB_URL"])
    try:
        async with engine.connect() as cx:
            if await cx.scalar(text("SELECT version_num FROM public.alembic_version")) != SCHEMA_HEAD:
                raise SystemExit("run the migration job before serving")
    finally:
        await engine.dispose()
asyncio.run(check())'
  else
    alembic upgrade head
  fi
}

# Retry the migration: under compose/k8s a fresh Postgres can accept TCP
# before it accepts the migration's lock, and a crash-looping container is a
# worse failure mode than a few seconds of backoff. Persistent failures
# (bad URL, real lock contention) still abort after 5 attempts — the
# container must not start serving against an unmigrated schema.
attempt=1
max_attempts=5
until upgrade_database; do
  if [ "$attempt" -ge "$max_attempts" ]; then
    echo "entrypoint: alembic upgrade head failed $max_attempts times; aborting" >&2
    exit 1
  fi
  echo "entrypoint: migration attempt $attempt failed; retrying in 3s" >&2
  sleep 3
  attempt=$((attempt + 1))
done

# Explicit offline upgrade command only. This reuses the normal secret-file
# URL assembly and migration path, then exits without serving requests.
# Never automatically adopt missing entry guards during an ordinary boot.
if [ "${1:-}" = "--trusted-entry-bootstrap" ]; then
  exec python bootstrap_entry_guards.py --trusted-bootstrap
fi

# Do not rely on Uvicorn's default proxy-header behavior: it can rewrite
# scope.client before HardeningMiddleware gets to verify the raw socket peer.
# The app implements its own explicit MINDPATTERN_TRUSTED_PROXY_IPS boundary,
# so proxy handling here must stay disabled even when Uvicorn changes its
# defaults. Access logs are also off because they can record identifiers and
# journal-write timing metadata. The hardening middleware limits a complete
# request-body read to 30 seconds, and this cap prevents a slow-body flood
# from consuming an unbounded number of ASGI tasks while those timers run.
exec uvicorn app.main:app --host 0.0.0.0 --port 8000 --no-access-log --no-proxy-headers --limit-concurrency 100 --timeout-keep-alive 5
