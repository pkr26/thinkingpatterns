# Backend test suite

Run the regression suite from `backend/`:

```console
../.venv/bin/python -m pytest tests/ -q
```

By default, the app fixture creates a fresh in-memory SQLite database for each
test that uses it. The test process uses UTC to match the server’s calendar.

The app fixture also awaits the initial account-deletion maintenance pass.
This prevents a startup read from rolling back a concurrent request on
in-memory SQLite's shared connection.

The CI gates that must stay green (`../.venv/bin/python -m ruff check .`,
`ruff format --check .`, `mypy`, `pytest tests/ -q`) are documented in
`pyproject.toml` and `.github/workflows/ci.yml`.

---

## Running the suite against real Postgres (one command)

SQLite is the default (fast, hermetic) but is NOT what production runs:
Postgres differs on constraints, locking, transaction semantics, and DDL.
`MINDPATTERN_TEST_DB_URL` switches the whole suite onto a real Postgres
server. The seam is read by `conftest.py::_test_db_url()` and pinned by
`test_pg_profile.py`.

The URL shape is the SQLAlchemy asyncpg dialect — note the `+asyncpg`:

```console
export MINDPATTERN_TEST_DB_URL="postgresql+asyncpg://postgres@127.0.0.1:5432/mindpattern_test"
../.venv/bin/python -m pytest tests/ -q
```

Rules (enforced, not conventions):

- **The database name must contain `test`** — `conftest.py`'s autouse
  cleanup DELETEs every row of every app table after each test and
  refuses to run against any non-SQLite database whose name lacks it.
- A file-backed SQLite URL is accepted only when the file does not exist
  yet, lives under the system temp dir, or you set
  `MINDPATTERN_TEST_DB_ALLOW_EXISTING_SQLITE=1` explicitly.
- Unset the variable and everything silently falls back to in-memory
  SQLite; the Postgres-only tests skip themselves.

### Recipe A: Docker (CI parity)

CI's `backend-postgres` job uses a `postgres:16-alpine` service container
(digest-pinned in `ci.yml`) with `POSTGRES_DB: mindpattern_test`. The
local equivalent:

```console
docker run -d --name mindpattern-test-pg \
  -e POSTGRES_DB=mindpattern_test \
  -e POSTGRES_HOST_AUTH_METHOD=trust \
  -p 127.0.0.1:5432:5432 \
  postgres:16-alpine

export MINDPATTERN_TEST_DB_URL="postgresql+asyncpg://postgres@127.0.0.1:5432/mindpattern_test"
../.venv/bin/python -m pytest tests/ -q
```

Loopback-only port publishing and trust auth are fine for a throwaway
local container; CI's container uses a password because it is a service
container on a shared runner.

### Recipe B: the `pgserver` pip package (no Docker)

[`pgserver`](https://pypi.org/project/pgserver/) bundles a real Postgres
binary behind a pip install — handy on machines without Docker:

```console
# in a THROWAWAY venv (pgserver is a local convenience, not in the lock —
# CI reaches Postgres via service containers, so the dependency stays out
# of requirements.dev.lock.txt):
python -m venv /tmp/pgserver-venv && /tmp/pgserver-venv/bin/pip install pgserver

/tmp/pgserver-venv/bin/python - <<'PY'
import pgserver
server = pgserver.get_server("/tmp/mindpattern-pgdata")  # persists across runs
if not server.psql("SELECT 1 FROM pg_database WHERE datname = 'mindpattern_test'").strip():
    server.psql("CREATE DATABASE mindpattern_test")
print(server.get_uri())  # base URI — swap the db name, keep the transport
PY

# then point the suite at it, e.g. for a TCP server:
export MINDPATTERN_TEST_DB_URL="postgresql+asyncpg://postgres@127.0.0.1:<port>/mindpattern_test"
# or for a unix-socket URI (pgserver's default) — empty host means "socket":
export MINDPATTERN_TEST_DB_URL="postgresql+asyncpg://postgres@/tmp/mindpattern-pgdata/socket/mindpattern_test"
../.venv/bin/python -m pytest tests/ -q
```

`postgresql+asyncpg://` accepts both TCP and socket transports; whatever
pgserver prints, keep `mindpattern_test` (the name must contain `test`)
as the database component. See pgserver's own README for its API.

### CI parity notes

- CI installs with `pip install --require-hashes -r
  requirements.dev.lock.txt` — the local venv should match that lock
  (asyncpg is pinned there; a drifted local asyncpg is a common source
  of "works in CI, fails locally" PG weirdness).
- The PG job runs the identical suite with no coverage gate; its signal
  is "passes under Postgres semantics".
- Postgres-specific deep coverage lives in PG-gated tests:
  `test_migrations.py::test_postgres_alembic_upgrade_head_and_current`
  and `test_postgres_downgrade_base_upgrade_head_roundtrip` (the latter
  creates and drops its OWN `<name>_downgrade_rt` database derived from
  the URL — a downgrade-to-base destroys data and must never run against
  the shared test database).

---

## Suite layout

The suite combines module tests with regression tests for observable behavior.
The table groups suites by topic.

| Topic | Suites | Behavior under test |
|---|---|---|
| Core engine | `test_patterns`, `test_brain`, `test_brain_api`, `test_phrases`, `test_questions`, `test_statsig`, `test_crisis`, `test_threshold`, `test_es_themes`, `test_structured_channels`, `test_time_of_day` | deterministic extraction, statistics, lifecycle, question engine, crisis interlock |
| Core crypto | `test_crypto`, `test_kdf`, `test_enclave`, `test_sharing_crypto`, `test_encrypt_vectors`, `test_brain_vectors`, `test_key_envelope_v2`, `test_key_zeroize` | envelope crypto, key schedule, enclave windows, cross-platform byte parity, v2 key scheme |
| Core API | `test_auth_api`, `test_account_api`, `test_entries_api`, `test_insights_api`, `test_measures_api`, `test_therapist_api`, `test_feedback_loop`, `test_rate_limit`, `test_note_history`, `test_entry_pagination_bytes` | every endpoint contract, isolation, paging |
| Recompute and storage | `test_api_hardening` | SQL query limits, transaction lifetimes, idempotent recomputes and question retention |
| Analysis edge cases | `test_brain_hardening` | Brown–Forsythe variance tests, day-level counts, language selection and token boundaries |
| Resource limits and integrity | `test_attack_resistance`, `test_dos_hardening`, `test_state_seq`, `test_singleprocess_lock`, `test_repo_secret_scan` | phrase comparison budgets, candidate caps, state rollback detection, deployment locks and secret scanning |
| Deployment and API contracts | `test_infra_pins`, `test_api_pins`, `test_rotation_pins` | rate limits, middleware error handling, access checks, entry version binding and credential rotation |
| Sharing and encrypted analysis state | `test_audit_2026_09_21_backend`, `test_audit_2026_09_21_brain`, `test_audit_round2_2026_09_21_brain`, `test_audit_trail_phase2`, `test_crypto_residuals_phase2`, `test_db_hardening_phase2`, `test_therapist_lifecycle`, `test_local_recompute` | rekey batches, export paging, replication, access history, consent limits and client-side recompute |
| Consent and compatibility boundaries | `test_audit_round3_2026_09_22` | active consent limits, evidence retention and deprecation headers on middleware errors |
| End-to-end behavior | `test_checklist_round1_crypto_auth`, `test_checklist_round2_threshold_sync`, `test_checklist_round3_brain`, `test_checklist_round4_crisis`, `test_checklist_round5_sharing_ops` | key derivation, access by role, calendar thresholds, analysis determinism, crisis-language decisions and sharing |
| Concurrency and access controls | `test_audit_2026_09_26`, `test_audit_2026_09_26_remediation`, `test_pentest_2026_09_26_fixes` | storage quotas, stale credentials, request limits, CORS, TOTP replay protection and recovery codes |
| Compatibility and security regressions | `test_backend_compatibility_and_security_regressions`, `test_backend_failure_and_boundary_regressions`, `test_backend_totp_paging_and_aad_regressions` | Behavior checks for authentication, access controls, transaction failures, pagination and encryption |
| Service and API boundaries | `test_hardening`, `test_security_fixes`, `test_contract_pins`, `test_adversarial`, `test_ops_hardening`, `test_api_resilience_coverage`, `test_coverage_gaps`, `test_coverage_services`, `test_infra_coverage`, `test_snapshot_revisions` | error handling, input limits, resource budgets, operational settings and pagination consistency |
| Migrations and authentication setup | `test_migrations`, `test_pg_profile`, `test_totp` | Alembic upgrades and downgrades, PostgreSQL test configuration and TOTP enrollment |
| Property-based tests | `test_property_based` | deterministically generated input for decrypted entry parsing and associated-data encoding |

---

## Conventions worth knowing before adding tests

- **Run tests serially.** Rate counters, key stores, and token epochs are
  process-local, and shared-database cleanup removes rows between tests.
  Parallel workers require separate databases and application state.
- **Use deterministic clocks and work counts.** TOTP tests use
  `helpers.TotpClock` and `install_totp_clock`. Performance tests count
  operations with spies instead of asserting elapsed time; see
  `test_dos_hardening` and `test_attack_resistance`. `test_totp.py` retains
  one documented real-clock smoke test with a generous bound.
- **The `slow` marker** identifies the expensive KDF and vector tests.
- **Property tests are derandomized** (`test_property_based.py`) so CI is
  reproducible; when investigating locally, drop `derandomize=True`
  temporarily to let hypothesis explore.
