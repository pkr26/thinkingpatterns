-- Install the blockade before any restore can make account data visible.
BEGIN;
DO $quarantine$
BEGIN
  IF NOT pg_try_advisory_xact_lock(727273) THEN
    RAISE EXCEPTION 'an API process owns the recovery target';
  END IF;
  IF EXISTS (
    SELECT FROM pg_catalog.pg_class AS c
    JOIN pg_catalog.pg_namespace AS n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p', 'v', 'm', 'f', 'S')
  ) THEN
    RAISE EXCEPTION 'recovery target must be a fresh, empty database';
  END IF;
END;
$quarantine$;
CREATE SCHEMA mindpattern_recovery;
CREATE TABLE mindpattern_recovery.quarantine (
  id smallint PRIMARY KEY CHECK (id = 1),
  archive_name text NOT NULL,
  snapshot_started_at timestamptz NOT NULL,
  archive_sha256 text NOT NULL CHECK (archive_sha256 ~ '^[0-9a-f]{64}$'),
  quarantined_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  restored_at timestamptz,
  approved_at timestamptz,
  evidence_sha256 text CHECK (evidence_sha256 ~ '^[0-9a-f]{64}$'),
  CHECK ((approved_at IS NULL) = (evidence_sha256 IS NULL)),
  CHECK (approved_at IS NULL OR restored_at IS NOT NULL)
);
INSERT INTO mindpattern_recovery.quarantine (id, archive_name, archive_sha256, snapshot_started_at)
VALUES (1, :'archive_name', :'archive_sha256', to_timestamp(:'snapshot_started'::bigint));
GRANT USAGE ON SCHEMA mindpattern_recovery
    TO mindpattern_api, mindpattern_backup, mindpattern_migrator, mindpattern_recovery_operator;
GRANT SELECT ON mindpattern_recovery.quarantine
    TO mindpattern_api, mindpattern_backup, mindpattern_migrator, mindpattern_recovery_operator;
GRANT UPDATE (approved_at, evidence_sha256) ON mindpattern_recovery.quarantine
    TO mindpattern_recovery_operator;
COMMIT;
