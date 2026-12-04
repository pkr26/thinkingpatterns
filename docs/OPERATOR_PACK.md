# Operator & compliance pack — Fathom

Complete the fields marked `OPERATOR-FILL` and obtain the reviews marked
`LEGAL-REVIEW` for the organization and jurisdiction operating the service.

| Document | What it is | Operator action |
|---|---|---|
| [Privacy policy](PRIVACY_POLICY_TEMPLATE.md) | Plain-language privacy policy mapped to the actual data flows (journal/measure/audio ciphertext, metadata, audit log, therapist linkage, speech/translation processing, export/delete) | Complete `LEGAL-REVIEW`/`OPERATOR-FILL` blanks, legal review, publish; mirror the in-app copy |
| [Data retention schedule](DATA_RETENTION_SCHEDULE.md) | Every retention number found in code/config in one table: what, where, how long, deletion path | Verify against your deployment's actual env values; attach to the RoPA |
| [Subprocessor register](SUBPROCESSOR_BAA_REGISTER.md) | Subprocessor register template (LLM provider, hosting, backup target) with BAA-required flags | Fill per deployment; execute DPAs/BAAs before enabling each processor |
| [Security policy](SECURITY_POLICY.md) | The operator-side security policy: what this repo enforces in code vs. what the operating organization must own (secrets custody, patching, branch protection, monitoring, incident clocks) | Adopt, adapt to your organization, sign |
| [Release security contact generator](../web/tools/securityTxt.mjs) | Fail-closed RFC 9116 release generator | Set the three validated repository variables; tagged release builds fail when contact/canonical/expiry is missing, stale, or placeholder |
| [Data protection impact assessment](DPIA_SKELETON.md) | Signable DPIA template (Art. 35(7) elements from code reality, age-gate control, Art. 36 trigger, signature blocks) | Fill §0 and the risk-table residuals; sign §6 |
| [Incident runbook](INCIDENT_RUNBOOK.md) | Severity ladder, first-five-minutes, breach clocks (GDPR 72h + FTC HBNR 60-day), contact-role table | Fill every `OPERATOR-FILL` contact at deploy time; rehearse |
| [Deployment guide](../deploy/README.md) | Digest-pinned deployment contract, secrets files, branch-protection setup, rollback | Follow; keep digests re-pinned deliberately |

Read the [security residuals](SECURITY_RESIDUALS.md) when completing the
privacy and retention documents. The incident runbook identifies the contacts
needed for an actual restore or security incident. For sites with previous
rehearsals, check [historical scratch volumes](../backup/README.md#restore-rehearsal-storage).
The [offsite setup](../deploy/backup-offsite/README.md) specifies the required
Docker Engine, image store, and Compose versions. The [mobile release guide](../mobile/README.md)
covers signer verification and physical-device acceptance.

## Public-release evidence gate

Every row below is deliberately unchecked. A source checkout cannot prove an
operator identity, public URL, vendor contract, store-console declaration,
clinical workflow, or production drill. The release owner must add a dated,
reviewable evidence link or mark the release blocked; prose such as "done" is
not evidence.

| Done | Release prerequisite | Required evidence | Owner | Evidence link / date |
|---|---|---|---|---|
| [ ] | Legal controller/operator identity, privacy contact, request channel, effective date, jurisdictions, and supervisory-authority details completed | Published policy snapshot and counsel approval | `OPERATOR-FILL` | `OPERATOR-FILL` |
| [ ] | Stable public privacy-policy URL and support URL resolve over valid production TLS | URL capture plus external TLS probe result | `OPERATOR-FILL` | `OPERATOR-FILL` |
| [ ] | Apple/Google app name, subtitle/description, age rating, privacy labels/data-safety answers, voice/HealthKit declarations, screenshots, and reviewer notes match the candidate build | Store-console export and build identifiers, signer verification, and physical-device checks for biometric enrollment, backup, transfer, and secure text entry | `OPERATOR-FILL` | `OPERATOR-FILL` |
| [ ] | Store privacy inventory covers account-linked access/action history and consent-event history (Apple **Product Interaction**) plus linked age-attestation/account-security metadata (Apple **Other Data Types**, or a documented current-taxonomy mapping); Google Data safety answers carry the equivalent disclosures | Dated Store Connect and Play Console exports/screenshots, reviewed against `PRIVACY_POLICY_TEMPLATE.md` and the release build | `OPERATOR-FILL` | `OPERATOR-FILL` |
| [ ] | RFC 9116 contact is staffed and release variables `SECURITY_TXT_CONTACT`, `SECURITY_TXT_CANONICAL`, `SECURITY_TXT_EXPIRES` are set | Successful tagged `build:release`, fetched public file, and monitored-contact test | `OPERATOR-FILL` | `OPERATOR-FILL` |
| [ ] | Every enabled hosting, object-storage, backup, STT/translation, monitoring, or other vendor has region, retention/deletion, subprocessors, DPA, and BAA determination recorded | Completed `SUBPROCESSOR_BAA_REGISTER.md` row plus executed agreements | `OPERATOR-FILL` | `OPERATOR-FILL` |
| [ ] | Audio object storage has a provider/host-native expiry rule no later than `MINDPATTERN_AUDIO_LIFECYCLE_CEILING_DAYS` and backlog alerts route to a human | Provider lifecycle, versioning, replica and object-lock settings, a synthetic expired-object drill, and an alert receipt | `OPERATOR-FILL` | `OPERATOR-FILL` |
| [ ] | Production alert delivery, external TLS probes, backup freshness, and a host-gone off-site restore have been exercised | Timestamped drill log, received page, restored row/schema comparison, incident follow-up | `OPERATOR-FILL` | `OPERATOR-FILL` |
| [ ] | Clinical positioning is supported by completed prospective validity, subgroup/language fairness, qualified Spanish review, and clinician response-workflow/SLA evidence—or all unsupported clinical-performance claims are removed | Approved study/report/SOP references tied to intended use | `OPERATOR-FILL` | `OPERATOR-FILL` |
| [ ] | Qualified reviewers assessed medical-device status, HIPAA/HBNR applicability, research/IRB requirements, and each launch jurisdiction for final intended use/marketing | Signed legal/regulatory memoranda with version/date | `OPERATOR-FILL` | `OPERATOR-FILL` |

Any unchecked row is an explicit release blocker for the affected feature,
claim, integration, or jurisdiction. Keeping a provider disabled or removing a
claim is an acceptable fail-closed outcome; inventing evidence is not.
