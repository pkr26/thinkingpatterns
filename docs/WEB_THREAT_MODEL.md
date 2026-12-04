# Patient web threat model

The patient web client encrypts journal content in the browser. Its security
depends on the browser, the origin serving the application, and the device
while the account is unlocked. For key derivation, server processing, and
clinician sharing, see the [architecture guide](architecture.md).

| Boundary | Controls and remaining exposure |
| --- | --- |
| Network and page delivery | Browser requests use the application's own origin. Production uses TLS, HSTS and a restrictive Content Security Policy. The built page includes subresource integrity hashes for executable assets. Someone who controls the HTML can also change the loaded code and its hashes. |
| Journal content and rendering | AES-GCM binds ciphertext to the account, object and purpose. React renders decrypted journal excerpts as text. A script running with the page's privileges or a compromised browser extension can access an unlocked page. |
| Session tokens and device storage | Tokens and unlocked keys stay in tab memory. Hidden-tab, idle and page-cache handling lock the session. Local drafts, queued content, and measures are encrypted. Browser memory can retain plaintext until garbage collection. |
| Concurrent tabs and devices | Per-client IDs, revision checks, Web Locks and queue verification guard writes. The encrypted draft slot is shared within an account and origin. Concurrent drafts from separate tabs cannot be merged automatically. |
| Authorization and revocation | Server-side ownership checks and account-bound ciphertext protect other accounts. Logout revokes the presented bearer. Account deletion and credential changes invalidate outstanding sessions. A device already holding decrypted content can retain a copy. |
| Offline use | A loaded tab can keep working with its encrypted local queue. The browser needs a network connection to start the app from a cold load. |
| Server analysis | Explicit server recompute sends a data key to a time-limited, single-use processing session. The API and its host can access plaintext during that operation. |
| Microphone and playback | Capture requires user action and consent. The recorder releases its media stream when stopped, discarded or unmounted. Retained recordings are encrypted in the client. Playback temporarily exposes decrypted audio in memory and through a bounded object URL. Speech transcription and optional translation send plaintext to the configured provider under separate consent. |

Use a synthetic account to check the production build in supported browsers.
Verify logout, locking and reload, cross-account request rejection, conflict
handling, cancellation, and cleanup of audio resources. Check headers and
integrity hashes on the deployed origin. [Validation guide](validation.md)
