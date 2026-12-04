# Security residuals

## Standing security test findings

The [scheduled security workflow](../.github/workflows/redteam.yml) checks
the finding identifiers below. Review the rationale and update the workflow
when a control changes.

| Finding | Exposure and controls |
| --- | --- |
| `B1.verifier-replay` | The login verifier is password-equivalent. TLS protects it in transit and online rate limits restrict guesses. Logout revokes the current bearer. Changing the underlying credential ends reuse of a disclosed verifier. Clinician patient access also requires MFA. |
| `A2.offline-oracle` | A holder of encrypted data and the corresponding password envelope can test password guesses offline. Shipped clients derive the master key with PBKDF2-HMAC-SHA256 at 600,000 iterations. Device protection and strong passwords limit exposure. UI throttling applies only within the app. |
| `H1.metadata-inference` | The service can see account names, entry dates, ciphertext sizes, and sharing and access events. These fields can reveal activity patterns even when content remains encrypted. The privacy policy must disclose this metadata and its retention. |

## Cryptographic and session boundaries

- A requested server recompute gives the API process a short-lived data key. Decryption exposes plaintext to that process, its host and runtime memory. Owned byte buffers can be cleared, while garbage-collected strings and decoder buffers can remain until reclaimed. On-device analysis avoids sending the key for that operation.
- Pairing relies on the patient and clinician comparing the displayed values out of band. Revocation stops future API access, but a recipient can retain previously obtained plaintext, ciphertext or keys. Changing a password can rewrap the existing data key. An explicit data-key rotation is a separate operation. [Architecture](architecture.md)
- A single active API process per database owns processing sessions, live rate counters and lifecycle locks. Restarting it discards in-flight processing keys and resets in-memory counters. Durable bearer revocations survive restart.
- Clinicians who lose both their authenticator and all backup codes need operator assistance. Planned TOTP wrapping-key rotation can use an uncompromised previous key during re-enrollment. A suspected compromise requires the credential reset procedure. [Incident runbook](INCIDENT_RUNBOOK.md#rotating-purpose-split-and-audit-keys)

## Mobile transport residuals

The native app supports operator-selected HTTPS servers. Android release
builds use system trust anchors. iOS relies on platform TLS trust, including
user-trusted certificate profiles. The app binds each session to its issuing
server. An unlocked device and trusted platform remain part of the security
boundary. Enabling biometrics permits journal unlock by someone who can
obtain a successful device biometric prompt.

## Mobile plaintext voice-scratch boundary

Recording and playback use plaintext in native audio buffers and in the
app-private cache. The client removes its recording and playback scratch
files after normal use and scrubs its known recording and playback roots
during cold startup, account erasure, and server changes. A terminated
process cannot clean a file until it runs again. Device data protection
governs that interval. Verify the cache directories on supported devices
when upgrading the native audio dependency.

## Patient deletion destroys therapist notes

Deleting a patient cascades to clinician notes and their historical revisions
in the live database. A deployment that uses these notes as clinical records
must resolve its retention obligations with its privacy and clinical leads
before enabling that use. Revoking a sharing grant leaves clinician-authored
notes available to their author. [Retention schedule](DATA_RETENTION_SCHEDULE.md)

## Deployment and retention

- Separate speech and translation providers can receive plaintext when the feature is enabled and the patient consents. The operator must document actual provider retention, deletion, and processing terms. [Subprocessor register](SUBPROCESSOR_BAA_REGISTER.md)
- Account deletion leaves security and access records subject to their configured retention (the access-log default is 730 days). Pseudonymous audit checkpoints have a distinct lifetime. [Privacy policy template](PRIVACY_POLICY_TEMPLATE.md)
- Registration can reveal whether a public username is available. Rate limits constrain online abuse but cannot establish an individual's identity or enforce a one-person account limit.
- Browser memory, trusted page delivery, and open-tab offline behavior are additional boundaries for the web clients. [Web threat model](WEB_THREAT_MODEL.md)

## Dependency review

The iOS build uses CocoaPods, whose dependency range currently keeps
ActiveSupport on 7.x. The CocoaPods build loads the upstream correction for
CVE-2026-126080. A version-only scan can still match the advisory. Review
the backport and rerun its regression when updating the Ruby lockfile.
[Backport](../mobile/ios/active_support_inflector_fix.rb) ·
[Build integrity tests](../mobile/tools/test_ios_dependency_integrity.rb)

The offsite worker mounts only the static rclone executable from its donor
image. Its shell and C runtime come from the Debian API image. Review open
dash and glibc vendor advisories when repinning the API image. An advisory
that depends on executing crafted shell code needs a different reachability
assessment from one affecting runtime code used by the API. For Go advisory
GO-2026-5932, check whether the shipped binaries contain the affected
OpenPGP functions when updating rclone or Alertmanager.
[Offsite setup](../deploy/backup-offsite/README.md) ·
[Debian dash tracker](https://security-tracker.debian.org/tracker/source-package/dash) ·
[Debian glibc tracker](https://security-tracker.debian.org/tracker/source-package/glibc)
