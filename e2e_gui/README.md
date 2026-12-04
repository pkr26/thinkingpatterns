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

Each script documents its arguments and synthetic credentials. Use a fresh
database for each drill because the seeders skip existing accounts.

For a first-entry walkthrough, either register in the application and save
one entry or sign in as the one-day patient. Open Patterns and confirm that
analysis is available. Request a refresh from Question and confirm that the
analysis completes and reports that there is insufficient evidence for a
pattern. If the patient grants access to a therapist, open that patient's chart
and confirm that it shows the same lack of recurring patterns.
