# Security regression tests

The scheduled workflow checks authentication, cryptography, privacy, storage,
and application behavior using synthetic data. CI publishes the results as
artifacts. Local verdicts are written to the ignored `redteam/results/`
directory. The security register explains the findings that CI accepts.
[Workflow](../.github/workflows/redteam.yml) · [Security risk register](../docs/SECURITY_RESIDUALS.md)

The backend and client suites also consume the checked-in test cases. When
changing a case, keep the shared AAD vectors and crisis corpus aligned with
their counterparts here. [Shared vectors](../shared/vectors.json) ·
[Shared crisis corpus](../shared/crisis_phrases.json)

The backend script regression tests run from the backend directory:

```sh
cd backend
MINDPATTERN_ENV=development .venv/bin/python -m pytest ../redteam/automatic_backend_script_oracles.py -q
```

See the [development guide](../docs/development.md#validation) for the
application and repository test commands.
