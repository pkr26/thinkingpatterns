# Fathom security review

**December 4, 2026 · Commit `a3917cecb2ffa962b3de2a6565a25779954c2e99`**

I found **3 high, 11 medium, and 3 low** security issues in the local Fathom repository. Address the clinician MFA session issue before relying on MFA for patient access. Isolate the temporary restore database before the next rehearsal using production data. Separate the service database credentials on deployments initialized with the supplied Compose configuration.

This was a source, configuration, and local regression review of the API, patient web and mobile apps, therapist portal, deployment, and backup recovery procedures. The workspace supplied a repository and historical test evidence. I ran existing tests with synthetic fixtures and inspected current code for the findings. Production configuration, accounts, traffic, logs, physical devices, and backups were outside the assessment. Actual exposure and incident history remain unknown. Severity reflects the prerequisites and likely impact for this application.

## High priority

### 1. Clinician sessions created before MFA enrollment inherit clinical access

With therapist sharing enabled, a still-valid password-only session can gain clinical privileges when a different session enrolls the same account in MFA. The clinical authorization check reads the account's enrollment flag. Enrollment changes that flag while preserving the session generation. The existing regression suite even expects the original registration bearer to gain pairing access. The default session lifetime is 24 hours. For a linked caseload, identifiers, usernames, and relationship details are directly readable. Journal content has an additional encryption boundary. [Clinical gate, line 374](../backend/app/deps.py#L374) · [Enrollment, line 2801](../backend/app/api/account.py#L2801) · [Regression expectation, line 333](../backend/tests/test_independent_security_controls_2026_10_04.py#L333) · [Caseload fields, line 1216](../backend/app/api/therapist.py#L1216)

**Fix and verification.** Record successful MFA on the individual session. Retire prior sessions on factor changes, and issue an elevated session to the client that completed the challenge. Verify that a second, pre-enrollment session remains barred from clinical routes after enrollment.

### 2. Backup rehearsal exposes its temporary database to neighboring containers

The standard rehearsal loads a real database snapshot into a temporary PostgreSQL instance using a fixed administrator password present in the repository. The script publishes no host port, but starts the database on Docker's default bridge. Where bridge peers can communicate, another workload on that bridge can reach the database for the duration of the drill. The snapshot includes account and relationship metadata, credential records, and encrypted journal data. This finding concerns the ordinary rehearsal path. The quarantined replacement-database procedure follows a different path. [Temporary database, line 228](../backend/scripts/rehearse_restore.sh#L228) · [Snapshot import, line 253](../backend/scripts/rehearse_restore.sh#L253) · [Docker bridge networking](https://docs.docker.com/engine/network/drivers/bridge/)

**Fix and verification.** Run the temporary database with `--network none`, use its local PostgreSQL socket through `docker exec`, and remove the fixed credential. With a synthetic snapshot, verify the container's network mode and that the complete restore and schema checks succeed.

### 3. API and backup services share the PostgreSQL bootstrap superuser

On a fresh database initialized by the supplied Compose deployment, the official PostgreSQL image gives the configured bootstrap user superuser privileges. The API connects as that user, and the optional backup worker receives the same password for its checks and dumps. Compromise of either credential can therefore permit cluster-wide modification or deletion, including of application data and database-resident audit records. An existing installation may have separately changed its roles. [Database initialization, line 192](../docker-compose.yml#L192) · [API connection, line 47](../backend/docker-entrypoint.sh#L47) · [Backup connection, line 370](../docker-compose.yml#L370) · [Official PostgreSQL image](https://github.com/docker-library/docs/blob/master/postgres/README.md#postgres_user)

**Fix and verification.** Give the running API a restricted application role and the backup service a read-only dump role with access to the quarantine-status check. Keep migration and disaster-recovery privileges in separate jobs. Confirm the runtime roles lack superuser and role-management privileges and that ordinary operation, migrations, and backup checks still succeed with their respective roles.

## Medium priority

### 4. Note migration can overwrite historical clinical revisions

The API promises immutable note revisions. Its key-migration operation checks clinician ownership, password verification, version, and ciphertext length, then overwrites each historical revision in place. Equal length does not establish equal content. The owning clinician or a faulty authenticated client can invalidate the original history. A client with the note key can also change readable historical text while retaining its original revision identity. For a batch covering multiple patients, only the first patient's audit chain records the operation. [Documented guarantee, line 103](../docs/architecture.md#L103) · [Migration checks, line 2348](../backend/app/api/therapist.py#L2348) · [Revision replacement and audit, line 2504](../backend/app/api/therapist.py#L2504)

**Fix and verification.** Preserve original revisions and append separately identifiable migrated representations. Bind the migration to an authorized key transition and audit every affected chart in the transaction. Verify that original revision evidence survives migration and that each patient in a multi-chart batch receives an audit event.

### 5. MFA enrollment can replace an active factor or its backup codes

Setup checks enrollment before waiting for credential verification and the account lock. Its eventual write can overwrite a factor confirmed by an overlapping request. Confirmation also accepts an already-enabled enrollment with a matching secret and a still-valid authenticator code, even if that code was already consumed. It then replaces the full backup-code set. Both operations require a valid clinician session and password verifier. The backup-code case additionally requires a code within its acceptance window. [Setup check, line 2679](../backend/app/api/account.py#L2679) · [Setup write, line 2712](../backend/app/api/account.py#L2712) · [Confirmation and code replacement, line 2800](../backend/app/api/account.py#L2800)

**Fix and verification.** Enforce pending-to-enabled transitions and monotonic code consumption in the database write. Give backup-code regeneration its own fresh-factor check. Verify that repeated confirmation preserves existing backup codes and that concurrent setup cannot disarm a successfully confirmed factor.

### 6. A queued destructive request can commit after logout returns

Ordinary logout durably revokes the individual bearer ID. Some write paths authenticate before waiting for an account lock, then check only account activity and its session generation. A previously authorized entry deletion can consequently commit after logout. Account deletion has the same gap, although it additionally requires the verifier or an action-specific proof. New requests with the revoked bearer are refused at admission. [Logout, line 806](../backend/app/api/auth.py#L806) · [Entry mutation check, line 299](../backend/app/api/entries.py#L299) · [Account deletion, line 2587](../backend/app/api/account.py#L2587)

**Fix and verification.** Recheck durable revocation of the specific bearer under the lock protecting each sensitive write. The processing-session endpoint already does this. Verify that logout winning the lock leaves the entry or account intact and that a separate valid session keeps working. [Existing revocation check, line 289](../backend/app/api/insights.py#L289)

### 7. An unfinished pairing can grant access under a retired therapist key

The patient client encrypts the sharing key to the therapist public key obtained during lookup. If that identity rotates before final confirmation, the server can accept the still-valid pairing code and store the old encrypted key in a new active grant. The clinician's new private key cannot open it. A holder of the retired key would also need the new grant ciphertext for this to become a disclosure. [Client key selection, line 154](../web/src/views/Share.tsx#L154) · [Identity rotation, line 681](../backend/app/api/therapist.py#L681) · [Grant commit, line 595](../backend/app/api/consents.py#L595)

**Fix and verification.** Invalidate outstanding pairing codes on an identity change and bind the recipient key version through confirmation and commit. After rotation, require a fresh lookup and identity comparison for an unfinished pairing.

### 8. A changed mobile server preference can redirect an existing session's secrets

The mobile app reads the server address from ordinary app preferences and its bearer from protected storage. The shared request function verifies the destination against an expected origin only when its caller supplies one. The processing-session call omits that binding and sends the journal data key. If local preferences change outside the normal settings flow while a valid session survives, authenticated requests can use the wrong HTTPS server. Sending the data key also requires an operation that uses the unlocked key. The normal settings flow clears the session when the user changes servers. [Stored destination, line 351](../mobile/src/api/client.ts#L351) · [Request authorization, line 808](../mobile/src/api/client.ts#L808) · [Processing request, line 2191](../mobile/src/api/client.ts#L2191)

**Fix and verification.** Store the issuing origin with the active session in protected storage. Check it centrally before sending any bearer or sensitive request body. A mismatch or missing binding on a legacy session should require fresh authentication. Verify the mismatch results in zero transport calls using a local mock.

### 9. Interrupted mobile migration can leave a plaintext device key in app storage

On legacy installations, the app copies a local device key into Keychain or Keystore, then deletes its previous plaintext copy. If deletion fails or the process stops between the writes, subsequent launches see the protected key and skip cleanup. A party able to read the app's storage can then recover values encrypted with that key, including a stored session bearer while it remains valid. This is the device storage key, distinct from the journal data key. [Migration, line 94](../mobile/src/secureStore.ts#L94) · [Session storage, line 1287](../mobile/src/api/client.ts#L1287)

**Fix and verification.** On startup, verify durable custody of the active key and retry removal of any matching legacy copy even when the protected key already exists. Test restart after each storage operation and verify the legacy slot disappears while the valid session remains readable.

### 10. The iOS recovery-key field permits third-party keyboard input

The app uses an ordinary, visible multiline field for a reusable account recovery key. On a device with a third-party keyboard selected, that keyboard can handle the secret as the user types. The neighboring password field requests secure text entry, which makes iOS switch to its system keyboard. With the username, a copied recovery kit can authenticate recovery and unwrap the journal data key. The kit remains valid after a password reset. [Recovery form, line 157](../mobile/src/screens/RecoveryScreen.tsx#L157) · [Recovery flow, line 32](../mobile/src/recoveryFlow.ts#L32) · [Kit lifetime, line 1521](../backend/app/api/account.py#L1521) · [Apple keyboard behavior](https://developer.apple.com/documentation/uikit/configuring-a-custom-keyboard-interface)

**Fix and verification.** Use a single-line secure field supporting paste and accessible labeling. Verify native secure entry with a synthetic key on iOS. React Native's secure-entry mode requires a single-line field. [React Native TextInput](https://reactnative.dev/docs/textinput#securetextentry)

### 11. Browser spellchecking can send journal and clinician text to a third party

The journal, safety-plan, and clinician-note editors inherit browser spellcheck settings. In Chrome with Enhanced Spell Check enabled, text entered into eligible fields can be sent to Google before the application encrypts it. This is conditional on the browser setting and matters even for an unfinished draft. [Patient text area, line 207](../web/src/ui.tsx#L207) · [Journal editor, line 654](../web/src/views/Entry.tsx#L654) · [Safety plan, line 110](../web/src/views/SafetyPlan.tsx#L110) · [Clinician note editor, line 1856](../portal/src/views/PatientView.tsx#L1856) · [Chrome Enhanced Spell Check](https://support.google.com/chrome/a/answer/13616585)

**Fix and verification.** Disable spellchecking on sensitive text fields. Verify the rendered spellcheck attribute on new and edited records in both clients.

### 12. The supplied proxy can spool raw voice uploads to disk

Both nginx voice locations disable response buffering. Request buffering retains its default, and nginx can write request bodies exceeding its memory buffer to temporary files. The transcription payload contains recoverable base64 audio. An operator using the template with a disk-backed temporary directory can therefore create a plaintext-equivalent copy on the proxy during ordinary uploads, despite the API's memory-only handling. [Portal proxy, line 146](../deploy/nginx/mindpattern.conf.example#L146) · [Patient proxy, line 293](../deploy/nginx/mindpattern.conf.example#L293) · [Audio decoding, line 194](../backend/app/api/audio.py#L194) · [nginx request buffering](https://nginx.org/en/docs/http/ngx_http_proxy_module.html#proxy_request_buffering) · [nginx temporary-file behavior](https://nginx.org/en/docs/http/ngx_http_core_module.html#client_body_buffer_size)

**Fix and verification.** Disable request buffering on both audio locations, retain admission limits, and check equivalent settings on upstream proxies. Verify effective configuration and temporary-file activity during a normal synthetic recording upload.

### 13. Failed release verification need not stop installation or recovery

The installation guide runs signature checks in an ordinary shell loop. Later successful commands can mask a failed verification, and the startup commands do not require an earlier verification success. Separately, the documented Compose wrapper clears inherited image settings, but the recovery script builds its own Compose command. A stale shell image variable can override the verified release file and change which helper receives backup credentials. These weaknesses matter if an artifact is substituted or a maintenance environment resolves the wrong image. [Signature loop, line 162](../deploy/README.md#L162) · [Startup checks, line 317](../deploy/README.md#L317) · [Recovery image selection, line 118](../backend/scripts/rehearse_restore.sh#L118) · [Docker Compose precedence](https://docs.docker.com/compose/how-tos/environment-variables/variable-interpolation/#ways-to-set-variables-with-interpolation)

**Fix and verification.** Use a single checked entry point for verification and installation, and the same image-resolution logic for recovery. Require each release signature, digest, and resolved image to match before extraction, startup, or mounting secrets. Verify a failed signature or mismatched image stops the operation.

### 14. A backup filename determines the deletion-history coverage required for restore

The backup MAC authenticates ciphertext. Recovery obtains the snapshot start time from the filename and uses it to decide how far back independent erasure records must extend. An authentic archive mislabeled with a later time can pass this particular check with an incomplete deletion window. A deleted user could reappear if the operator review and independent audit and audio checks also permit approval. The restore procedure does quarantine the database pending those checks. [Backup MAC, line 141](../backup/backup_mac.py#L141) · [Restore metadata, line 191](../backend/scripts/rehearse_restore.sh#L191) · [Coverage check, line 130](../backend/app/recovery.py#L130) · [Independent review, line 91](../backup/README.md#L91)

**Fix and verification.** Authenticate the snapshot start time and digest together at backup creation. Require independently attested timing or a conservative deletion-history window for legacy archives. Verify that changing a display filename cannot shorten the required coverage.

## Lower priority

### 15. Proxy error logs can retain patient identifiers

The template disables access logs, while nginx logs rate-limit refusals to its error stream at error severity by default. A refused clinician request can therefore record the client IP and request line, including a stable patient identifier and a care category such as measures. Exposure depends on host error-log settings, shipping, and retention. Define a privacy-preserving error-log policy and verify with synthetic identifiers that neither the local retained stream nor its downstream copy contains patient-specific paths. [Proxy limiter, line 164](../deploy/nginx/mindpattern.conf.example#L164) · [Patient route, line 1373](../backend/app/api/therapist.py#L1373) · [nginx limiter logging](https://nginx.org/en/docs/http/ngx_http_limit_req_module.html#limit_req_log_level) · [nginx request-error formatter](https://github.com/nginx/nginx/blob/master/src/http/ngx_http_request.c)

### 16. Successful recovery-kit sign-in is missing from account history

Recovery sign-in retires existing sessions and returns a fresh bearer and a sealed data key. It commits that change without appending a security event. A subsequent password reset is recorded separately, so the history can omit a successful use of a copied kit. Append a recovery-success event in the same transaction as session retirement. Verify it is visible in account history and contains no credential material. [Recovery commit, line 565](../backend/app/api/auth.py#L565) · [Account history, line 2239](../backend/app/api/account.py#L2239)

### 17. Backup protection accepts weak operator-supplied passphrases

The documented installation generates a random key. The backup tool, however, accepts short passphrases and derives its authentication key directly from that input. If an operator substitutes a weak passphrase and an archive and its tag are lost, candidate passphrases can be checked without the cost of the archive encryption password derivation. Require randomly generated keys for new backups or derive both keys from a suitably stretched master key. Preserve read compatibility for existing archives and verify provisioning rejects weak new keys. [Key validation, line 55](../backup/backup_mac.py#L55) · [Encryption parameters, line 79](../backup/backup_mac.py#L79) · [MAC derivation, line 141](../backup/backup_mac.py#L141) · [Documented key generation, line 229](../deploy/README.md#L229)

## Checks run

The local runs passed 282 distinct tests. Python tests used 3.12.16. The client tests and mobile vector checks passed on Node 22.23.5, the major version selected by the repository, and on Node 24.22.3.

| Scope | Result on this checkout |
| --- | --- |
| Backend | 75 tests passed across crypto vectors, tokens, TOTP, sharing crypto, login and logout, account isolation, ciphertext-only storage and export, note history, and provider consent. API integration tests used local in-memory SQLite and synthetic accounts. |
| Deployment settings | 5 focused tests passed for defaults, production secret requirements, mounted secrets, redacted settings, and signing configuration. |
| Patient web | 108 tests passed across crypto, key-envelope handling, encrypted drafts, and local erasure. |
| Therapist portal | 80 crypto tests passed. |
| Mobile | 14 secure-storage tests passed. The shipping crypto modules also passed 34 shared test vectors using the Node crypto engine. |
| Dependency advisories | The npm registry reported zero known advisories for the patient web, portal, and mobile lockfiles. The Python audit reported zero known advisories for all 39 pinned backend production packages, with zero skips. Container OS packages, native Pods, and Gradle dependencies were outside these checks. |
| Tracked secrets | Gitleaks 8.30.1 returned zero matches with the repository rules on the tracked source snapshot and on locally available Git history across all refs (127 reachable commits). The fixed password in finding 2 illustrates a risk that required inspecting how a value is used. |

These checks establish behavior on their covered paths. The findings above come from tracing authorization decisions, state transitions, data destinations, and deployment defaults. The future verification criteria describe acceptance tests for remediation.
