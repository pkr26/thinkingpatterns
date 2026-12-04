#!/bin/sh
# Compose checks the schema installed by its migration job. Standalone deployments run migrations at startup.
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
  # Strip trailing whitespace left by secret-file editors before constructing the URL.
  while :; do
    case "$db_password" in
      *[[:space:]]) db_password=${db_password%?} ;;
      *) break ;;
    esac
  done
  # The password is interpolated into the URL verbatim. Require hex to exclude URL delimiters.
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

# PostgreSQL may accept TCP connections before migrations can acquire a lock.
# Retry briefly and require a successful schema check before serving.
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

# Only an explicit offline bootstrap may adopt missing entry guards.
if [ "${1:-}" = "--trusted-entry-bootstrap" ]; then
  exec python bootstrap_entry_guards.py --trusted-bootstrap
fi

# Pass the raw socket peer to HardeningMiddleware so it can authenticate forwarded
# headers. Disable access logs to protect identifiers and journal timing. Bound
# concurrent tasks while the middleware enforces its request-body timeout.
exec uvicorn app.main:app --host 0.0.0.0 --port 8000 --no-access-log --no-proxy-headers --limit-concurrency 100 --timeout-keep-alive 5
