# Use the same pinned base for compiled wheels and their runtime.
FROM python:3.14-slim@sha256:f57c4c23b985d95deea5bc5249e2f9c8a512b4cc9d5d3fd31900cbd2f5f0a604 AS wheels

WORKDIR /wheels

# Build locked source distributions in a separate stage to keep the compiler out of the runtime.
COPY requirements.lock.txt ./
RUN apt-get update \
    && apt-get install -y --no-install-recommends build-essential \
    && pip wheel --no-cache-dir --require-hashes --wheel-dir /wheels/out -r requirements.lock.txt \
    && apt-get purge -y --auto-remove build-essential \
    && apt-get clean \
    && rm -rf /var/lib/apt/lists/*

FROM python:3.14-slim@sha256:f57c4c23b985d95deea5bc5249e2f9c8a512b4cc9d5d3fd31900cbd2f5f0a604

WORKDIR /srv

# Apply signed Debian updates published after the base image was built.
# Scan the resulting image in CI and before publishing a release.
RUN apt-get update \
    && apt-get upgrade -y \
    && apt-get clean \
    && rm -rf /var/lib/apt/lists/*

# The builder verifies the locked distributions before producing wheels. A locally built
# wheel has a different hash from its source distribution. Install only the builder’s
# wheels and verify their dependency graph before removing pip.
COPY requirements.lock.txt ./
COPY --from=wheels /wheels/out /wheels
RUN pip install --no-cache-dir --no-index --no-deps /wheels/*.whl \
    && pip check \
    && pip uninstall --yes pip \
    && rm -rf /wheels requirements.lock.txt

COPY app ./app
# The migration job uses the same image and applies the bundled Alembic revisions.
COPY alembic.ini ./
COPY alembic ./alembic
COPY docker-entrypoint.sh provision_db_roles.py ./
COPY bootstrap_entry_guards.py ./

# The Compose volume inherits this directory’s ownership on first use, allowing
# the service account to append audit-chain anchors outside the database.
RUN useradd --system --no-create-home --uid 10001 mindpattern \
    && mkdir -p /var/lib/mindpattern/audit \
    && chown mindpattern:root /var/lib/mindpattern/audit \
    && chmod 0750 /var/lib/mindpattern/audit
USER mindpattern

EXPOSE 8000

# Readiness requires a reachable database with the expected migration applied.
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD ["python", "-c", "import urllib.request; urllib.request.urlopen('http://127.0.0.1:8000/readyz', timeout=4)"]

# The entrypoint checks the schema before starting the API.
CMD ["./docker-entrypoint.sh"]
