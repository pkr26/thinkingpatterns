# Product validation

Select the candidate commit, supported platforms, and acceptance criteria
before collecting results. The [operator pack](OPERATOR_PACK.md) records
required evidence and approvals for public claims, production deployment,
and participant studies.

## Engineering acceptance

Run the complete backend suite on supported Python versions, SQLite and
PostgreSQL; client suites with their existing coverage thresholds; type and
lint checks; strict crypto/analysis vectors; dependency scans; production
build and native release preflight. Require no new high-severity reachable
dependency issue. A tested tooling mitigation must retain the upstream
advisory and its scope, provenance and review date.

Upgrade the previous production schema with representative legacy journal,
note, revision, recovery and audio records. Verify exact ciphertext and
authenticated opening after upgrade. Also test a fresh migration chain.
Restore an authenticated encrypted real pg_dump into an isolated database;
compare rows, ciphertext, schema head and required constraints. Never run
destructive fixtures against customer databases.

For patient/clinician key changes, test every interruption boundary:
preparation, each server batch, credential commit, lost response, each local
replacement and cleanup. Repeat after process death and fresh login. Test
wrong retry passwords, changed origins, revoked sessions, competing edits,
consent/public-key changes and unavailable storage. Confirm that an old
client cannot write into a completed new-key generation. Saved authored
content and every clinician revision must remain recoverable.

Exercise admission limits, slow request bodies, provider deadlines,
PostgreSQL advisory-lock connection loss and restart revocation hydration.
With the object store unavailable during account/attachment deletion,
confirm durable retries remove the exact objects after recovery and do not
remove a replacement. Prove monitoring alerts fire on sustained synthetic
faults and remain quiet on healthy/boundary cases. Alert delivery requires
a separate operator-controlled drill.

## Native and browser journeys

Record OS, browser, device, build, network profile and tool versions. Cover
Android and iOS release cold boots, screen capture/background shielding,
native microphone acquisition/cancellation, biometric presence, notification
taps, HealthKit permission denial/grant, and supported language changes.
An Android emulator or source pin cannot close an iOS hardware finding.

In each supported browser, verify registration, login/unlock, offline
journal/audio, newer writing during save, history edits/conflicts, safety
plans, questionnaires, recovery, sharing, notes/revisions, credential
changes and deletion. Include reload, multi-tab contention and storage
quota/read/write failures. Use real crypto and persistent storage. Confirm
that displayed save states match actual custody, and that a lost response
offers a recoverable continuation.

With a fresh journal, verify that a single synced entry is enough to request
analysis, that supported local mood history is visible from one check-in,
and that an analysis with insufficient evidence presents an empty state.

Inspect 390px, 768px and desktop layouts at 200% zoom with long English and
Spanish text. Check keyboard focus, labels, live regions, dialog escape,
44px touch targets where applicable and screen-reader task completion.
Automated accessibility checks supplement manual review.

Measure initial bundle size, typing, save, sync, and large-history navigation
on named device and network profiles. Include 1,000- and 10,000-entry
histories. Record latency distributions and task failures. Production
telemetry and laboratory benchmarks measure different conditions.

## Analysis calibration and language safety

Separate direct counts from statistical claims. Repeated qualification on
overlapping windows is a persistence gate, not independent replication.
Register the complete claim family, recompute cadence, missingness,
duplicated-day handling, number of candidate themes and filtering rules.

Use independent generators and frozen held-out seeds for stationary nulls
(independent and serially correlated channels, weekday confounding,
irregular cadence, sparse/duplicate entries, mixed tags and language).
Run the full production update and lifecycle sequence, including candidate
selection, correction and surfacing. Report the per-recompute false-claim
rate and the per-user probability of ever surfacing a false claim over the
specified monitoring horizon, with confidence intervals. Use at least 1,000
independent users per predeclared cell for the confirmatory run, after a runtime
pilot. More may be needed to bound rare errors. Do not tune on the confirmation
cells.

Separately plant known sustained level, association and timing changes;
measure precision, recall, delay and uncertainty calibration against the
generator's truth. Evaluate phrase-cluster precision/recall with an
independently labeled corpus, rather than same-engine replay. Include
negation, irony, idioms, spelling variants, code switching, unknown
languages and truncation. Unsupported language must surface uncertainty.

For a mood-chart estimator change, freeze the observation window, lag
estimator, probability table, candidate family, and persistence rule as one
analysis version. Run `backend/scripts/assess_mood_shift.py` on development
and held-out cohorts to compare chart alarms with cards actually surfaced.
The diagnostic preserves the current per-recompute thresholds and correction.
It compares the shipped lag estimate, the estimate from the starting baseline,
an estimate based on first differences, and the larger of the latter two.
Each comparison uses the same simulated histories within a cohort.
The separate replication cohort can also evaluate a lag estimate that excludes
the newest 21 observations and a version that takes the larger of that estimate
and the first-difference estimate.

The bounded calibration experiment fits one upward probability multiplier for
that guarded estimate on development nulls. Among the fixed grid from 1 to 256
in half powers of two, use the smallest factor meeting both conditions at
nominal cutoffs of .001, .003, .01, and .05. Each null cell needs a 95% upper
bound of at most one newly alerted user per 100. The equal-weighted mean of the
paired net differences across null cells must be at most zero. Test the fixed
factor on a separate seed cohort with `--stage guard-check --cohort guard_holdout`.
Use the subsequent full-pipeline result to assess candidate eligibility for
the next study. This screen samples a small set of operating points for the
declared nulls. Validation of the candidate's probability table and correction
over the complete family remains a separate analysis.

Use the paired per-user probability of any mood-shift card under each
predeclared null as the primary safety endpoint. Report newly alerted and
prevented alerts separately from the net difference. A conservative screen for
a proposed change is a 95% upper bound of one additional alerted user per 100
in every null regime, using the rate of newly alerted users. Evaluate changes
in correct-direction recall and delay only alongside that safety endpoint.
Specify how pre-existing alerts, missing observations, and missed detections
enter the analysis. Report repeated runs on unchanged histories separately from
runs with fresh observations. Validate the probability table for the exact estimator
before selecting a replacement. The code screening results establish synthetic
behavior for the declared generator and horizon. A prospective study on the
frozen candidate must separately estimate user interpretation, false-alert
burden, missed changes, and harms using a prespecified reference and subgroup
plan before supporting clinical-performance claims.

Have qualified English/Spanish reviewers assess crisis-resource copy,
question wording, score interpretation boundaries and comprehension of
observational cards. Generated text remains disabled until its feature,
privacy cost and supported-language safety have independent evidence.
Real STT/translation quality needs a separately consented provider study;
fake-provider tests establish transport behavior only.

## People and independent assessment

Start formative task sessions with at least five patients and five
clinicians in each supported language; record unassisted task success,
failure severity and comprehension of saving, recovery, sharing and
uncertainty. This small sample informs fixes, not population-level claims.
Preregister a later task-success target of ≥90%, no acknowledged-data loss,
and ≥90% correct boundary comprehension, with sample size determined before
the confirmatory study. Institutional/privacy/clinical review determines
whether and how participant research may proceed; see the separate draft
study protocol. Never solicit journal plaintext solely for engineering QA.

Document independent reviewers, the build they assessed, and their findings.
Reviewers can use the [draft study protocol](IRB_STUDY_PROTOCOL.md) and
[scientific references](research.md) to distinguish usability questions
from claims requiring clinical evidence.
