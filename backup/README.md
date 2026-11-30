# Authenticated database backups

The optional `backup` Compose profile writes one `pg_dump -Fc` file per day.
Each `*.dump.enc` is encrypted with AES-256-CBC/PBKDF2 and has a sibling
`*.dump.enc.hmac`. The HMAC uses a domain-separated key derived from
`BACKUP_KEY`; do not decrypt or restore a dump until the tag verifies.
PBKDF2 runs at an explicit 600,000 iterations (`-iter 600000`, pinned well
above openssl's 10k default); every decrypt command must pass the same
count or it will fail rather than guess.

With the backup profile running, verify and inspect a dump in the worker:

```bash
docker compose --profile backups exec backup sh -ceu '
  set -- /backups/mindpattern-*.dump.enc
  set -o pipefail
  mindpattern-backup-mac decrypt "$1" | pg_restore --list
'
```

The decrypt command verifies the HMAC before emitting any plaintext. It
copies ciphertext into an owner-only, automatically deleted disk snapshot,
then authenticates and decrypts those exact bytes even if the original is
changed concurrently. Reserve scratch space equal to the encrypted dump in
the backup directory; for a read-only source, set `BACKUP_SNAPSHOT_DIR` to a
writable directory with sufficient disk space. Plaintext is streamed only.
It uses
one resolver for encryption, authentication and decryption: a nonempty
`BACKUP_KEY` takes precedence; otherwise `BACKUP_KEY_FILE` is read and trimmed.
Use one source per deployment where possible. Keys must be a single line of at
most 256 UTF-8 bytes (the cap avoids OpenSSL passphrase truncation); the
helper rejects embedded newlines/NUL and passes the secret to OpenSSL by file
descriptor, never as a process argument. Use the same pipeline to restore. A missing or
mismatched `.hmac` is a hard stop. The worker uses `encrypt CIPHERTEXT SIDECAR`
to encrypt and authenticate with one resolved key even during secret-file
rotation. Publish the ciphertext and sidecar only after that command succeeds.
Keep retired backup keys securely available until all backups using them
expire; replacing a mounted key does not re-encrypt existing backups.
To exercise a full restore into a
throwaway same-major Postgres container and compare live row counts, run:

```bash
bash backend/scripts/rehearse_restore.sh \
  --env-file "$OPERATOR_ENV" --env-file "$RELEASE_ENV"
```

Older pre-authentication dumps have no sidecar and must be treated as legacy
material: keep them isolated, validate their provenance separately, and
expire them on the existing retention schedule rather than silently accepting
them as equivalent to new backups. Dumps encrypted before 2026-09-19 used
openssl's 10k default iteration count (the header does not record it); decrypt
those without `-iter`, and let retention retire them.

## Quarantined recovery

Database archives contain database rows and their encrypted fields. They do
not include the separate audit journal, retained audio objects, or evidence
of changes made after the database snapshot. Keep those recovery inputs
independently and protect them with the same retention and access controls as
production. The archive's name and SHA-256 identify the database generation
used in the rehearsal. An archive alone is insufficient to reopen service.

Use `backend/scripts/rehearse_restore.sh --quarantine` against a running,
empty replacement database with the API and backup worker stopped. Add `--remote` to fetch the
archive and tag off-site, or omit it to select from the Compose backup volume.
The command installs a durable quarantine before the restore. Both ordinary
container startup and the application lifespan check it. A fresh database
without a quarantine keeps the normal boot path. For an interrupted restore,
keep the failed staging target for diagnosis and use a fresh replacement
target for the retry. For an older compatible archive, use the current
recovery-enabled image and rehearse the migration on a disposable target
first. This offline command upgrades only an unapproved staged database and
leaves it quarantined:

```bash
compose run --rm --no-deps api ./docker-entrypoint.sh --migrate-recovery
```

Prepare these three owner-controlled files in one evidence directory. Make
them readable by the API container's service account through a read-only
bind. `sha256` values below are 64 lowercase hex characters. Owner and
attachment IDs are 32 lowercase hex characters. Files carry pseudonymous
recovery data and belong outside the checkout.

| File | Required JSON fields |
| --- | --- |
| `erasures.json` | `source` refers to the independent request/erasure record. `covered_from` and `covered_through` are ISO 8601 timestamps with offsets covering the window from before the dump began through quarantine. `erased_owner_ids` lists every relevant stable ID, or an empty array if the independent source confirms none. Optional `deletion_receipts` preserves original unexpired authenticated tombstones. Each receipt contains the original `user_id`, `role`, `token_epoch`, `auth_secret_version`, `deleted_at`, `expires_at`, `record_version`, and `record_mac`. |
| `audio.json` | `source` refers to the independent storage inventory and deletion reconciliation. `scope` is `verified` with `attachments` mapping each retained attachment ID to its ciphertext SHA-256, or `disabled` with an empty `attachments` object if the feature and stored objects are absent. |
| `review.json` | `archive_sha256` is printed at staging. `erasures_sha256` and `audio_sha256` are hashes of those exact files. `audit_journal_sha256` is the reviewed journal file hash. `audit_checkpoint_reference` identifies its independently preserved checkpoint. `credentials_and_sharing_reference` identifies the independently checked post-snapshot credential, session and consent reconciliation. `operator` identifies the accountable operator. |

Restore the original audit checkpoint to the configured journal path. Keep
the API and unrelated database/object writers stopped. Reconcile the recovered
audio store against the independent inventory, including objects added or
removed after the snapshot. Reconcile credentials, sessions and sharing
permissions against their independent records before approval. Preserve any
newer audit evidence separately. If independent records or a matching
checkpoint cannot be recovered, leave quarantine in place. The program
verifies the artifact bindings and restored state, while the operator is
responsible for the authenticity and completeness of external records and
the referenced credential/sharing review.

With `compose` pointing at the replacement project and `$EVIDENCE_DIR` an
absolute host path, run:

```bash
compose run --rm --no-deps --volume "$EVIDENCE_DIR:/recovery:ro" api \
  ./docker-entrypoint.sh --reconcile-recovery --evidence /recovery
compose run --rm --no-deps --volume "$EVIDENCE_DIR:/recovery:ro" api \
  ./docker-entrypoint.sh --approve-recovery --evidence /recovery
```

Reconciliation replays independently recorded erasures using normal bounded
retirement and purge logic, including provider deletion. Run it only against
the quarantined target and its recovery object store. If provider work is
pending, resolve the store problem and rerun after the scheduled retry time.
Approval checks that the IDs and pending erasures are gone, authenticates
the restored audit chains against their journal checkpoints, and verifies
every retained audio object against the supplied inventory. The gate stores
the approved review's digest in the target. It keeps refusing access if any
verification fails. Start the API and verify readiness only after approval.

Use original authenticated receipts only while the matching authentication
secret/version is valid. The gate never derives a receipt from a restored
user's older epoch. When the original receipt is unavailable, replay still
protects the recovered server data. The system cannot reconstruct the original
offline-client deletion signal or terminal audit record from the hash or from
the restored account. Preserve newer audit records separately and avoid a
client-local erasure claim without independent verification.
