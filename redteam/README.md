# Red-team campaign harness

Executable attack harnesses for the security audits (2026-09-16 through
2026-09-20). The original per-finding reports were removed in the
production cleanup; the remediations live on as regression pins in the
backend/mobile test suites, and the full audit history is preserved in git
history (commits tagged 2026-09-16 .. 2026-09-21). Run everything:

```bash
bash redteam/run_all.sh
```

| Script | Audits | What it attacks |
|---|---|---|
| `a_crypto.py` | A1, A4, A5, A6 | processing-session keystore, KDF downgrade, nonce seam, AAD corpus generation |
| `b_auth.py` | B1–B3 | verifier replay, token forgery, rate-limit evasion, enumeration/timing |
| `c_api.py` | C2, C3 | DoS amplification, logic abuse, the phi=1.0 recompute crash |
| `c1_multiworker.py` | C1 | live `uvicorn --workers 2` (port 8971): rate/quota/keystore fragmentation |
| `d_llm.py` | D1, D2 | sanitizer corpus, fake-LLM egress/consent/hang endpoint |
| `e_crisis.py` | E1, E3 | crisis bypass corpus (Python engine + corpus export), clinical boundary |
| `e2_brain.py` | E2 | adversarial corpora vs `brain.update` |
| `g_infra.py` | G1–G3 | backup config, supply chain, fail-closed boots, hygiene |
| `h_privacy.py` | H1–H3 | metadata inference, export, erasure |
| `../mobile/redteam/f_mobile.test.ts` | E1-TS, A2, A3, A4-TS, A6-TS, F1, F2, F4 | real mobile modules under vitest |

The harness writes verdicts to ignored `results/*.json` files. The tracked
`aad_corpus.json` and `crisis_corpus.json` cases also live in `shared/vectors.json`
as `aad_edge_cases` and in `shared/crisis_phrases.json` as `redteam_corpus`.
The backend, mobile, and portal test suites replay these cases in CI. To refresh
the tracked fixtures, regenerate them in `results/corpus/` and review the diff
before copying them into place. The harness uses disposable in-process or
localhost servers.

Harness health notes (2026-09-18 round 2): the shared `make_settings` now
uses a per-process temp FILE sqlite (in-memory gave every pool connection
its own empty database since the Alembic-first startup — `/auth/register`
500'd with "no such table"); `direct_insert_entry` writes tz-aware
`received_at`; `e2_brain.py` imports `common` before `app.*` (sys.path
bootstrap).

## Backend utility and probe tests

The reusable utility/probe contracts live in
`automatic_backend_script_oracles.py`, with published runtime fixtures under
`automatic_backend_contracts/`. They exercise actual CLI protocols,
cryptographic generation, corpus behavior and bounded work. Run them directly:

```sh
cd backend
MINDPATTERN_ENV=development .venv/bin/python -m pytest \
  ../redteam/automatic_backend_script_oracles.py -q
```

The deployment, public-schema and statistics fixtures under
`tools/tests/fixtures/` are consumed by the regular tooling suite. Follow the
[development guide](../docs/development.md#validation) for their pytest invocation.
