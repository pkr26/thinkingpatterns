# November mutation campaign follow-up

The original follow-up scope contains **7,158 controls** across four packages.
The November 14–19 campaign recorded **6,116 survivors**, **369 timeouts**, and
**673 errors**. The original outcomes remain in the
[campaign summary](summary.json) and its compressed ledgers.

The [per-control ledger](follow-up.csv) maps every requested outcome to its
frozen source location, original evidence artifact, follow-up result, and
available verification. Source locations refer to campaign commit
`8e692b8b876ca902c1eb6bf0f7923a008c4c62cf`. A replay can assign a different
instrumentation ID to the same edit.

## Follow-up status

| Package | Original controls | Detected on replay | Detected by typecheck | Equivalent | Superseded | Still open | Pending replay or review |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Backend | 4,147 | 2,825 | 103 | 1,218 | 1 | 0 | 0 |
| Web | 1,019 | 79 | 61 | 822 | 57 | 0 | 0 |
| Mobile | 1,516 | 220 | 218 | 1,049 | 29 | 0 | 0 |
| Therapist portal | 476 | 104 | 32 | 288 | 52 | 0 | 0 |
| Total | 7,158 | 3,228 | 414 | 3,377 | 139 | 0 | 0 |

**Detected on replay** means the historical edit produced a test failure in a
qualified local replay with a passing pristine baseline. **Detected by
typecheck** records a diagnostic from a passing pristine static gate.
**Equivalent** means
the edit has the same behavior within the contract described in its evidence
column. **Superseded** means a tested source change removed the historical edit
site. Still-open outcomes include pending controls, recurring survivors or
timeouts, missing consumer coverage, and results that need an oracle diagnosis.
A timeout or runner diagnostic receives zero kill credit.

Local runtime tests detect **673 of 673** historical error
controls. **0 of 369** historical timeout controls remain open.

## Original evidence

The private release was restored after verifying all 14 asset sizes and
SHA-256 checksums against the [asset index](private-backup-assets.json).
The restore verifier checked 111,124 files and the full 125,982-control
inventory. Every requested control was also matched to the canonical SHA-256
of its original record. The ledger includes diagnostic categories and original
relative paths so the raw evidence can be consulted using the
[private archive restore procedure](RESTORE.md).

The backend’s original errors comprised 649 failures during application import
from pytest setup, 18 missing test selectors, two other collection errors,
and one teardown error. The portal’s original timeouts comprised 78 test
deadlines, 25 instrumentation limits, and six mutation-runner deadlines.

## Changes verified in the working tree

- Backend speech transcription rejects empty or non-object provider responses
  and falls back to finite retry delays for malformed retry headers. Tests cover
  stable application startup, wire schemas, and bounded analysis completion.
- Mobile changes cover request deadlines, stale saved-entry receipts, restored
  offline queue metadata, measure pagination, state generations, and recording
  replacement. Focused tests also verify that late storage reads cannot
  restore a deleted entry’s version or encryption-binding mark.
  Account erasure keeps its original session scope across native storage
  waits. Retrying a prior account's cleanup preserves the replacement
  account's write access and username-keyed data.
  Native recording stop failures now discard incomplete audio. Progress
  results are bound to the credential scope that started them, and
  retired editors refuse stale writes and gestures.
  History paginates from the current cursor after a reload, questionnaire
  controls recover when a retained screen reappears. A feedback attempt
  can reopen after an account switch once it has settled before dispatch,
  and attempts that reached storage keep their duplicate-write protection.
  The sharing screen waits for a successful consent read before showing
  an empty list.
- Web changes make several bounded iterations explicit and strengthen response
  completion, offline queue, draft custody, and durable state-generation tests.
  Download deadlines now cover alternate fetch responses, a failed native
  microphone stop leaves the recorder usable, and a pending safety-plan
  read cannot publish after its vault is replaced.
  Pending questionnaire reads retry after mount replay and discard
  responses owned by a replaced account.
- The portal settles header waits on timeout or session retirement, releases
  response abort listeners, and relinquishes obsolete IndexedDB connections.
  Regressions cover late responses, storage clearing, browser history,
  pagination, base64 decoding, bounded chart highlighting, and a visible
  local storage failure when recording a note conflict fails. Draft switching
  keeps the displayed state and encryption key with their original context.
  Leaving a triage scan also retires a pending patient-key unwrap or decrypt.
  Late keys are wiped, and late plaintext cannot advance the current
  patient's snapshot generation. App lifecycle tests verify overlapping
  sign-ins, key wiping after a failed replacement, and a visibility
  callback whose host document has been removed.
  Each replacement session now starts with a fresh caseload, pairing code
  form, and security view. Overlapping roster requests and retired triage
  operations cannot republish obsolete data.

## Validation

- Backend full suite passed **3,725 tests** with ten skipped. Coverage
  reached **98.05%**. Uncached mypy and Ruff passed for the reviewed changes.
- Web full suite passed **2,980 tests** with six skipped. Line coverage was
  **99.81%** and typechecking passed.
- Mobile full suite passed **6,600 tests** with one skipped. Line coverage
  was **99.78%** and typechecking passed.
- Portal full suite passed **1,621 tests** with one skipped. Line coverage
  was **99.28%** and typechecking passed.
