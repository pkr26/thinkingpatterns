# Changelog

## [Unreleased]

- Patients with an existing v3 sharing grant can continue sharing entries and patterns. They must pair again to share questionnaire results and the clinician's caseload summary. A fresh grant starts with voice sharing off. Withdrawing voice permission stops active clinician playback at the next access check.
- The patient web app preserves pending questionnaire answers during a key rotation and locks the old session when it cannot confirm a legacy password change. History, sharing and questionnaire screens distinguish unavailable data from an empty result.
- Patient access history identifies the clinician who opened a chart. The clinician portal supports QR and manual authenticator enrollment, and closing account security clears sensitive form entries.
- Journals can be analyzed on request after the first synced entry. Web and mobile show device-local mood history from the first check-in, and patterns appear when each has enough evidence. The API upgrade requires the database migration that preserves analysis generations when a journal is emptied.
- The therapist portal puts the active caseload first and adds direct chart navigation to shared patterns, recorded measures, evidence entries, and private clinician notes.
- Clinician sessions require proof of MFA for patient access. Pairing codes bind to the clinician's current public key. Note migration preserves the original ciphertext and records the destination key.
- Mobile sessions bind to their issuing server. Android releases verify the expected signer, and journal unlock uses an enrollment-bound biometric key.
- Database workloads use separate credentials. Restore rehearsal, offsite replication, and quarantined recovery authenticate the backup and account for post-snapshot deletions.
- Release signing runs after verification and secret scanning. The installer checks signatures, provenance, and the deployed image references.

## [2.1.0] - 2026-09-30

- Added optional recovery kits for patient accounts. Mobile history can fetch a selected month beyond the most recent entries.
- Added consent-based voice journaling, optional transcript translation, encrypted retained recordings, and separately authorized clinician playback. Mobile queues encrypted recordings during offline saves.
- Added retained recordings to account export. The storage client bounds provider timeouts and retries, and consent changes create audit records.
- Improved portal note editing and access after sharing ends, calendar accessibility, low-sample measure charts, and mobile language selection.
- Refined sentiment handling, day-level topic tests, and the spacing of repeated statistical observations. Updated crisis-language handling in both analysis engines.
- Paginated consent listings and batched export reads. Existing installations need the quota-counter migration for entries and measures.

## [2.0.1] - 2026-09-27

- Made individual bearer revocations durable across restarts and added keyed seals and an independent journal for audit chains.
- Hardened concurrent note creation, offline credential rotation, pairing verification, and mobile reminders.
- Fixed backup image verification, secret loading, and release publication concurrency.

## [2.0.0] - 2026-09-26

- Added the v2 random data-key envelope. A v2 account changes its password by rewrapping the data key. Its credential change uses `PUT /api/v1/account/password`. Existing v1 accounts retain the legacy flow.
- Raised the default server scrypt work factor from 65,536 to 131,072. Deployments with existing verifier hashes produced at 65,536 must keep `MINDPATTERN_SCRYPT_N=65536` when upgrading. Enabling the dedicated auth secret invalidates existing bearers.
- Added out-of-band pairing comparison, per-device logout, optimistic concurrency for therapist notes, verifier-gated measure deletion, and resumable rekey operations.
- Added the browser patient client, encrypted drafts and queue handling, mobile and portal safeguards, and English and Spanish interface support.
- Updated within-person pattern analysis with weekday adjustment, revised mood-chart thresholds, and bias correction for activity diversity.

## [1.0.0] - 2026-09-07

- Introduced encrypted journaling on iOS and Android, offline sync, and offline crisis resources.
- Added within-person pattern analysis with supporting evidence and a 30-active-day threshold.
- Shipped the FastAPI service, database migrations, client-side authenticated encryption, and single-use processing sessions.
