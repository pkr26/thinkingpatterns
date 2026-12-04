# Fathom security review, second pass

**December 4, 2026 · Commit `a3917cecb2ffa962b3de2a6565a25779954c2e99`**

This pass identified **15 additional findings**, with one high, eight medium, and six low remediation priorities. The highest-priority new finding concerns the Android journal encryption key. The app promises that changing biometric enrollment forces password unlock. Its pinned native library creates a key with a different authentication policy. The next priorities are deletion of encrypted recordings, recovery of missing audit evidence, and separation of release signing from dependency installation. The original review's clinician MFA, restore isolation, and database privilege findings also remain priorities. [First review](security-review-2026-12-04.md)

The findings below identify the prerequisite, the data or assurance at risk, and what would close the issue. The evidence comes from the named commit, rebuilt browser distributions, cached mobile test packages, isolated databases, public advisories, and two pinned public container images. Production access, clinical records, and production signing credentials were outside this assessment.

## Findings

### 1. High priority · Android biometric re-enrollment may preserve access to the journal key

When a user opts in, the app stores the account's actual data key through the native keychain and requests protection tied to the current biometric set. The Android AES and RSA implementations in the pinned library allow a five-second authentication window. On Android 11 and later they explicitly authorize both strong biometrics and the device credential. Android's enrollment-invalidation guarantee applies to keys configured for per-use biometric authentication. A person who can change enrollment on the device could therefore retain a path to local journal access. The policy mismatch is visible in source. Its effect on a production handset remains unverified. [Application key storage](../mobile/src/biometricUnlock.ts#L36) · [App's enrollment guarantee](../mobile/tools/DEVICE_VERIFICATION_CHECKLIST.md#L30) · [Pinned Android key implementation](https://github.com/oblador/react-native-keychain/blob/v10.0.0/android/src/main/java/com/oblador/keychain/cipherStorage/CipherStorageKeystoreAesGcm.kt#L161) · [Android Keystore enrollment rules](https://developer.android.com/reference/android/security/keystore/KeyGenParameterSpec.Builder#setInvalidatedByBiometricEnrollment(boolean))

**Fix and acceptance.** Bind key use to an individual strong biometric authentication and require the Fathom password to replace an invalidated key wrap. On supported physical devices, use a synthetic journal to verify that changing enrollment makes the old wrap unusable and the password can establish a new one.

### 2. Medium · Versioned S3 storage can retain a recording after deletion succeeds

The worker deletes the object by key and acknowledges the deletion after a successful response. On a bucket with versioning enabled, this ordinarily creates a delete marker. An older version can remain available to an identity with version-read permission. The app inventories current objects, so its reconciliation cannot establish when old versions expire. This concerns encrypted audio. Actual retention depends on bucket lifecycle, replication, and any retention locks. [S3 deletion and inventory](../backend/app/services/audio_store.py#L191) · [Deletion acknowledgment](../backend/app/services/audio_store.py#L737) · [Operator lifecycle guidance](../deploy/README.md#L94) · [Amazon S3 deletion semantics](https://docs.aws.amazon.com/AmazonS3/latest/userguide/DeletingObjectVersions.html)

**Fix and acceptance.** Choose a bucket configuration that meets the published retention window. For a versioned bucket, explicitly cover noncurrent versions and replicas. Confirm against a synthetic recording's version history that all covered copies expire on schedule.

### 3. Medium · A hard stop during a local audio write can leave ciphertext outside retention

The local writer creates a temporary sibling, atomically renames it, and normally removes leftover scratch data during cleanup. A process or host stop before rename can leave the temporary file. The inventory only discovers final files ending in `.enc`, and the deletion queue addresses the final object key. Unless the host independently expires these temporary files, encrypted audio and its identifying path can outlive the recording. [Local inventory](../backend/app/services/audio_store.py#L400) · [Temporary write](../backend/app/services/audio_store.py#L431) · [Deletion target](../backend/app/services/audio_store.py#L719)

**Fix and acceptance.** Reconcile stale temporary files after a safe writer grace period. A disposable retention fixture should show that expired scratch files disappear, active writes finish, and unrelated files are preserved.

### 4. Medium · Readiness can recover while a patient's independent audit evidence is still missing

The database commit can succeed before the independent audit-journal append fails. The app records the failure and discards the staged append. A successful append for a different patient can then restore global journal health. If the first patient's independent checkpoint stays behind, a later restore can be refused. The database audit chain and failure metric still provide evidence. The problem is lost independent evidence and a misleading recovery signal. [Append and health handling](../backend/app/api/_audit.py#L587) · [Restore checkpoint validation](../backend/app/recovery.py#L163) · [Monitoring alert](../deploy/monitoring/alerts.yml#L174)

**Fix and acceptance.** Persist pending journal writes with the database transaction and replay them in order per patient. Keep the readiness or lag indicator degraded until each affected patient's independent evidence catches up. Verify this in a two-account recovery fixture.

### 5. Medium · A canceled translation request can release the consent lock while plaintext is still being processed

The server checks current consent under an account lock. It then dispatches the transcript to a synchronous worker that starts its own asynchronous HTTP call. If the server actually cancels the waiting request, the lock can be released while the running thread continues. A withdrawal can then complete while previously admitted translation work is still active. This requires the optional translation feature, valid consent at admission, and actual server-side cancellation. No patient transcript or external provider was used for this review. [Consent lock](../backend/app/api/audio.py#L283) · [Worker dispatch](../backend/app/services/stt.py#L424) · [Provider client](../backend/app/services/llm.py#L497) · [Python worker cancellation semantics](https://docs.python.org/3/library/concurrent.futures.html#concurrent.futures.Future.cancel)

**Fix and acceptance.** Await the asynchronous provider client in the consent-lock scope and await its local cleanup before releasing the lock. A local mock should confirm lifecycle ordering during cancellation. Document the provider's handling of data it has already received.

### 6. Medium · A mobile storage key reveals that a sensitive questionnaire answer triggered a check-in

When PHQ-9 item 9 triggers the support dialog, online or offline, the app stores a throttle record. Its value is encrypted, but the database key contains the trigger name and the account ID. Someone able to read that app-private database can infer that the safety flow was triggered without decrypting the timestamp or questionnaire. The exact answer and score remain encrypted. [Questionnaire logic](../mobile/src/screens/MeasuresScreen.tsx#L328) · [Account-scoped key name](../mobile/src/accountStorage.ts#L53) · [Encrypted storage write](../mobile/src/secureStore.ts#L142)

**Fix and acceptance.** Keep trigger and timestamp inside a neutral encrypted record whose presence does not itself reveal endorsement. Remove the old keys on migration and preserve independent throttling of the two safety prompts. Compare storage names for synthetic accounts with different answers.

### 7. Medium · Release verification grants signing identity to dependency installation and tests

The tagged release verification job grants the whole job permission to request an OIDC token. It installs dependencies and runs project code in the same job that signs release artifacts. If a dependency or build step is compromised, it can exercise the same workflow signing identity accepted by the documented verifier. Workflow and tag restrictions still limit that identity. [Job permissions](../.github/workflows/release.yml#L43) · [Dependency installation](../.github/workflows/release.yml#L97) · [Signing step](../.github/workflows/release.yml#L175) · [Release verification policy](../deploy/README.md#L152) · [GitHub Actions OIDC permissions](https://docs.github.com/en/actions/reference/security/oidc)

**Fix and acceptance.** Give the build and test jobs read-only permissions. Put signing in a separate job with a small set of vetted steps, authenticated build provenance, and an independently checked artifact digest. Verify which jobs can request a signing identity on a release tag.

### 8. Medium · Release publication can finish before the secret scan on the release tag

The general CI workflow scans for secrets on the tag. The publication job waits for its own verification, image, PostgreSQL, and integration jobs. The tag's secret scan is in a separate workflow and is absent from that dependency list. A failed, canceled, or delayed scan therefore need not block publication under the repository configuration. Live organization rules could impose additional controls. No exposed secret was identified by this finding. [Secret-scanning job](../.github/workflows/ci.yml#L950) · [Publication prerequisites](../.github/workflows/release.yml#L625)

**Fix and acceptance.** Make a successful scan of the exact release commit a required publication dependency. Verify from the workflow graph that a missing, canceled, or failed result prevents publication.

### 9. Medium · iOS release builds can accept React Native binaries without a verified content digest

The pod lock selects prebuilt React Core, React Native dependencies, and Hermes. Their pinned upstream helpers can proceed when a remote checksum is unavailable, and some cached files can be reused directly. TLS and locked podspecs provide partial assurance. A compromised cache or artifact source could still supply unexpected binary content. There was no evidence of altered binaries. [Locked native packages](../mobile/ios/Podfile.lock#L1942) · [React Native checksum helper](https://github.com/facebook/react-native/blob/v0.87.1/packages/react-native/scripts/cocoapods/utils.rb#L757) · [React Core cache handling](https://github.com/facebook/react-native/blob/v0.87.1/packages/react-native/scripts/cocoapods/rncore.rb#L400) · [Hermes checksum helper](https://github.com/facebook/react-native/blob/v0.87.1/packages/react-native/sdks/hermes-engine/hermes-utils.rb#L228)

**Fix and acceptance.** Pin a reviewed SHA-256 digest or signed attestation for each binary, verify fresh and cached copies, and stop the release build when verification cannot complete.

### Additional findings with narrower prerequisites

| Priority | Issue and evidence | Fix and acceptance |
|---|---|---|
| Low | The Android release build checks that the configured keystore file exists. It accepts a mistakenly selected debug key, which is tracked in this repository. The practical risk is direct APK distribution under the wrong signing identity. The production signer was unavailable. [Gradle signer check](../mobile/android/app/build.gradle#L169) | Require the expected certificate fingerprint from an independent release setting. Verify the APK signer or AAB upload signer for the chosen distribution channel. |
| Low | A queued-audio share writes a separate bundle under iOS Documents. Canceling the share or later syncing the queued upload can leave the bundle. Audio stays encrypted, but the username, account ID, time, and duration are readable and the file can be eligible for backup. Explicit account cleanup removes the scoped directory. [Storage location](../mobile/src/audioQueue.ts#L41) · [Export and cleanup](../mobile/src/audioQueue.ts#L302) · [Apple file-system guidance](https://developer.apple.com/library/archive/documentation/FileManagement/Conceptual/FileSystemProgrammingGuide/FileSystemOverview/FileSystemOverview.html) | Give share copies a bounded lifetime in backup-excluded storage. Verify cleanup after cancellation and completed sharing while preserving the user's only queued recording. |
| Low | The Android manifest disables cloud backup and declares no explicit device-to-device transfer exclusions. Android documents manufacturer-dependent transfer behavior for Android 12 and later. A user-authorized device migration could carry app-private metadata. The emulator confirmed the flag. Device transfer was untested. [Manifest](../mobile/android/app/src/main/AndroidManifest.xml#L12) · [Android backup and transfer rules](https://developer.android.com/identity/data/autobackup#EnablingAutoBackup) | Add explicit device-transfer exclusions for sensitive storage. Verify on supported manufacturers that the new device requires fresh unlock and contains no sensitive storage labels. |
| Low | Subresource integrity covers the directly referenced browser entry assets. The rebuilt patient site also loads 16 other JavaScript chunks, and the portal loads one additional chunk for MFA enrollment. These lack independent browser-enforced digest checks. This matters when an individual deployed chunk can be altered while trusted HTML and entry bundles stay intact. [Patient build stamping](../web/tools/add-sri.mjs#L54) · [Portal build stamping](../portal/tools/add-sri.mjs#L54) | Apply integrity protection to sensitive lazy-loaded modules or include them in integrity-checked entry bundles. Verify the emitted import graph and the behavior of supported browsers. |
| Low | Independent audit checkpoints retain an account identifier, sequence, and timestamp beyond the access-log window described in the privacy template. The retained head serves a deliberate integrity purpose. The user-facing template omits its separate retention rule. [Privacy template](../docs/PRIVACY_POLICY_TEMPLATE.md#L135) · [Database checkpoint](../backend/app/models.py#L813) · [Journal compaction](../backend/app/api/_audit.py#L928) | Describe retained fields, purpose, and lifetime in the deployed policy. Verify the disclosed schedule against both stores. |
| Low | An unusual database failure in post-commit audio cleanup can include SQL-bound deletion-job identifiers in a traceback. The affected query filters internal cleanup IDs. The deployed log handler and its retention determine exposure. [Exception logging](../backend/app/deps.py#L133) · [Bound identifiers](../backend/app/services/audio_store.py#L698) · [Database engine settings](../backend/app/db.py#L117) | Hide bound parameters and record the operation and exception class in logs. Use a synthetic failure to verify actionable diagnostics without identifiers. |

## Dependency and container review

Queried OSV by exact version for **424 package coordinates**, comprising 381 distinct Maven coordinates and 43 RubyGems coordinates. Three of the 177 Maven coordinates on Android's locked release runtime classpath matched an advisory. Another 19 Maven coordinates matched only in other Gradle configurations, and three Ruby packages matched in the iOS build toolchain. The inventory contains **118 package–advisory pairs covering 77 distinct advisories and 25 affected coordinates**. An advisory may recur across packages. These counts represent version matches. Input reachability, release shrinker behavior, and installed production binaries require separate evidence. [Full advisory inventory](security-review-2026-12-04-dependencies.csv) · [Android app lockfile](../mobile/android/app/gradle.lockfile#L202) · [iOS Ruby lockfile](../mobile/ios/Gemfile.lock#L8) · [OSV query method](https://google.github.io/osv.dev/post-v1-querybatch/)

| Android release runtime package | Locked version | Advisory and first fixed version |
|---|---|---|
| Gson | 2.8.6 | CVE-2022-25647, Java deserialization, fixed in 2.8.9. [Gson release](https://github.com/google/gson/releases/tag/gson-parent-2.8.9) |
| Guava Android | 33.3.1-android | CVE-2026-102554, resource consumption during Java deserialization, fixed in 33.7.2-android. [Guava release](https://github.com/google/guava/releases/tag/v33.7.2) |
| Apache Commons IO | 1.4 | CVE-2021-29425, path normalization, fixed in 2.7. [Apache security advisories](https://commons.apache.org/proper/commons-io/security.html) |

Prioritize compatible upgrades for those three packages and trace their callers in the signed, optimized app. A separate review of the iOS QuickCrypto build identified pinned OpenSSL 3.6.2. It falls in the affected range for CVE-2026-45447, fixed in 3.6.3. The inspected app code did not establish a path to the affected PKCS7 verification function. This is a separate iOS component outside the CSV. [QuickCrypto pin](../mobile/tools/dependency-patches/react-native-quick-crypto/QuickCrypto.podspec#L33) · [OpenSSL advisory](https://openssl-library.org/news/secadv/20260609.txt)

Two public Linux/amd64 container images were inspected without running their contents. Each child manifest was resolved from its SHA-256-verified index. Trivy 0.77.0 used the December 4 advisory database, updated at 07:08 UTC.

| Pinned component and amd64 manifest | Result |
|---|---|
| Offsite rclone, `sha256:a7f13599ae79933ee3e03c406f9a01578fafc432c5d2183e6a9c949b79c1f563` | 22 Alpine 3.25 packages inventoried, with zero distro advisory matches. Trivy lacked end-of-life metadata for this release. The rclone binary yielded 240 Go package records. [Image pin](../deploy/backup-offsite/docker-compose.yml#L42) · [Alpine security feed](https://secdb.alpinelinux.org/v3.25/) |
| Monitoring Alertmanager, `sha256:7c1b32d9208fcf49328c4c60eb95327814e38c8d7887d73cc0dbc634fc57e1ef` | 128 Go package records in Alertmanager and 114 in amtool. BusyBox is present, but distro package revisions could not be inventoried. OS vulnerability status remains unknown. [Image pin](../deploy/monitoring/docker-compose.yml#L37) · [Trivy coverage](https://trivy.dev/docs/latest/guide/coverage/os/alpine/) |

Across all three Go binaries the scanner found zero high or critical matches and one common unranked advisory on `golang.org/x/crypto` v0.58.0. It concerns deprecated OpenPGP packages. The Go function-name tables contained other functions from this module in every executable, with zero names from the affected OpenPGP packages. [Go vulnerability database](https://pkg.go.dev/vuln/GO-2026-5932)

## Checks completed

| Surface | Result and scope |
|---|---|
| Database and API | 17 selected integration cases passed on isolated PostgreSQL 16.15, including roles, consented clinical access, session logout, audit, and encrypted export. The application migration also completed on a separate empty PostgreSQL database and persisted revision `b8f2c4a6d9e1` at head. Twelve additional voice and attachment cases passed on isolated SQLite with mocked providers. |
| Native applications | 180 mobile unit tests and 25 static native release checks passed. Five XCTest cases passed on a fresh iOS 27.2 simulator using a cached Release simulator build. Nine instrumentation checks passed on a fresh Android 15 emulator using cached debug APKs. These exercised normal platform controls, including iOS app-switcher privacy and Android screen-capture protection and cleartext-traffic policy. Store-distributed binaries and hardware biometric changes were outside these runs. |
| Browser distributions | Rebuilt both production frontends from the reviewed source. All three integrity hashes on each entry page matched the emitted files. Both built entrypoints passed the repository's isolated Chrome 158 startup checks, including inline-style and referrer controls. No source maps appeared in the output. [Browser checks](../tools/browser-startup.mjs) |
| Build inputs | All 66 external action references inspected across four workflows were pinned to full commits. Gradle verification metadata included SHA-256 values for 2,043 artifact entries. All 925 mobile, 239 portal, and 230 patient-web registry entries inspected in the npm lockfiles included integrity metadata. |

## Deployment evidence still needed

| Open question | Evidence that would resolve it |
|---|---|
| Which published artifacts enforce the mobile controls? | Store-distributed build identifiers and signing certificates, plus normal enrollment, transfer, backup, and lock-screen checks on representative physical devices using synthetic accounts. |
| Does deletion meet the published window at every storage layer? | Redacted bucket versioning, lifecycle, replication, object-lock and backup policies, plus a synthetic object's expiry evidence and the local volume's stale-file cleanup policy. |
| Can releases publish only after every required check and signature? | Effective GitHub organization rules, tag protections, signing-job permissions, and attestations for one published release. |
| Which identities can read patient data, logs, backups, and independent audit evidence in production? | Effective IAM grants, database roles, network and ingress configuration, log processor settings, and the outcome of a synthetic recovery drill with the deployed alert routing. |
| What does a speech or translation provider retain after normal use or cancellation? | The configured provider's retention terms, redacted service settings, and lifecycle evidence from a staging integration using synthetic text. |

The two reports cover a single source revision. A production assessment also needs the independently managed settings, distributed binaries, and operating evidence above.
