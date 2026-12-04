# Manual browser drill fixtures

These scripts create synthetic accounts in a disposable local development
instance. They use the real client cryptography and also modify database
timestamps directly to exercise analysis and history views.

| Script | Purpose |
| --- | --- |
| `seed_patients.py` | A patient with saved patterns and a patient with one writing day and no saved analysis |
| `seed_caseload.py` | Therapist caseload, sharing states, measures, and note history |
| `seed_sensitive_caseload.py` | Additional sensitive-pattern patient and varied timestamps; run after the caseload seed |

Run with the backend virtual environment, for example:

```sh
backend/.venv/bin/python e2e_gui/seed_patients.py --help
```

Use the development API and its matching database. For example, with the
backend running on port 8001 and the database at `/tmp/drill.db`:

```sh
backend/.venv/bin/python e2e_gui/seed_caseload.py --api http://localhost:8001 --db-url sqlite+aiosqlite:////tmp/drill.db
backend/.venv/bin/python e2e_gui/seed_sensitive_caseload.py --api http://localhost:8001 --db-file /tmp/drill.db
```

The caseload scripts resume interrupted runs and fill missing fixture rows.
They reuse the clinician's original seed date and retain the revoked patient’s
note history across retries. The independent patient-only seeder skips
accounts that already exist.

The clinician signs in as `audit-doc` with the synthetic password
`Audit-Doc-2026!x` and a six-digit authenticator code. On first run the
caseload seeder enrolls the clinician through the API and stores the
authenticator's Base32 setup key in an owner-readable file. For SQLite, it
uses the database path with `.caseload-totp.json` appended. Enter its
`secret_base32` value in a local authenticator for the browser drill.
Keep that file private with the disposable database. Both scripts accept
`--mfa-file PATH` to select the same alternative location. An existing,
enrolled clinician requires the original enrollment file.

For a first-entry walkthrough, either register in the application and save
one entry or sign in as the one-day patient. Open Patterns and confirm that
analysis is available. Request a refresh from Question and confirm that the
analysis completes and reports that there is insufficient evidence for a
pattern. If the patient grants access to a therapist, open that patient's chart
and confirm that it shows the same lack of recurring patterns.
