/**
 * Typed API client. The Authorization token never coexists with the password.
 *
 * Server URL policy: https is required for anything off-device. Plain http
 * is allowed only for the device-local loopback hosts used during development.
 * A bearer token, password verifier, or data key must never be sent over a
 * LAN/WAN cleartext connection, even after a modal "consent" click.
 */
import AsyncStorage from "@react-native-async-storage/async-storage";
import { eraseOriginBiometricUnlocks } from "../biometricUnlock";
import { cancelOriginNotifications } from "../nativeFeatures";
import { secureStore } from "../secureStore";
import { initializeDialogState } from "../crisisDialog";
import type { KdfParams } from "../crypto/keyEnvelope";
import {
  changeLocalOrigin,
  clearDeletedAccountFences,
  changeLocalSessionOwner,
  retireLocalSessionOwner,
  hydrateLocalSessionOwner,
  advanceLocalWriteScope,
  localWriteScopeEpoch,
  assertLocalWritePermit,
  waitLocalWriteCommits,
  type LocalWritePermit,
} from "../localWriteGuard";
import {
  ACCOUNT_STORAGE_PREFIX,
  accountOwnersFromStorageKeys,
  originBoundStorageInventory,
  purgeAllOriginBoundAccountFiles,
} from "../accountStorage";

/** Every endpoint is versioned under /api/v1. The server still mounts the
 *  legacy /api tree during the transition, but new clients speak v1 — the
 *  unified error envelope ({"detail", "code"}) is only guaranteed there. */
const API_PREFIX = "/api/v1";

const BASE_URL_KEY = "@mindpattern/base_url";
/** Legacy key retained only so an old cleartext-consent bit is actively
 * cleared on upgrade. It is never consulted to authorize a connection. */
const INSECURE_OK_KEY = "@mindpattern/insecure_http_ok";
const TOKEN_KEY = "@mindpattern/token";
const USER_ID_KEY = "@mindpattern/user_id";
const USERNAME_KEY = "@mindpattern/username";

/**
 * Bind each cached salt to its server origin. Encode the username to keep readable account names
 * out of storage keys.
 */
const scopeUser = (username: string): string =>
  Buffer.from(username, "utf8").toString("base64url");
const saltKey = (username: string): string =>
  `${ACCOUNT_STORAGE_PREFIX.salt}${scopeUser(username)}`;
const legacySaltKey = (username: string): string =>
  `${ACCOUNT_STORAGE_PREFIX.salt}${username}`;

/** Per-username key-envelope cache key (the same origin-bound discipline
 *  and the same encoded-name form; see api.cacheKeyEnvelope). */
const envelopeKey = (username: string): string =>
  `${ACCOUNT_STORAGE_PREFIX.keyEnvelope}${scopeUser(username)}`;
const legacyEnvelopeKey = (username: string): string =>
  `${ACCOUNT_STORAGE_PREFIX.keyEnvelope}${username}`;

/**
 * Migrate a legacy key on read. If writing the replacement fails, serve the legacy value and retry
 * on the next read.
 */
async function readThroughMigrate(
  legacy: string,
  next: string,
): Promise<string | null> {
  const epoch = localWriteScopeEpoch();
  let value: string | null = null;
  try {
    value = await AsyncStorage.getItem(next);
  } catch {
    value = null;
  }
  if (value !== null) return value;
  try {
    const old = await AsyncStorage.getItem(legacy);
    if (old === null) return null;
    return await serializedCredentials(async () => {
      assertCredentialEpoch(epoch);
      const current = await AsyncStorage.getItem(next);
      assertCredentialEpoch(epoch);
      if (current !== null) return current;
      await AsyncStorage.setItem(next, old);
      assertCredentialEpoch(epoch);
      await AsyncStorage.removeItem(legacy);
      assertCredentialEpoch(epoch);
      return old;
    });
  } catch {
    try {
      return await AsyncStorage.getItem(legacy);
    } catch {
      return null;
    }
  }
}

/** The cached envelope record: what a v2 (or v1-marker) offline unlock
 *  needs. v2 records carry the wrapped data key + the kdf_params blob the
 *  wrap authenticated under; v1 records are a scheme marker only (offline
 *  v1 unlock keeps using the sealed unlock proof). */
export interface KeyEnvelopeCacheRecord {
  scheme: "v1" | "v2";
  saltB64: string;
  kdfParams: unknown | null;
  wrappedB64: string | null;
}

/** The React Native build-mode global (dev bundle vs release bundle). It is
 *  injected by the Metro environment, not imported — declared here because
 *  this repo ships no RN globals .d.ts. The typeof guard keeps a plain
 *  node evaluation (vitest, scripts) on the release branch instead of
 *  throwing on an undeclared identifier. */
declare const __DEV__: boolean;

/**
 * Configure the production HTTPS origin before release. The reserved example domain prevents a
 * misconfigured build from reaching a development server.
 */
declare const __API_ORIGIN__: string | null;
export const PRODUCTION_BASE_URL =
  typeof __API_ORIGIN__ === "string"
    ? __API_ORIGIN__
    : "https://api.mindpattern.example";

/** Use the build default until the user selects a server in Settings. */
export const DEFAULT_BASE_URL =
  typeof __DEV__ !== "undefined" && __DEV__
    ? "http://localhost:8000"
    : PRODUCTION_BASE_URL;

const REQUEST_TIMEOUT_MS = 15_000;
const MAX_ERROR_MESSAGE_CHARS = 200;
/** A server that always returns valid-looking continuations would loop
 * listEntries forever (memory exhaustion, battery drain). 100 pages is far
 * beyond any real journal; past that the server is hostile/broken. */
const MAX_LIST_PAGES = 100;
/** A changed snapshot is retryable, but never retry indefinitely under a
 * continuously-written journal. One clean restart obtains a fresh token; a
 * second conflict is surfaced to the caller honestly. */
const MAX_LIST_SNAPSHOT_RESTARTS = 1;
/** The backend's explicit byte-page ceiling for encrypted journal blobs.
 * Sending it on every modern list request opts into continuation headers,
 * rather than treating a byte-short response as end-of-history. */
export const ENTRY_PAGE_BYTES = 2 * 1024 * 1024;
/** Match the server’s encrypted-blob page budget so large measures can continue on the next page. */
export const MEASURE_PAGE_BYTES = 2 * 1024 * 1024;
/** Entry ids this client generates are [A-Za-z0-9_-]; anything else in this
 *  position is at-rest tampering and must never reach the URL path. The
 *  1-64 length band matches the backend exactly (backend/app/schemas.py
 *  CLIENT_ID_PATTERN) — a longer id would be built, queued and retried
 *  forever only to be 422'd at upload. */
const ENTRY_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

/** Consent ids are the server's 32-hex new_id(); the same URL-path hygiene
 *  as entry ids (backend/app/models.py new_id). */
const CONSENT_ID_PATTERN = /^[0-9a-f]{32}$/;

/** Validate the account ID before using it to bind encrypted records to their owner. */
const USER_ID_PATTERN = /^[0-9a-f]{32}$/;

/**
 * Remember the first successful login origin so the login screen can warn about a server change
 * before the user enters a password.
 */
const PINNED_ORIGIN_KEY = "@mindpattern/pinned_origin";

/**
 * Keep the disclosure version in sync with backend/app/api/consents.py. The server records this
 * version on the consent and gates measure access on it.
 */
export const SHARING_DISCLOSURE_VERSION = "v4";

export const MINIMUM_AGE_ATTESTATION = "minimum_age_confirmed_v1" as const;
export type MinimumAgeAttestation = typeof MINIMUM_AGE_ATTESTATION;

/** A historic choice is distinct from an authorization that is current for
 * the configured disclosure/provider policy. Both consent endpoints use
 * this shape; their version/timestamp field names remain service-specific. */
export interface ThirdPartyConsentState {
  enabled: boolean;
  active_for_current_policy: boolean;
  [field: string]: unknown;
}

export interface ReviewedThirdPartyConsent {
  reviewed_policy_fingerprint: string;
  reviewed_disclosure_version: string;
}

/** A sharing consent as the patient's app renders it (backend ConsentOut).
 *  The server is untrusted; unknown fields pass through untouched. */
export interface ListedConsent {
  id: string;
  therapist_id: string;
  display_name: string;
  username: string;
  status: string;
  disclosure?: string | null;
  granted_at: string;
  revoked_at: string | null;
  /** Wrap-key rotation reuses the therapist’s public key to share the new patient data key. */
  therapist_wrap_pub_key?: string;
  /** Older servers omit this grant. Treat absence as voice sharing disabled. */
  share_voice?: boolean;
}

/** Patient-consent history is retained after revoke, so active grants may be
 * displaced beyond the first server page. */
export const CONSENT_LIST_PAGE_SIZE = 200;
export const MAX_CONSENT_LIST_PAGES = 6;

export interface ListedConsentsPage {
  consents: ListedConsent[];
  nextOffset: number | null;
  /** null only for a headerless legacy server. */
  revision: string | null;
}

/**
 * Show the therapist identity before granting access. When available, show the server’s pairing
 * code checksum and wrap-key fingerprint for out-of-band verification.
 */
export interface PairingLookup {
  therapist_id: string;
  display_name: string;
  wrap_pub_key: string;
  sas?: string;
  wrap_key_fingerprint?: string;
}

/** GET /auth/key-envelope (bearer): the account's key-scheme state. v2
 *  accounts carry the wrapped random data key (opaque to the server);
 *  v1 accounts answer key_scheme="v1" with null envelope fields. The
 *  server is untrusted — keyScheme.ts sanitizes before anything acts on
 *  it. Unknown fields pass through untouched. */
export interface KeyEnvelopeResponse {
  key_scheme: string;
  salt: string;
  kdf_params: Record<string, unknown> | null;
  wrapped_data_key: string | null;
}

/** `URL#hostname` is canonicalized before it reaches this check. Keep the
 *  permitted development loopback set deliberately exact: a look-alike such
 *  as `localhost.` or `127.0.0.2` must still require TLS. */
function isExplicitLoopbackHost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  return (
    host === "localhost" ||
    host === "127.0.0.1" ||
    host === "[::1]" ||
    host === "::1"
  );
}

/** Normalize loopback aliases the same way for the offline queue and the request origin check. */
export function canonicalOrigin(origin: string): string {
  try {
    const url = new URL(origin);
    // WHATWG serializes IPv6 hosts WITH brackets ("[::1]"); accept both
    // spellings so every loopback form maps to one canonical origin.
    const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, "");
    if (host === "localhost" || host === "::1" || host === "127.0.0.1") {
      return `${url.protocol}//127.0.0.1${url.port ? `:${url.port}` : ""}`;
    }
    return origin;
  } catch {
    return origin;
  }
}

export function parseServerUrl(
  candidate: string,
): { url: string; insecure: boolean } | null {
  const trimmed = candidate.trim();
  // Keep the intentionally narrow product grammar (lowercase http(s), no
  // userinfo, query or fragment) while delegating authority/port/IPv6
  // validation to the platform URL parser. The old hand parser accepted an
  // invalid single-colon authority such as `https://api.example:abc` and
  // persisted it, leaving the next request to fail much later.
  if (!/^(https?):\/\/([^\s/?#@]+)(\/[^\s?#]*)?$/.test(trimmed)) return null;
  try {
    const parsed = new URL(trimmed);
    if (
      (parsed.protocol !== "https:" && parsed.protocol !== "http:") ||
      !parsed.hostname ||
      parsed.username ||
      parsed.password ||
      parsed.search ||
      parsed.hash
    ) {
      return null;
    }
    const path = parsed.pathname.replace(/\/+$/, "");
    return {
      url: `${parsed.origin}${path}`,
      insecure:
        parsed.protocol === "http:" && !isExplicitLoopbackHost(parsed.hostname),
    };
  } catch {
    return null;
  }
}

export async function getBaseUrl(): Promise<string> {
  return (await AsyncStorage.getItem(BASE_URL_KEY)) ?? DEFAULT_BASE_URL;
}

async function originOf(url: string): Promise<string> {
  return new URL(url).origin;
}

/** Return true only for the loopback development endpoints whose traffic
 * never leaves the device. `localhost.` and look-alike host names are not
 * loopback; keeping this deliberately exact avoids hostname-trick bypasses. */
function isLoopbackUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return (
      parsed.protocol === "http:" && isExplicitLoopbackHost(parsed.hostname)
    );
  } catch {
    return false;
  }
}

/**
 * A server-origin switch is a security boundary. The session provider
 * registers this synchronous hook to lock the in-memory vault and move the
 * navigator to logged-out before the new origin is persisted. Keeping the
 * hook here (instead of importing the store) avoids an api ↔ store cycle.
 */
let onOriginChange: (() => void | Promise<void>) | null = null;
export function setOriginChangeHandler(
  handler: (() => void | Promise<void>) | null,
): void {
  onOriginChange = handler;
}

// Credential slots and server selection share one physical transition queue.
// New admission invalidates older work immediately; checks between native
// commits prevent an old transition continuing after a newer one is queued.
let credentialTransitions: Promise<unknown> = Promise.resolve();
let sessionPublication: { epoch: number; done: Promise<void> } | null = null;
function serializedCredentials<T>(run: () => Promise<T>): Promise<T> {
  const pending = credentialTransitions.then(run, run);
  credentialTransitions = pending.catch(() => {});
  return pending;
}
function assertCredentialEpoch(epoch: number): void {
  if (epoch !== localWriteScopeEpoch())
    throw new ApiError(
      0,
      "A newer account/server transition superseded this operation",
      "stale_operation",
    );
}
async function currentCredentialCache<T>(
  operation: (check: () => void) => Promise<T>,
): Promise<T> {
  const epoch = localWriteScopeEpoch();
  return serializedCredentials(async () => {
    const check = () => assertCredentialEpoch(epoch);
    check();
    const result = await operation(check);
    check();
    return result;
  });
}

export async function setBaseUrl(
  url: string,
  opts: { allowInsecure?: boolean } = {},
): Promise<string | null> {
  void opts;
  const parsed = parseServerUrl(url);
  if (!parsed)
    return "Enter a full URL like https://your-server:8000 (no credentials in the URL).";
  // `allowInsecure` remains in the type for a source-compatible upgrade,
  // but cannot override the transport boundary. A user cannot meaningfully
  // consent away another app / Wi-Fi observer's ability to steal a bearer.
  if (parsed.insecure && !isLoopbackUrl(parsed.url)) {
    // Proactively retire an upgrade-era exception even though it is never
    // consulted. Leaving it around invites a later regression to revive it.
    await AsyncStorage.setItem(INSECURE_OK_KEY, "0");
    return "This server uses plain HTTP. Use HTTPS for any server other than localhost or 127.0.0.1.";
  }
  let epoch = advanceLocalWriteScope();
  await serializedCredentials(async () => {
    assertCredentialEpoch(epoch);
    const previous =
      (await AsyncStorage.getItem(BASE_URL_KEY)) ?? DEFAULT_BASE_URL;
    assertCredentialEpoch(epoch);
    let originChanged = false;
    try {
      originChanged =
        (await originOf(previous)) !== (await originOf(parsed.url));
    } catch {
      // An old/corrupt setting is never a reason to retain a live credential.
      originChanged = true;
    }
    assertCredentialEpoch(epoch);
    if (originChanged) {
      const oldOwner = await secureStore.getItem(USER_ID_KEY);
      assertCredentialEpoch(epoch);
      changeLocalOrigin();
      epoch = localWriteScopeEpoch();
      await waitLocalWriteCommits();
      // IMPORTANT ORDERING: erase the old credential BEFORE persisting the new
      // base URL. A request racing this function therefore either (a) reads the
      // old URL and can only send its token to its old origin, or (b) reads the
      // new URL after this wipe and has no token to attach. Persisting first was
      // a real bearer-token exfiltration window.
      assertCredentialEpoch(epoch);
      await secureStore.removeItem(TOKEN_KEY);
      assertCredentialEpoch(epoch);
      await secureStore.removeItem(USER_ID_KEY);
      assertCredentialEpoch(epoch);
      await secureStore.removeItem(USERNAME_KEY);
      try {
        await onOriginChange?.();
      } catch {
        // Credential erasure is complete even if a UI subscriber has already
        // unmounted. Do not leave a half-switched origin because of that.
      }
      // Retire the complete canonical account inventory before the new
      // origin becomes visible. Native side effects go first: descriptors
      // cannot be dropped while files/Keychain keys/notifications survive.
      const stale = await originBoundStorageInventory();
      const owners = new Set(accountOwnersFromStorageKeys(stale));
      if (oldOwner) owners.add(oldOwner);
      assertCredentialEpoch(epoch);
      await eraseOriginBiometricUnlocks([...owners]);
      assertCredentialEpoch(epoch);
      if (!await cancelOriginNotifications()) {
        throw new Error("Old-origin notification cancellation could not be verified");
      }
      assertCredentialEpoch(epoch);
      await purgeAllOriginBoundAccountFiles();
      assertCredentialEpoch(epoch);
      if (stale.length > 0) await AsyncStorage.multiRemove(stale);
    }
    assertCredentialEpoch(epoch);
    await AsyncStorage.setItem(BASE_URL_KEY, parsed.url);
    // Account IDs belong to the selected server. Keep the old deletion
    // fences until the new server URL has actually reached device storage.
    if (originChanged) clearDeletedAccountFences();
    // Remove a legacy consent value rather than carrying a cleartext exception
    // forward into a later client version.
    assertCredentialEpoch(epoch);
    await AsyncStorage.setItem(INSECURE_OK_KEY, "0");
    assertCredentialEpoch(epoch);
  });
  return null; // null = saved
}

/** No-argument form: is ANY insecure consent currently stored (used for
 *  display). With a url: is THIS exact url the one consented to? */
export async function isInsecureHttpAllowed(url?: string): Promise<boolean> {
  void url;
  return false;
}

/** Retained as a source-compatible upgrade seam. No cleartext exception is
 * ever persisted or returned. */
export async function getInsecureConsentUrl(): Promise<string | null> {
  return null;
}

/**
 * Server-provided detail is attacker-controllable text (a hostile or
 * redirected server): cap length, strip URLs (ANY scheme — tel:,
 * custom-app schemes, not just http) and control characters so an error
 * dialog cannot be turned into a phishing surface.
 */
function sanitizeDetail(text: string): string {
  const stripped = text
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    // Strip invisible formatting before matching domains so hidden characters cannot bypass the
    // link filter.
    .replace(/[\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff]/g, "")
    .replace(/https?:\/\/\S+/gi, "")
    // Any other scheme://… (evilapp://pay, ftp://…) — same phishing class;
    // the scheme AND its payload go, like the http case above.
    .replace(/[a-z][a-z0-9+.-]*:\/\/\S+/gi, "")
    // Remove scheme-less domains regardless of their top-level domain.
    .replace(/\b(?:[a-z0-9-]+\.)+[a-z]{2,24}\b(?::\d+)?(?:\/\S*)?/gi, "")
    // Phone-like digit runs ("call 555-0134") — separators included.
    .replace(/\d[\d\s().-]{2,}\d/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return stripped.length > MAX_ERROR_MESSAGE_CHARS
    ? `${stripped.slice(0, MAX_ERROR_MESSAGE_CHARS)}…`
    : stripped;
}

/** FastAPI validation errors put a list of message objects in `detail`.
 *  Exported for tests: the sanitization is a security property. */
export function detailToMessage(detail: unknown, status: number): string {
  if (typeof detail === "string")
    return sanitizeDetail(detail) || `request failed (${status})`;
  if (Array.isArray(detail)) {
    const parts = detail.map((d) =>
      typeof d === "object" &&
      d !== null &&
      "msg" in d &&
      typeof (d as { msg: unknown }).msg === "string"
        ? (d as { msg: string }).msg
        : "invalid field",
    );
    if (parts.length > 0)
      return sanitizeDetail(parts.join("; ")) || `request failed (${status})`;
  }
  return `request failed (${status})`;
}

/** The server's unified error codes (v1 contract). Consumers branch on the
 *  machine-readable code first and fall back to status/detail for legacy
 *  servers that predate the envelope. */
export const API_ERROR_CODES = [
  "validation_error",
  "quota_exceeded",
  "blob_quota_exceeded",
  "verification_failed",
  "rate_limited",
  "payload_too_large",
  "not_found",
  "conflict",
  "collection_changed",
  "unauthorized",
  // Only these codes identify a deleted account in a 410 response.
  "account_deleted",
  "gone",
  "entry_blob_invalid",
  "entry_payload_malformed",
  "feedback_blob_invalid",
  // A competing edit advanced content_version. Refetch the entry before retrying.
  "version_conflict",
  "rekey_key_mismatch",
  "processing_session_invalid",
  // Password changes require a processing session. Missing and invalid processing tokens produce
  // distinct errors.
  "processing_session_required",
  // A v2 credential change must also rewrap the data-key envelope.
  "key_scheme_conflict",
  // The v1→v2 upgrade's possession probe refused the processing session's
  // key: it did not authenticate stored ciphertext (wrong data key). The
  // client must not blindly retry — the envelope would brick the account.
  "envelope_key_mismatch",
  // The sharing screen prompts for updated terms when a legacy grant cannot cover a measure read.
  "disclosure_outdated",
  "consent_review_required",
  // Distinguish an incorrect verifier from an expired bearer.
  "invalid_credentials",
  // auth.py/account.py: the account's TOTP second factor states.
  "totp_required",
  "totp_code_invalid",
  // deps.py DEFAULT_ERROR_CODES[400] + middleware/insights explicit uses.
  "bad_request",
  // deps.py DEFAULT_ERROR_CODES[503] + explicit maintenance paths.
  "service_unavailable",
  // account.py: the LLM recompute provider is down (surfaces as retryable).
  "llm_unavailable",
  "voice_consent_required",
  "stt_unconfigured",
  "stt_upstream",
  "stt_unavailable",
  "audio_too_large",
  "audio_storage_unconfigured",
  "audio_storage_failed",
  "audio_quota_exceeded",
  "audio_expired",
  "unknown_entry",
  "consent_voice_share_required",
  "forbidden",
  "method_not_allowed",
  "request_timeout",
  "internal_error",
  // account.py: v2 key-scheme endpoints require the versioned body shape.
  "version_required",
  // auth.py/account.py: no recovery kit on this account — reachable from
  // the shipped recovery flow; without the code the Spanish locale fell
  // back to raw English detail.
  "recovery_not_configured",
] as const;
export type ApiErrorCode = (typeof API_ERROR_CODES)[number];

/** A code is attacker-controllable text like `detail`, but it feeds BRANCH
 *  logic, not dialogs: accept only the known slugs (anything else degrades
 *  to undefined, and the caller falls back to status/detail matching). */
function sanitizeCode(code: unknown): ApiErrorCode | undefined {
  return typeof code === "string" &&
    (API_ERROR_CODES as readonly string[]).includes(code)
    ? (code as ApiErrorCode)
    : undefined;
}

/** Retry-After on a 429 (or a 503 — the backend emits it there too) is
 *  seconds (or an HTTP-date); it is untrusted input — clamp to a sane
 *  ceiling so a hostile server cannot park the queue for days. Returns
 *  undefined when absent or unparseable. */
const MAX_RETRY_AFTER_MS = 60 * 60_000;
export function parseRetryAfter(header: string | null): number | undefined {
  if (!header) return undefined;
  const seconds = Number(header);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.min(seconds * 1000, MAX_RETRY_AFTER_MS);
  }
  const date = Date.parse(header);
  if (Number.isFinite(date)) {
    return Math.min(Math.max(0, date - Date.now()), MAX_RETRY_AFTER_MS);
  }
  return undefined;
}

/** Session-death hook: invoked on ANY authenticated 401 BEFORE the
 *  ApiError is thrown, so every call site (entry save, insights fetch,
 *  question fetch, queue flush) reacts identically instead of each
 *  growing its own handler. Set once by the session store, where the
 *  vault lives; a failed login/register 401 carries no token and does
 *  NOT trip it (that 401 means "bad credentials", not "session died"). */
export interface AuthenticatedSessionDeath {
  status: 401 | 410;
  code: ApiErrorCode | undefined;
  accountDeleted: boolean;
  userId: string | null;
  username: string | null;
  origin: string;
}
let onUnauthorized:
  ((death: AuthenticatedSessionDeath) => void | Promise<void>) | null = null;
export function setUnauthorizedHandler(
  handler: ((death: AuthenticatedSessionDeath) => void | Promise<void>) | null,
): void {
  onUnauthorized = handler;
}

interface RequestOptions {
  localWritePermit?: LocalWritePermit;
  /** A screen-scoped sensitive operation may retire without changing the
   * account or key. Check its admission at every Native request boundary. */
  stillCurrent?: () => boolean;
  /** Durable outboxes may flush while the vault is locked. Bind their
   * ciphertext owner to the stored bearer owner at the dispatch boundary. */
  expectedUserId?: string;
  /** The request ships a credential that must never survive a redirect
   *  (verifier, data key). For these, an unverifiable final URL — some
   *  network stacks leave response.url empty — is treated as a redirect
   *  failure, not silently accepted. */
  sensitive?: boolean;
  /** A small number of endpoints need response metadata in addition to the
   * JSON body (currently the byte-paginated entries continuation).  Keep the
   * common request path and all of its redirect/auth/error hardening rather
   * than reimplementing fetch for a single header. */
  includeResponse?: boolean;
  /** Pin this request to one API origin. The offline queue sets it so a
   *  server switch (and re-login) between two queue uploads can never send
   *  the old origin's ciphertext — under the new account's bearer — to the
   *  newly selected server. Checked after the current base URL is resolved
   *  and BEFORE a token is read or attached. */
  expectedOrigin?: string;
  /**
   * Verifier-based login omits the bearer. A wrong password during reauthentication must leave the
   * current session intact.
   */
  noBearer?: boolean;
}

/** Raised locally (no request is sent) when an origin-pinned request finds
 *  the persisted server selection has moved. Not an ApiError: nothing
 *  reached the network, so callers must not classify it as a server
 *  response. */
export class OriginPinnedError extends Error {
  constructor(expected: string, actual: string) {
    super(
      `refusing to send data pinned to ${expected} while ${actual} is selected`,
    );
    this.name = "OriginPinnedError";
  }
}

/** Read only credentials containing their authenticated issuing origin. */
function parseSessionCredential(raw: string | null): { token: string; issuer: string } | null {
  if (!raw || !raw.startsWith("{")) return null;
  try {
    const entry = JSON.parse(raw);
    if (entry.v === 2 && typeof entry.token === "string" && entry.token.trim() && typeof entry.issuer === "string")
      return { token: entry.token, issuer: entry.issuer };
  } catch { /* An unbound or unreadable credential requires fresh authentication. */ }
  return null;
}
async function request(
  method: string,
  path: string,
  body?: unknown,
  extraHeaders: Record<string, string> = {},
  opts: RequestOptions = {},
): Promise<any> {
  const ownershipEpoch = localWriteScopeEpoch();
  let dispatched = false;
  const assertOwnership = (): void => {
    let stale = ownershipEpoch !== localWriteScopeEpoch() ||
      (opts.stillCurrent !== undefined && !opts.stillCurrent());
    if (opts.localWritePermit) {
      try {
        assertLocalWritePermit(opts.localWritePermit);
      } catch {
        stale = true;
      }
    }
    if (stale)
      throw new ApiError(
        0,
        dispatched
          ? "The account or key generation changed. This request may already have committed; confirm its outcome before retrying."
          : "The account or key generation changed; no request was sent.",
        "stale_operation",
      );
  };
  assertOwnership();
  const base = await getBaseUrl();
  assertOwnership();
  // Validate the stored base URL before reading its origin so a damaged setting returns a typed
  // ApiError.
  const configured = parseServerUrl(base);
  if (!configured || (configured.insecure && !isLoopbackUrl(configured.url))) {
    throw new ApiError(
      0,
      "refusing to send data to an invalid or cleartext remote server URL",
    );
  }
  const actualOrigin = new URL(configured.url).origin;
  // Accept equivalent spellings of device loopback on both sides of the origin check.
  if (
    opts.expectedOrigin !== undefined &&
    canonicalOrigin(actualOrigin) !== canonicalOrigin(opts.expectedOrigin)
  ) {
    throw new OriginPinnedError(opts.expectedOrigin, actualOrigin);
  }
  // A same-process login publishes its bearer last. A request admitted in
  // the new generation must not observe a transiently empty or previous tuple.
  if (!opts.noBearer && sessionPublication?.epoch === ownershipEpoch) {
    await sessionPublication.done;
    assertOwnership();
  }
  const raw = opts.noBearer ? null : await secureStore.getItem(TOKEN_KEY);
  assertOwnership();
  const credential = parseSessionCredential(raw);
  const token = credential?.token ?? null;
  if (raw !== null && raw.trim() && credential?.issuer !== canonicalOrigin(actualOrigin)) {
    throw new OriginPinnedError(credential?.issuer ?? "a fresh sign-in", actualOrigin);
  }
  if (opts.noBearer) {
    // Login also serves reauthentication. Check the protected trust decision
    // again at dispatch, even if the selection changed after the form opened.
    const trusted = await secureStore.getItemStrict(PINNED_ORIGIN_KEY);
    assertOwnership();
    if (trusted !== null && trusted !== canonicalOrigin(actualOrigin))
      throw new OriginPinnedError(trusted, actualOrigin);
  } else if (!token && opts.expectedUserId === undefined && path !== `${API_PREFIX}/meta` && path !== `${API_PREFIX}/auth/salt`) {
    throw new ApiError(401, "Sign in again before sending protected data", "invalid_credentials");
  }
  assertOwnership();
  const authenticatedUserId =
    token === null ? null : await secureStore.getItem(USER_ID_KEY);
  assertOwnership();
  const authenticatedUsername =
    token === null ? null : await secureStore.getItem(USERNAME_KEY);
  assertOwnership();
  if (opts.expectedUserId !== undefined) {
    if (raw !== null && !raw.trim()) throw new ApiError(0, "No authenticated session owns the queued ciphertext; no request was sent.", "stale_operation");
    if (authenticatedUserId !== opts.expectedUserId)
      throw new ApiError(
        0,
        "The queued ciphertext belongs to another account; no request was sent.",
        "stale_operation",
      );
    if (!token || !token.trim())
      throw new ApiError(
        0,
        "No authenticated session owns the queued ciphertext; no request was sent.",
        "stale_operation",
      );
  }
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    ...extraHeaders,
  };
  if (token) headers.Authorization = `Bearer ${token}`;
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let response: Response;
  // Requests rely on the platform TLS trust store. Separate origin and redirect checks limit where
  // credentials can be sent.
  try {
    assertOwnership();
    dispatched = true;
    const pendingResponse = fetch(`${base}${path}`, {
      method,
      headers,
      // JSON.stringify(undefined) is undefined: GETs send no body.
      body: JSON.stringify(body),
      signal: controller.signal,
      // Fetch implementations that honor this option must fail before
      // reissuing Authorization at a redirect target. The final-url check
      // below remains a defense for React Native stacks that ignore it.
      redirect: "error",
    });
    // Some Native transports can finish after abort or ignore it entirely.
    // Settle the caller's deadline independently of the fetch promise.
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(controller.signal.reason);
      }, REQUEST_TIMEOUT_MS);
    });
    response = await Promise.race([pendingResponse, deadline]);
    // A native adapter can synchronously deliver headers from its abort
    // callback. Those headers can win the promise race after the deadline.
    if (controller.signal.aborted) throw controller.signal.reason;
  } catch (err) {
    if (controller.signal.aborted || (err instanceof Error && err.name === "AbortError")) {
      throw new ApiError(
        0,
        `request timed out after ${REQUEST_TIMEOUT_MS / 1000}s`,
      );
    }
    throw new ApiError(
      0,
      "server unreachable — check the server URL or your connection",
    );
    // A timer firing after the request settled only aborts an already-finished
    // signal — unobservable; skipping clearTimeout merely leaks one timer.
  } finally {
    clearTimeout(timer);
  }
  assertOwnership();
  // RN's fetch follows redirects transparently and re-sends the headers: a
  // hostile server can bounce a request to another origin. The leak happens
  // on the first hop and cannot be undone — but refusing the response
  // bounds it to that single hop, and for sensitive requests (verifier /
  // data key) an UNVERIFIABLE final URL is refused outright rather than
  // silently trusted.
  const finalUrl = typeof response.url === "string" ? response.url : "";
  if (finalUrl === "" && opts.sensitive) {
    throw new ApiError(
      0,
      "could not verify this request was not redirected — check your server URL",
    );
  }
  if (finalUrl !== "") {
    try {
      if (new URL(finalUrl).origin !== (await originOf(base))) {
        throw new ApiError(
          0,
          "server redirected the request off the configured origin — check your server URL",
        );
      }
    } catch (err) {
      if (err instanceof ApiError) throw err;
      // An unparseable final URL degrades to the same refusal.
      throw new ApiError(
        0,
        "server redirected the request off the configured origin — check your server URL",
      );
    }
  }
  assertOwnership();
  if (response.status === 204)
    return opts.includeResponse ? { data: null, response } : null;
  // Give the body read its own deadline after fetch returns headers. A timed-out read must surface
  // as a timeout.
  const bodyTimer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  const abortBodyRead = (): void => {
    rejectBodyRead(new ApiError(0, `request timed out after ${REQUEST_TIMEOUT_MS / 1000}s`));
  };
  let rejectBodyRead!: (reason: unknown) => void;
  let data: any;
  try {
    // Native/alternate Response implementations do not all connect their
    // body reader to fetch's signal. Race it explicitly so abort always
    // settles the caller, even when the underlying reader ignores it.
    data = await new Promise<unknown>((resolve, reject) => {
      rejectBodyRead = reject;
      if (controller.signal.aborted) {
        abortBodyRead();
        return;
      }
      controller.signal.addEventListener("abort", abortBodyRead, { once: true });
      Promise.resolve(response.json()).then(resolve, reject);
    });
  } catch (err) {
    if (controller.signal.aborted) {
      throw new ApiError(
        0,
        `request timed out after ${REQUEST_TIMEOUT_MS / 1000}s`,
      );
    }
    if (!(err instanceof SyntaxError)) {
      throw new ApiError(0, "server unreachable — check the server URL or your connection");
    }
    data = {};
  } finally {
    clearTimeout(bodyTimer);
    controller.signal.removeEventListener("abort", abortBodyRead);
  }
  assertOwnership();
  if (!response.ok) {
    // A valid JSON null is still a malformed error envelope. Keep it on
    // the typed failure surface rather than dereferencing it as a record.
    data ??= {};
    // Other resources can also return 410. Only an account-deletion code invalidates the session.
    const deathCode = sanitizeCode((data as { code?: unknown }).code);
    const explicitAccountLifecycle =
      path === `${API_PREFIX}/account` ||
      path === `${API_PREFIX}/account/export`;
    const accountDeleted =
      response.status === 410 &&
      (deathCode === "account_deleted" ||
        (deathCode === "gone" && explicitAccountLifecycle));
    const isAccountDeath = response.status === 401 || accountDeleted;
    if (isAccountDeath && token !== null) {
      // An authenticated 401 or confirmed account deletion invalidates the session.
      try {
        const callback = onUnauthorized?.({
          status: response.status as 401 | 410,
          code: deathCode,
          accountDeleted,
          userId: authenticatedUserId,
          username: authenticatedUsername,
          origin: canonicalOrigin(actualOrigin),
        });
        void Promise.resolve(callback).catch(() => {});
      } catch {
        // a hook must never mask the ApiError below
      }
    }
    // Some response implementations omit headers. In that case there is no retry delay.
    const retryAfter =
      (response.status === 429 || response.status === 503) &&
      typeof response.headers?.get === "function"
        ? parseRetryAfter(response.headers.get("retry-after"))
        : undefined;
    throw new ApiError(
      response.status,
      detailToMessage((data as { detail?: unknown }).detail, response.status),
      sanitizeCode((data as { code?: unknown }).code),
      retryAfter,
    );
  }
  if (opts.noBearer && data && typeof data === "object" && typeof data.token === "string") {
    // Local transport provenance, never a field supplied by the peer.
    Object.defineProperty(data, "issuedAtOrigin", { value: canonicalOrigin(actualOrigin), enumerable: false });
  }
  return opts.includeResponse ? { data, response } : data;
}

export class ApiError extends Error {
  constructor(
    public status: number,
    message: string,
    /** Machine-readable v1 error code; undefined on legacy servers. */
    public code?: ApiErrorCode | "stale_operation",
    /** Server-advised retry delay (429/503 Retry-After), clamped; else absent. */
    public retryAfterMs?: number,
  ) {
    super(message);
    this.name = "ApiError";
  }
}

/** The owner-entry paging contract uses 409 for a stale snapshot token. It
 * is safe to retry from page zero, unlike an arbitrary mutation conflict. */
function entriesRevisionConflict(): ApiError {
  return new ApiError(
    409,
    "entries changed while paging; retry the request",
    "collection_changed",
  );
}

/** Measures use the same snapshot-retry contract as entries. */
function measuresRevisionConflict(): ApiError {
  return new ApiError(
    409,
    "measures changed while paging; retry the request",
    "collection_changed",
  );
}

function consentsRevisionConflict(): ApiError {
  return new ApiError(
    409,
    "consents changed while paging; retry the request",
    "collection_changed",
  );
}

/** One entry row as the backend serializes it (EntryOut). The server is
 *  untrusted — this types the shape for callers, it is not a guarantee, and
 *  unknown extra fields (e.g. a future "sensitive" flag) pass through
 *  untouched: nothing here strips or rejects them. */
export interface ListedEntry {
  id: string;
  client_entry_id: string;
  blob: string;
  entry_date: string;
  received_at: string;
  /** Starts at one and advances on each replacement. Older servers can omit this field. */
  content_version?: number;
  /** Only present while a kept recording remains available. */
  audio?: { attachment_id: string; expires_at: string } | null;
}

/** Strict wire representation for an owner-journal snapshot revision. Keep
 * this as a string: the backend permits the full signed-64-bit range, which
 * JavaScript Numbers cannot represent exactly. */
export type EntriesRevision = string;

/** The measures snapshot marker (X-Measures-Revision): the identical wire
 *  grammar as EntriesRevision — an opaque decimal token, never a Number. */
export type MeasuresRevision = EntriesRevision;

/** A byte-bounded entry response. `nextOffset` is present only when the
 * server has more rows, and is validated before callers can act on it.
 * `revision` is null for a legacy server that does not support stable
 * snapshots. */
export interface ListedEntriesPage {
  entries: ListedEntry[];
  nextOffset: number | null;
  revision: EntriesRevision | null;
}

export interface ListEntriesPageOptions {
  since?: string;
  /** Exclusive upper bound paired with since for a calendar interval. */
  until?: string;
  limit?: number;
  offset?: number;
  pageBytes?: number;
  /** A revision returned by a preceding page. The wire name is
   * `expected_revision`; supplying it makes a changed collection return 409
   * instead of silently mixing two snapshots. */
  expectedRevision?: EntriesRevision;
}

/** One measure row as the backend serializes it (MeasureOut). Same
 *  untrusted-server posture as ListedEntry: unknown fields pass through. */
export interface ListedMeasure {
  id: string;
  client_measure_id: string;
  blob: string;
  measure_date: string;
  received_at: string;
}

/** A byte-bounded page of encrypted measures. */
export interface ListedMeasuresPage {
  measures: ListedMeasure[];
  nextOffset: number | null;
  revision: MeasuresRevision | null;
}

export interface ListMeasuresPageOptions {
  limit?: number;
  offset?: number;
  pageBytes?: number;
  /** A revision returned by a preceding page (the wire name is
   *  `expected_revision`); a changed collection answers 409 instead of
   *  silently mixing two snapshots. */
  expectedRevision?: MeasuresRevision;
}

function invalidPageResponse(
  collection: "entry" | "measure" | "consent",
): never {
  throw new ApiError(
    0,
    `invalid ${collection} page response — refusing the response`,
  );
}

/** Accept only a nonnegative integer cursor within the supported range. */
function pageNextOffset(
  collection: "entry" | "measure" | "consent",
  header: string | null,
  offset: number,
  rows: readonly unknown[],
  limit: number,
): number | null {
  if (rows.length > limit) invalidPageResponse(collection);
  const expected = offset + rows.length;
  if (!Number.isSafeInteger(expected)) invalidPageResponse(collection);
  if (header === null) return rows.length === limit ? expected : null;
  if (!/^(?:0|[1-9][0-9]*)$/.test(header)) invalidPageResponse(collection);
  const nextOffset = Number(header);
  if (
    !Number.isSafeInteger(nextOffset) ||
    rows.length === 0 ||
    nextOffset !== expected
  ) {
    invalidPageResponse(collection);
  }
  return nextOffset;
}

/** The backend's canonical nonnegative signed-64-bit decimal grammar (the
 * entries AND measures snapshot markers share it). Do not use Number()
 * here: revisions above Number.MAX_SAFE_INTEGER would be rounded and could
 * turn a valid snapshot token into a different request. */
const COLLECTION_REVISION_PATTERN = /^(?:0|[1-9][0-9]{0,18})$/;
const MAX_COLLECTION_REVISION = "9223372036854775807";

function isCollectionRevision(value: unknown): value is EntriesRevision {
  return (
    typeof value === "string" &&
    COLLECTION_REVISION_PATTERN.test(value) &&
    (value.length < MAX_COLLECTION_REVISION.length ||
      value <= MAX_COLLECTION_REVISION)
  );
}

function pageRevision(
  collection: "entry" | "measure" | "consent",
  header: string | null,
): EntriesRevision | null {
  if (header === null) return null; // headerless servers retain legacy paging
  if (!isCollectionRevision(header)) invalidPageResponse(collection);
  return header;
}

export const api = {
  setSession: async (
    token: string,
    userId: string,
    username?: string,
    options: { stillCurrent?: () => boolean; issuedAtOrigin?: string } = {},
  ) => {
    // Validate the account ID before binding the vault or encrypted records to it.
    if (!USER_ID_PATTERN.test(userId)) {
      throw new ApiError(
        0,
        "the server returned an invalid account id — refusing to trust this server",
      );
    }
    if (options.stillCurrent?.() === false)
      throw new ApiError(
        0,
        "This authentication attempt was retired",
        "stale_operation",
      );
    changeLocalSessionOwner(userId);
    const epoch = localWriteScopeEpoch();
    const check = () => {
      assertCredentialEpoch(epoch);
      if (options.stillCurrent?.() === false)
        throw new ApiError(
          0,
          "This authentication attempt was retired",
          "stale_operation",
        );
    };
    const publishing = serializedCredentials(async () => {
      try {
        check();
        await waitLocalWriteCommits();
        // All three values are session material and live encrypted at rest
        // (see secureStore): a device backup must not contain a usable token.
        check();
        const previousOwner = await secureStore.getItem(USER_ID_KEY);
        check();
        const initialized = previousOwner === userId && parseSessionCredential(await secureStore.getItem(TOKEN_KEY)) !== null;
        check();
        // Retire the bearer before replacing its identity, and publish the
        // new bearer last. A process/storage interruption at any boundary
        // therefore leaves either the intact old tuple or no usable bearer;
        // it cannot pair old-account ciphertext with a new-account token.
        await secureStore.removeItem(TOKEN_KEY);
        check();
        await secureStore.setItem(USER_ID_KEY, userId);
        check();
        if (username !== undefined)
          await secureStore.setItem(USERNAME_KEY, username);
        else if (previousOwner !== userId)
          await secureStore.removeItem(USERNAME_KEY);
        const selected = canonicalOrigin(await originOf(await getBaseUrl()));
        check();
        const issuer = options.issuedAtOrigin ?? selected;
        if (issuer !== selected) throw new OriginPinnedError(issuer, selected);
        try {
          const first = await secureStore.getItem(PINNED_ORIGIN_KEY);
          check();
          if (first === null) await secureStore.setItem(PINNED_ORIGIN_KEY, issuer);
        } catch { /* The required session binding is independent of this first-login reminder. */ }
        check();
        if (!initialized) await initializeDialogState(userId);
        check();
        await secureStore.setItem(TOKEN_KEY, JSON.stringify({ v: 2, token, issuer }));
        check();
      } catch (err) {
        // Fail closed on our own publication failure. A newer transition
        // owns its own cleanup; never erase credentials it is publishing.
        if (epoch === localWriteScopeEpoch()) {
          changeLocalSessionOwner(null);
          const cleanupEpoch = localWriteScopeEpoch();
          for (const key of [TOKEN_KEY, USER_ID_KEY, USERNAME_KEY]) {
            if (cleanupEpoch !== localWriteScopeEpoch()) break;
            try {
              await secureStore.removeItem(key);
            } catch {
              /* Preserve the original failure; token-last keeps interrupted identity writes unauthenticated. */
            }
          }
        }
        throw err;
      }
    });
    sessionPublication = { epoch, done: publishing };
    try { await publishing; }
    finally { if (sessionPublication?.done === publishing) sessionPublication = null; }
  },
  /** The first successful login origin on this device, if one was recorded. */
  pinnedOrigin: async (): Promise<string | null> => {
    try {
      return await secureStore.getItem(PINNED_ORIGIN_KEY);
    } catch {
      return null;
    }
  },
  /** Compare canonical origins before showing the server-change warning. */
  originPinChanged: async (): Promise<boolean> => {
    const pinned = await secureStore.getItemStrict(PINNED_ORIGIN_KEY);
    if (pinned === null) return false;
    const current = canonicalOrigin(await originOf(await getBaseUrl()));
    return current !== pinned;
  },
  /** Record the selected origin after the user confirms the change. */
  confirmCurrentOrigin: async (): Promise<void> => {
    const epoch = localWriteScopeEpoch();
    await serializedCredentials(async () => {
      assertCredentialEpoch(epoch);
      const origin = canonicalOrigin(await originOf(await getBaseUrl()));
      assertCredentialEpoch(epoch);
      await secureStore.setItem(PINNED_ORIGIN_KEY, origin);
      assertCredentialEpoch(epoch);
    });
  },
  getUserId: async () => secureStore.getItem(USER_ID_KEY),
  getUsername: async () => secureStore.getItem(USERNAME_KEY),
  clearSession: async () => {
    changeLocalSessionOwner(null);
    const epoch = localWriteScopeEpoch();
    return serializedCredentials(async () => {
      assertCredentialEpoch(epoch);
      await waitLocalWriteCommits();
      assertCredentialEpoch(epoch);
      await secureStore.removeItem(TOKEN_KEY);
      assertCredentialEpoch(epoch);
      await secureStore.removeItem(USER_ID_KEY);
      assertCredentialEpoch(epoch);
      await secureStore.removeItem(USERNAME_KEY);
      assertCredentialEpoch(epoch);
    });
  },
  /** Account-deletion lane: fence the retiring owner immediately and make
   * the bearer unusable before any best-effort personal-data cleanup. The
   * expected owner prevents an old deletion continuation from touching a
   * replacement account. All tuple slots are attempted even if one native
   * delete fails; token+valid-owner is the authentication invariant. */
  retireDeletedSession: async (expectedUserId: string): Promise<void> => {
    const replacementOwner = () => new ApiError(0, "A replacement account owns this session", "stale_operation");
    if (!retireLocalSessionOwner(expectedUserId)) throw replacementOwner();
    const epoch = localWriteScopeEpoch();
    return serializedCredentials(async () => {
      assertCredentialEpoch(epoch);
      await waitLocalWriteCommits();
      assertCredentialEpoch(epoch);
      const currentOwner = await secureStore.getItem(USER_ID_KEY);
      assertCredentialEpoch(epoch);
      if (currentOwner !== null && currentOwner !== expectedUserId) {
        throw replacementOwner();
      }
      let firstFailure: unknown = null;
      for (const slot of [TOKEN_KEY, USER_ID_KEY, USERNAME_KEY]) {
        assertCredentialEpoch(epoch);
        try {
          await secureStore.removeItem(slot);
        } catch (error) {
          firstFailure ??= error;
        }
      }
      assertCredentialEpoch(epoch);
      if (firstFailure !== null) throw firstFailure;
    });
  },
  isLoggedIn: async () => {
    const epoch = localWriteScopeEpoch();
    const [token, owner] = await Promise.all([
      secureStore.getItem(TOKEN_KEY),
      secureStore.getItem(USER_ID_KEY),
    ]);
    if (epoch !== localWriteScopeEpoch()) return false;
    if (token !== null) {
      const issuer = parseSessionCredential(token)?.issuer;
      const selected = await getBaseUrl();
      if (epoch !== localWriteScopeEpoch()) return false;
      const destination = parseServerUrl(selected);
      if (!destination || issuer !== canonicalOrigin(new URL(destination.url).origin)) {
        await api.clearSession();
        return false;
      }
    }
    const loggedIn = token !== null && owner !== null && USER_ID_PATTERN.test(owner);
    // A process restart loses the in-memory owner/generation contract even
    // though its encrypted credential tuple survives. Re-establish the
    // owner before boot can publish loggedIn or offer unlock; otherwise the
    // first guarded cache write runs against an unowned lifecycle.
    hydrateLocalSessionOwner(loggedIn ? owner : null);
    return loggedIn;
  },

  meta: () => request("GET", `${API_PREFIX}/meta`),

  /** Supply both KDF parameters and the wrapped data key for a v2 registration. */
  register: (
    username: string,
    saltB64: string,
    authKeyB64: string,
    ageAttestation: MinimumAgeAttestation,
    kdfParams?: KdfParams,
    wrappedDataKeyB64?: string,
  ) => {
    const hasParams = kdfParams !== undefined;
    const hasWrapped = wrappedDataKeyB64 !== undefined;
    if (hasParams !== hasWrapped) {
      throw new ApiError(
        0,
        "v2 registration requires kdf_params and wrapped_data_key together",
      );
    }
    return request(
      "POST",
      `${API_PREFIX}/auth/register`,
      {
        username,
        salt: saltB64,
        verifier: authKeyB64,
        age_attestation: ageAttestation,
        ...(hasParams ? { kdf_params: kdfParams } : {}),
        ...(hasWrapped ? { wrapped_data_key: wrappedDataKeyB64 } : {}),
      },
      {},
      { sensitive: true, noBearer: true },
    );
  },
  // POST body, never a URL path: usernames must not land in proxy access logs.
  saltFor: (username: string) =>
    request("POST", `${API_PREFIX}/auth/salt`, { username }),
  cacheSalt: async (username: string, saltB64: string) => {
    // Bind the salt to the origin it was served from: an offline unlock
    // under server B must never derive keys with server A's salt.
    // v1 envelope: pre-v1 records were a bare { o, s } — see getCachedSalt.
    return currentCredentialCache(async (check) => {
      const origin = await getBaseUrl();
      check();
      await AsyncStorage.setItem(
        saltKey(username),
        JSON.stringify({ v: 1, o: origin, s: saltB64 }),
      );
    });
  },
  /** The last server-known salt for this username FROM THE CURRENT SERVER,
   *  or null. Enables offline vault unlock without cross-origin replay. */
  getCachedSalt: async (username: string) => {
    const epoch = localWriteScopeEpoch();
    const raw = await readThroughMigrate(
      legacySaltKey(username),
      saltKey(username),
    );
    if (!raw) return null;
    try {
      const parsed = JSON.parse(raw) as {
        v?: unknown;
        o?: unknown;
        s?: unknown;
      };
      // v1 envelope, or the legacy bare { o, s } shape (no v field) — both
      // carry the same two strings; anything else refuses rather than guesses.
      const legacy = parsed.v === undefined;
      if (!(legacy || parsed.v === 1)) return null;
      if (typeof parsed.o !== "string" || typeof parsed.s !== "string")
        return null;
      if (parsed.o !== (await getBaseUrl())) return null;
      if (legacy) {
        // Read-through migration (same idiom as the mood log): refresh the
        // record to the v1 envelope so the legacy window stays bounded. A
        // failed rewrite never fails the read.
        await serializedCredentials(async () => {
          assertCredentialEpoch(epoch);
          await AsyncStorage.setItem(
            saltKey(username),
            JSON.stringify({ v: 1, o: parsed.o, s: parsed.s }),
          );
          assertCredentialEpoch(epoch);
        }).catch(() => {});
      }
      return parsed.s;
    } catch {
      return null; // legacy/corrupt record: refuse rather than guess
    }
  },
  clearCachedSalt: async (username: string) => {
    // Clear both key formats even if no read has migrated the legacy record.
    return currentCredentialCache(async (check) => {
      await AsyncStorage.removeItem(saltKey(username));
      check();
      await AsyncStorage.removeItem(legacySaltKey(username));
    });
  },
  /** Cache only the envelope returned by this server for this username. */
  cacheKeyEnvelope: async (
    username: string,
    record: KeyEnvelopeCacheRecord,
  ) => {
    return currentCredentialCache(async (check) => {
      const origin = await getBaseUrl();
      check();
      await AsyncStorage.setItem(
        envelopeKey(username),
        JSON.stringify({ v: 1, o: origin, ...record }),
      );
    });
  },
  getCachedKeyEnvelope: async (
    username: string,
  ): Promise<KeyEnvelopeCacheRecord | null> => {
    const raw = await readThroughMigrate(
      legacyEnvelopeKey(username),
      envelopeKey(username),
    );
    if (!raw) return null;
    try {
      const parsed = JSON.parse(raw) as {
        v?: unknown;
        o?: unknown;
      } & Partial<KeyEnvelopeCacheRecord>;
      if (parsed.v !== 1) return null;
      if (typeof parsed.o !== "string" || parsed.o !== (await getBaseUrl()))
        return null;
      if (parsed.scheme !== "v1" && parsed.scheme !== "v2") return null;
      if (typeof parsed.saltB64 !== "string") return null;
      if (
        parsed.scheme === "v2" &&
        (typeof parsed.wrappedB64 !== "string" ||
          parsed.kdfParams === undefined)
      ) {
        return null;
      }
      return {
        scheme: parsed.scheme,
        saltB64: parsed.saltB64,
        kdfParams: parsed.kdfParams ?? null,
        wrappedB64: parsed.wrappedB64 ?? null,
      };
    } catch {
      return null; // legacy/corrupt record: refuse rather than guess
    }
  },
  clearCachedKeyEnvelope: async (username: string) => {
    // Both forms (same completeness constraint as clearCachedSalt).
    return currentCredentialCache(async (check) => {
      await AsyncStorage.removeItem(envelopeKey(username));
      check();
      await AsyncStorage.removeItem(legacyEnvelopeKey(username));
    });
  },
  login: (username: string, authKeyB64: string) =>
    // A verifier failure during login must leave an existing bearer session intact.
    request(
      "POST",
      `${API_PREFIX}/auth/login`,
      { username, verifier: authKeyB64 },
      {},
      { sensitive: true, noBearer: true },
    ),
  /** The account's key-scheme state (bearer). v2 unlock material: salt +
   *  kdf_params + the wrapped random data key; v1 answers null envelope
   *  fields. Nothing here is a client secret — the wrapped key is
   *  password-locked ciphertext — so it ships as a plain GET. */
  keyEnvelope: (): Promise<KeyEnvelopeResponse> =>
    request("GET", `${API_PREFIX}/auth/key-envelope`),
  recoveryStatus: (): Promise<{
    enabled: boolean;
    set_at: string | null;
    scheme: "v1" | "v2";
  }> => request("GET", `${API_PREFIX}/account/recovery`),
  setupRecoveryKit: (
    passwordVerifierB64: string,
    recoveryVerifierB64: string,
    wrappedKeyB64: string,
    scheme: "v1" | "v2",
    stillCurrent?: () => boolean,
  ) =>
    request(
      "PUT",
      `${API_PREFIX}/account/recovery`,
      {
        password_verifier: passwordVerifierB64,
        verifier: recoveryVerifierB64,
        wrapped_key: wrappedKeyB64,
        // The v2 verifier is domain-separated from the raw recovery key, which stays on the device.
        scheme,
      },
      {},
      { sensitive: true, stillCurrent },
    ),
  removeRecoveryKit: (passwordVerifierB64: string, stillCurrent?: () => boolean) =>
    request(
      "DELETE",
      `${API_PREFIX}/account/recovery`,
      undefined,
      { verifier: passwordVerifierB64 },
      { sensitive: true, stillCurrent },
    ),
  recoverLogin: (
    username: string,
    recoveryVerifierB64: string,
    scheme: "v1" | "v2",
    stillCurrent?: () => boolean,
  ) =>
    // noBearer: like login, a 401 here means the recovery key was wrong —
    // the vault-lock hook must not fire on it. `scheme` says which
    // derivation the verifier used. Authentication failures are uniform;
    // clients never probe a second, weaker scheme.
    request(
      "POST",
      `${API_PREFIX}/auth/recover`,
      { username, verifier: recoveryVerifierB64, scheme },
      {},
      { sensitive: true, noBearer: true, stillCurrent },
    ),
  resetPasswordWithRecovery: (
    proofB64: string,
    body: {
      new_salt: string;
      new_verifier: string;
      new_kdf_params?: object;
      wrapped_data_key: string;
    },
    processingToken: string,
    stillCurrent?: () => boolean,
  ) =>
    request(
      "PUT",
      `${API_PREFIX}/account/recovery/password`,
      { proof: proofB64, ...body },
      { "X-Processing-Token": processingToken },
      { sensitive: true, stillCurrent },
    ),
  /** Revoke only this device’s bearer session. */
  logout: () => request("POST", `${API_PREFIX}/auth/logout`),

  createEntry: (
    clientEntryId: string,
    blobB64: string,
    entryDate: string,
    contentVersion?: number,
    localWritePermit?: LocalWritePermit,
  ) =>
    request(
      "POST",
      `${API_PREFIX}/entries`,
      {
        client_entry_id: clientEntryId,
        blob: blobB64,
        entry_date: entryDate,
        ...(contentVersion !== undefined
          ? { content_version: contentVersion }
          : {}),
      },
      {},
      { localWritePermit },
    ),
  createMeasure: (
    clientMeasureId: string,
    blobB64: string,
    measureDate: string,
    localWritePermit?: LocalWritePermit,
  ) =>
    request(
      "POST",
      `${API_PREFIX}/measures`,
      {
        client_measure_id: clientMeasureId,
        blob: blobB64,
        measure_date: measureDate,
      },
      {},
      { localWritePermit },
    ),
  /** Read one ciphertext page in the server’s deterministic, newest-first order. */
  listMeasuresPage: async (
    options: ListMeasuresPageOptions = {},
  ): Promise<ListedMeasuresPage> => {
    const limit = options.limit ?? 100;
    const offset = options.offset ?? 0;
    const pageBytes = options.pageBytes ?? MEASURE_PAGE_BYTES;
    if (
      !Number.isInteger(limit) ||
      limit < 1 ||
      limit > 500 ||
      !Number.isSafeInteger(offset) ||
      offset < 0 ||
      !Number.isInteger(pageBytes) ||
      pageBytes < 1 ||
      pageBytes > MEASURE_PAGE_BYTES ||
      (options.expectedRevision !== undefined &&
        !isCollectionRevision(options.expectedRevision))
    ) {
      throw new ApiError(
        0,
        "invalid measure page request — refusing the request",
      );
    }
    const params = new URLSearchParams({
      limit: String(limit),
      offset: String(offset),
      page_bytes: String(pageBytes),
    });
    if (options.expectedRevision !== undefined)
      params.set("expected_revision", options.expectedRevision);
    const result = (await request(
      "GET",
      `${API_PREFIX}/measures?${params.toString()}`,
      undefined,
      {},
      { includeResponse: true },
    )) as { data: unknown; response: Response };
    if (!Array.isArray(result.data)) invalidPageResponse("measure");
    const measures = result.data as ListedMeasure[];
    const nextOffsetHeader =
      typeof result.response.headers?.get === "function"
        ? result.response.headers.get("X-Next-Offset")
        : null;
    const revisionHeader =
      typeof result.response.headers?.get === "function"
        ? result.response.headers.get("X-Measures-Revision")
        : null;
    const revision = pageRevision("measure", revisionHeader);
    // Same snapshot-echo rule as entries: a pinned walk that sees a
    // different revision treats it as the retryable conflict, never a mixed
    // history. Headerless legacy servers never send expected_revision.
    if (
      options.expectedRevision !== undefined &&
      revision !== options.expectedRevision
    ) {
      throw measuresRevisionConflict();
    }
    return {
      measures,
      nextOffset: pageNextOffset(
        "measure",
        nextOffsetHeader,
        offset,
        measures,
        limit,
      ),
      revision,
    };
  },
  /** Walk the bounded pages so the result covers the entire measures collection. */
  listMeasures: async (): Promise<any[]> => {
    for (let attempt = 0; attempt <= MAX_LIST_SNAPSHOT_RESTARTS; attempt += 1) {
      try {
        const rows: any[] = [];
        const seen = new Set<string>();
        const pageSize = 500;
        const MAX_MEASURES = 2000; // mirrors the server's per-user quota
        let offset = 0;
        let revision: MeasuresRevision | null = null;
        let revisionMode: "unknown" | "snapshot" | "legacy" = "unknown";
        const getPage = async (
          pageOffset: number,
        ): Promise<ListedMeasuresPage> => {
          const result = await api.listMeasuresPage({
            limit: Math.min(pageSize, MAX_MEASURES - pageOffset),
            offset: pageOffset,
            pageBytes: MEASURE_PAGE_BYTES,
            ...(revisionMode === "snapshot" && revision !== null
              ? { expectedRevision: revision }
              : {}),
          });
          const receivedRevision = result.revision ?? null;
          if (revisionMode === "unknown") {
            revisionMode = receivedRevision === null ? "legacy" : "snapshot";
            revision = receivedRevision;
          } else if (
            (revisionMode === "snapshot" && receivedRevision !== revision) ||
            (revisionMode === "legacy" && receivedRevision !== null)
          ) {
            // A load-balanced deployment changed protocol modes during one
            // walk — restart rather than mix unpinned and pinned pages.
            throw measuresRevisionConflict();
          }
          return result;
        };
        for (let page = 0; page < MAX_MEASURES && offset < MAX_MEASURES; page += 1) {
          const result = await getPage(offset);
          for (const row of result.measures) {
            if (row && typeof row.id === "string") {
              if (seen.has(row.id)) continue; // page-boundary drift
              seen.add(row.id);
            }
            rows.push(row);
          }
          if (result.nextOffset === null) break;
          offset = result.nextOffset;
        }
        return rows;
      } catch (err) {
        if (
          err instanceof ApiError &&
          err.status === 409 &&
          attempt < MAX_LIST_SNAPSHOT_RESTARTS
        )
          continue;
        throw err;
      }
    }
    throw new ApiError(
      0,
      "could not obtain a stable measures history snapshot",
    );
  },
  /** Offline-queue upload. Identical to createEntry but pinned to the origin
   *  the queue is scoped to: the request refuses to ship (OriginPinnedError,
   *  nothing sent) if the selected server moved, so queued ciphertext can
   *  never ride a different origin's credentials. The queue always sends
   *  content_version 1 (an upload is the first generation of its id). */
  createQueuedEntry: (
    clientEntryId: string,
    blobB64: string,
    entryDate: string,
    expectedOrigin: string,
    localWritePermit?: LocalWritePermit,
  ) =>
    request(
      "POST",
      `${API_PREFIX}/entries`,
      {
        client_entry_id: clientEntryId,
        blob: blobB64,
        entry_date: entryDate,
        content_version: 1,
      },
      {},
      {
        expectedOrigin,
        localWritePermit,
        expectedUserId: localWritePermit?.userId,
      },
    ),
  /**
   * Read the stored ciphertext by stable entry ID so the offline queue can verify an ambiguous
   * upload.
   */
  getEntry: async (
    clientEntryId: string,
    expectedOrigin?: string,
    localWritePermit?: LocalWritePermit,
  ) => {
    if (!ENTRY_ID_PATTERN.test(clientEntryId)) {
      throw new ApiError(0, "invalid entry id — refusing the request");
    }
    return request(
      "GET",
      `${API_PREFIX}/entries/${encodeURIComponent(clientEntryId)}`,
      undefined,
      {},
      {
        expectedOrigin,
        localWritePermit,
        expectedUserId: localWritePermit?.userId,
      },
    ) as Promise<ListedEntry>;
  },
  /**
   * Replace the ciphertext under the same entry ID and owner binding. The expected content version
   * protects concurrent edits.
   */
  updateEntry: async (
    clientEntryId: string,
    blobB64: string,
    entryDate: string,
    contentVersion?: number,
    localWritePermit?: LocalWritePermit,
  ) => {
    if (!ENTRY_ID_PATTERN.test(clientEntryId)) {
      throw new ApiError(0, "invalid entry id — refusing the request");
    }
    return request(
      "PUT",
      `${API_PREFIX}/entries/${encodeURIComponent(clientEntryId)}`,
      {
        blob: blobB64,
        entry_date: entryDate,
        ...(contentVersion !== undefined
          ? { content_version: contentVersion }
          : {}),
      },
      {},
      { localWritePermit },
    );
  },
  /** One bounded ciphertext page. Screens use this rather than materializing
   * an entire multi-year journal in JS memory. */
  listEntriesPage: async (
    options: ListEntriesPageOptions = {},
  ): Promise<ListedEntriesPage> => {
    const limit = options.limit ?? 100;
    const offset = options.offset ?? 0;
    const pageBytes = options.pageBytes ?? ENTRY_PAGE_BYTES;
    if (
      !Number.isInteger(limit) ||
      limit < 1 ||
      limit > 500 ||
      !Number.isSafeInteger(offset) ||
      offset < 0 ||
      !Number.isInteger(pageBytes) ||
      pageBytes < 1 ||
      pageBytes > ENTRY_PAGE_BYTES ||
      (options.expectedRevision !== undefined &&
        !isCollectionRevision(options.expectedRevision))
    ) {
      throw new ApiError(
        0,
        "invalid entry page request — refusing the request",
      );
    }
    const params = new URLSearchParams({
      limit: String(limit),
      offset: String(offset),
      page_bytes: String(pageBytes),
    });
    if (options.since) params.set("since", options.since);
    if (options.until) params.set("until", options.until);
    if (options.expectedRevision !== undefined)
      params.set("expected_revision", options.expectedRevision);
    const result = (await request(
      "GET",
      `${API_PREFIX}/entries?${params.toString()}`,
      undefined,
      {},
      { includeResponse: true },
    )) as { data: unknown; response: Response };
    if (!Array.isArray(result.data)) invalidPageResponse("entry");
    const entries = result.data as ListedEntry[];
    const nextOffsetHeader =
      typeof result.response.headers?.get === "function"
        ? result.response.headers.get("X-Next-Offset")
        : null;
    const revisionHeader =
      typeof result.response.headers?.get === "function"
        ? result.response.headers.get("X-Entries-Revision")
        : null;
    const revision = pageRevision("entry", revisionHeader);
    // A modern server must echo the exact snapshot on every successful page.
    // Treat a missing/different header as a retryable conflict rather than
    // allowing a mixed history to reach the decrypting UI. Headerless legacy
    // servers never receive expected_revision in the first place.
    if (
      options.expectedRevision !== undefined &&
      revision !== options.expectedRevision
    ) {
      throw entriesRevisionConflict();
    }
    return {
      entries,
      nextOffset: pageNextOffset(
        "entry",
        nextOffsetHeader,
        offset,
        entries,
        limit,
      ),
      revision,
    };
  },
  /** Paginates through every byte-bounded page (server caps each request at
   * 500 entries and 2 MiB of encrypted blobs). Modern servers issue a
   * snapshot revision on page one; every continuation sends it back so a
   * concurrent write returns retryable 409 rather than causing offset drift.
   * Headerless servers retain the established dedupe-only fallback. */
  listEntries: async (since?: string): Promise<ListedEntry[]> => {
    for (let attempt = 0; attempt <= MAX_LIST_SNAPSHOT_RESTARTS; attempt += 1) {
      try {
        const all: ListedEntry[] = [];
        const seen = new Set<string>();
        const pageSize = 500;
        let offset = 0;
        let revision: EntriesRevision | null = null;
        let revisionMode: "unknown" | "snapshot" | "legacy" = "unknown";
        const getPage = async (
          pageOffset: number,
        ): Promise<ListedEntriesPage> => {
          const result = await api.listEntriesPage({
            since,
            limit: pageSize,
            offset: pageOffset,
            pageBytes: ENTRY_PAGE_BYTES,
            ...(revisionMode === "snapshot" && revision !== null
              ? { expectedRevision: revision }
              : {}),
          });
          // `revision` is always null|string from the real client. The nullish
          // fallback also keeps older test doubles and external callers on the
          // documented headerless path rather than accidentally sending
          // `expected_revision=undefined`.
          const receivedRevision = result.revision ?? null;
          if (revisionMode === "unknown") {
            revisionMode = receivedRevision === null ? "legacy" : "snapshot";
            revision = receivedRevision;
          } else if (
            (revisionMode === "snapshot" && receivedRevision !== revision) ||
            (revisionMode === "legacy" && receivedRevision !== null)
          ) {
            // A load-balanced deployment changed protocol modes during one
            // walk. Restart instead of mixing unpinned and pinned pages.
            throw entriesRevisionConflict();
          }
          return result;
        };
        for (let page = 0; page < MAX_LIST_PAGES; page++) {
          const result = await getPage(offset);
          for (const entry of result.entries) {
            if (seen.has(entry.client_entry_id)) continue; // legacy page-boundary drift
            seen.add(entry.client_entry_id);
            all.push(entry);
          }
          if (result.nextOffset === null) return all;
          offset = result.nextOffset;
        }
        // A header-less legacy server cannot distinguish exactly MAX_LIST_PAGES
        // full pages from one more page. Permit one *empty* terminal probe so a
        // 50k-row journal does not falsely fail at the boundary; never retain a
        // nonempty overflow response, which preserves the aggregate cap.
        const probe = await getPage(offset);
        if (probe.entries.length === 0 && probe.nextOffset === null) return all;
        // A hostile or broken server has more entries than the bounded sync may
        // retain. The probe is deliberately inspected before its rows reach
        // `all`, so the cap is real rather than merely a loop-count guard.
        throw new ApiError(
          0,
          "server keeps returning entry continuations — aborting sync, contact support or check the server",
        );
      } catch (err) {
        if (
          err instanceof ApiError &&
          err.status === 409 &&
          attempt < MAX_LIST_SNAPSHOT_RESTARTS
        )
          continue;
        throw err;
      }
    }
    throw new ApiError(0, "could not obtain a stable journal history snapshot");
  },
  /** Fetch the half-open calendar interval [since, until) within one bounded traversal. */
  listEntriesWindow: async (
    since: string,
    until: string,
    maxRows = 1500,
  ): Promise<ListedEntry[]> => {
    for (let attempt = 0; attempt <= MAX_LIST_SNAPSHOT_RESTARTS; attempt += 1) {
      try {
        const all: ListedEntry[] = [];
        const seen = new Set<string>();
        let offset = 0;
        let revision: EntriesRevision | null = null;
        let revisionMode: "unknown" | "snapshot" | "legacy" = "unknown";
        for (let page = 0; page < MAX_LIST_PAGES; page += 1) {
          const result = await api.listEntriesPage({
            since,
            until,
            limit: 500,
            offset,
            pageBytes: ENTRY_PAGE_BYTES,
            ...(revisionMode === "snapshot" && revision !== null
              ? { expectedRevision: revision }
              : {}),
          });
          const receivedRevision = result.revision ?? null;
          if (revisionMode === "unknown") {
            revisionMode = receivedRevision === null ? "legacy" : "snapshot";
            revision = receivedRevision;
          } else if (
            (revisionMode === "snapshot" && receivedRevision !== revision) ||
            (revisionMode === "legacy" && receivedRevision !== null)
          ) {
            throw entriesRevisionConflict();
          }
          for (const entry of result.entries) {
            if (seen.has(entry.client_entry_id)) continue;
            if (seen.size >= maxRows) {
              throw new ApiError(
                0,
                "entry window exceeded the on-device bound — narrowing the month view",
              );
            }
            seen.add(entry.client_entry_id);
            all.push(entry);
          }
          if (result.nextOffset === null) return all;
          offset = result.nextOffset;
        }
        throw new ApiError(
          0,
          "server keeps returning entry continuations — aborting window fetch",
        );
      } catch (err) {
        if (
          err instanceof ApiError &&
          err.status === 409 &&
          attempt < MAX_LIST_SNAPSHOT_RESTARTS
        )
          continue;
        throw err;
      }
    }
    throw new ApiError(0, "could not obtain a stable entry window snapshot");
  },
  deleteEntry: async (clientEntryId: string) => {
    // The id lands in the URL path: validate the exact shape this client
    // generates so at-rest tampering cannot steer the authenticated DELETE
    // at an arbitrary endpoint.
    if (!ENTRY_ID_PATTERN.test(clientEntryId)) {
      throw new ApiError(0, "invalid entry id — refusing the request");
    }
    return request(
      "DELETE",
      `${API_PREFIX}/entries/${encodeURIComponent(clientEntryId)}`,
    );
  },

  /** The data key is the whole journal. The app transport policy already
   * refuses every remote plain-HTTP server; retain this local check as a
   * defence-in-depth guard for a corrupted persisted base URL. */
  openProcessingSession: async (dataKeyB64: string, localWritePermit?: LocalWritePermit, stillCurrent?: () => boolean) => {
    const epoch = localWriteScopeEpoch();
    const assertCurrent = (): void => {
      assertCredentialEpoch(epoch);
      if (localWritePermit) assertLocalWritePermit(localWritePermit);
      if (stillCurrent && !stillCurrent())
        throw new ApiError(0, "The operation is no longer active; no request was sent.", "stale_operation");
    };
    assertCurrent();
    const parsed = parseServerUrl(await getBaseUrl());
    assertCurrent();
    if (parsed && parsed.insecure) {
      throw new ApiError(
        0,
        "the encryption key can only be sent over HTTPS (or localhost) — update the server URL",
      );
    }
    return request(
      "POST",
      `${API_PREFIX}/processing/sessions`,
      { data_key: dataKeyB64 },
      {},
      { sensitive: true, localWritePermit, stillCurrent },
    );
  },
  recompute: (processingToken: string, feedbackBlob?: string, stillCurrent?: () => boolean) =>
    request(
      "POST",
      `${API_PREFIX}/insights/recompute`,
      feedbackBlob
        ? ({ feedback_blob: feedbackBlob } as Record<string, unknown>)
        : undefined,
      { "X-Processing-Token": processingToken },
      { stillCurrent },
    ),
  insights: (stillCurrent?: () => boolean) =>
    request("GET", `${API_PREFIX}/insights`, undefined, {}, { stillCurrent }),
  questionToday: (stillCurrent?: () => boolean) =>
    request("GET", `${API_PREFIX}/questions/today`, undefined, {}, { stillCurrent }),

  // Exports carry the bearer and private account data. Apply the sensitive request transport
  // policy.
  exportAccount: () =>
    request(
      "GET",
      `${API_PREFIX}/account/export`,
      undefined,
      {},
      { sensitive: true },
    ),
  /** Requires the password-derived verifier: a stolen token cannot erase
   *  data. The verifier travels in the X-Account-Verifier header (the v1
   *  preference), never the URL; the server still accepts the legacy body
   *  field during the transition. */
  deleteAccount: (verifierB64: string, stillCurrent?: () => boolean) =>
    request(
      "DELETE",
      `${API_PREFIX}/account`,
      undefined,
      { "X-Account-Verifier": verifierB64 },
      { sensitive: true, stillCurrent },
    ),
  /** Explicit, re-authenticated opt-in for third-party transcript translation. */
  getLlmConsent: (): Promise<ThirdPartyConsentState> =>
    request("GET", `${API_PREFIX}/account/llm-consent`),
  /** Transcript (spoken language preserved) + detected language + English
   *  translation of the text. Audio exists server-side only for the
   *  upstream call — never stored. */
  transcribeAudio: (audioB64: string, mime: string, durationSeconds: number) =>
    request("POST", `${API_PREFIX}/audio/transcriptions`, {
      audio_b64: audioB64,
      mime,
      duration_seconds: durationSeconds,
    }),
  /** Re-translate an EDITED transcript before saving (payload v3 keeps
   *  english_text in sync with the saved text). */
  translateText: (text: string, sourceLang: string | null) =>
    request("POST", `${API_PREFIX}/audio/translations`, {
      text,
      ...(sourceLang ? { source_lang: sourceLang } : {}),
    }),
  /** Store (or replace) the kept recording for one entry — the blob is the
   *  client-side AES-GCM envelope, opaque to the server. */
  uploadAudioAttachment: (
    clientEntryId: string,
    blobB64: string,
    mime: string,
    durationSeconds: number,
    expectedOrigin?: string,
    localWritePermit?: LocalWritePermit,
  ) =>
    request(
      "POST",
      `${API_PREFIX}/audio/attachments`,
      {
        client_entry_id: clientEntryId,
        blob: blobB64,
        mime,
        duration_seconds: durationSeconds,
      },
      {},
      // Keep the upload bound to the origin where the recording was queued.
      {
        expectedOrigin,
        localWritePermit,
        expectedUserId: localWritePermit?.userId,
      },
    ),
  fetchAudioAttachment: (attachmentId: string) =>
    request(
      "GET",
      `${API_PREFIX}/audio/attachments/${encodeURIComponent(attachmentId)}`,
    ),
  deleteAudioAttachment: (attachmentId: string) =>
    request(
      "DELETE",
      `${API_PREFIX}/audio/attachments/${encodeURIComponent(attachmentId)}`,
    ),
  getVoiceConsent: (): Promise<ThirdPartyConsentState> =>
    request("GET", `${API_PREFIX}/account/voice-consent`),
  setVoiceConsent: (
    enabled: boolean,
    verifierB64: string,
    stillCurrent?: () => boolean,
    reviewed?: ReviewedThirdPartyConsent,
  ): Promise<ThirdPartyConsentState> =>
    request(
      "PUT",
      `${API_PREFIX}/account/voice-consent`,
      { enabled, verifier: verifierB64, ...(enabled && reviewed) },
      {},
      { sensitive: true, stillCurrent },
    ),
  setShareVoice: (consentId: string, enabled: boolean, verifierB64: string) =>
    request(
      "PUT",
      `${API_PREFIX}/consents/${encodeURIComponent(consentId)}/share-voice`,
      { enabled },
      { "X-Account-Verifier": verifierB64 },
      { sensitive: true },
    ),
  setLlmConsent: (
    enabled: boolean,
    verifierB64: string,
    stillCurrent?: () => boolean,
    reviewed?: ReviewedThirdPartyConsent,
  ): Promise<ThirdPartyConsentState> =>
    request(
      "PUT",
      `${API_PREFIX}/account/llm-consent`,
      { enabled, verifier: verifierB64, ...(enabled && reviewed) },
      {},
      { sensitive: true, stillCurrent },
    ),

  /** Server-side re-encryption of every stored blob under a new data key.
   *  Both keys arrive as single-use processing-session tokens; the OLD
   *  password proof gates the operation. All-or-nothing. */
  rekeyStoredData: (
    oldProcessingToken: string,
    newProcessingToken: string,
    verifierB64: string,
    credential: {
      operation_id: string;
      new_salt: string;
      new_verifier: string;
      consent_wraps: Array<{
        consent_id: string;
        therapist_wrap_pub_key: string;
        ephemeral_pub: string;
        wrapped_key: string;
      }>;
    },
  ) =>
    request(
      "POST",
      `${API_PREFIX}/processing/rekey`,
      credential,
      {
        "X-Processing-Token": oldProcessingToken,
        "X-New-Processing-Token": newProcessingToken,
        "X-Account-Verifier": verifierB64,
      },
      { sensitive: true },
    ),
  /** Retire the current login credential (salt + verifier) for a new one.
   *  Old-password proof required; bumps the server-side epoch, so every
   *  bearer (including this device's) dies with it. v2 accounts are
   *  refused with 409 key_scheme_conflict — changePassword is their path. */
  rotateCredential: (
    oldVerifierB64: string,
    newSaltB64: string,
    newVerifierB64: string,
  ) =>
    request(
      "PUT",
      `${API_PREFIX}/account/credential`,
      {
        verifier: oldVerifierB64,
        new_salt: newSaltB64,
        new_verifier: newVerifierB64,
      },
      {},
      { sensitive: true },
    ),
  /** Change the v2 credential and its data-key envelope in a single transaction. */
  changePassword: (
    oldVerifierB64: string,
    newSaltB64: string,
    newVerifierB64: string,
    wrappedDataKeyB64: string,
    processingToken: string,
    newKdfParams?: KdfParams,
  ) =>
    request(
      "PUT",
      `${API_PREFIX}/account/password`,
      {
        verifier: oldVerifierB64,
        new_salt: newSaltB64,
        new_verifier: newVerifierB64,
        wrapped_data_key: wrappedDataKeyB64,
        ...(newKdfParams !== undefined ? { new_kdf_params: newKdfParams } : {}),
      },
      { "X-Processing-Token": processingToken },
      { sensitive: true },
    ),
  /** Wrap the existing data key with the password-derived KEK when upgrading to v2. */
  upgradeKeyEnvelope: (
    kdfParams: KdfParams,
    wrappedDataKeyB64: string,
    processingToken: string,
    verifierB64: string,
    stillCurrent?: () => boolean,
  ) =>
    request(
      "POST",
      `${API_PREFIX}/account/key-envelope/upgrade`,
      { kdf_params: kdfParams, wrapped_data_key: wrappedDataKeyB64 },
      {
        "X-Processing-Token": processingToken,
        "X-Account-Verifier": verifierB64,
      },
      { sensitive: true, stillCurrent },
    ),
  /** Swap the wrapped data key of one ACTIVE grant after a rekey. */
  rewrapConsent: (
    consentId: string,
    ephemeralPubB64: string,
    wrappedKeyB64: string,
    verifierB64: string,
  ) => {
    if (!CONSENT_ID_PATTERN.test(consentId)) {
      throw new ApiError(0, "invalid consent id — refusing the request");
    }
    return request(
      "PUT",
      `${API_PREFIX}/consents/${consentId}/rewrap`,
      { ephemeral_pub: ephemeralPubB64, wrapped_key: wrappedKeyB64 },
      { "X-Account-Verifier": verifierB64 },
      { sensitive: true },
    );
  },

  /** Resolve a pairing code to WHO it belongs to. No data moves yet — the
   *  user must see the therapist's name before confirming anything. */
  pairingLookup: (code: string): Promise<PairingLookup> =>
    request("POST", `${API_PREFIX}/consents/pairing/lookup`, { code }),
  /** Grant sharing: the wrapped data key ships once, verifier-gated (the
   *  verifier header carries the password proof; sensitive = redirect-refused). */
  grantConsent: (
    code: string,
    ephemeralPubB64: string,
    wrappedKeyB64: string,
    verifierB64: string,
  ): Promise<ListedConsent> =>
    request(
      "POST",
      `${API_PREFIX}/consents`,
      {
        code,
        ephemeral_pub: ephemeralPubB64,
        wrapped_key: wrappedKeyB64,
        disclosure: SHARING_DISCLOSURE_VERSION,
      },
      { "X-Account-Verifier": verifierB64 },
      { sensitive: true },
    ),
  listConsentsPage: async (
    options: { offset?: number; expectedRevision?: string } = {},
  ): Promise<ListedConsentsPage> => {
    const offset = options.offset ?? 0;
    if (
      !Number.isSafeInteger(offset) ||
      offset < 0 ||
      offset > 1000 ||
      (options.expectedRevision !== undefined &&
        !isCollectionRevision(options.expectedRevision))
    ) {
      throw new ApiError(
        0,
        "invalid consent page request — refusing the request",
      );
    }
    const params = new URLSearchParams({
      limit: String(CONSENT_LIST_PAGE_SIZE),
      offset: String(offset),
    });
    if (options.expectedRevision !== undefined)
      params.set("expected_revision", options.expectedRevision);
    const result = (await request(
      "GET",
      `${API_PREFIX}/consents?${params.toString()}`,
      undefined,
      {},
      { includeResponse: true },
    )) as { data: unknown; response: Response };
    if (!Array.isArray(result.data)) invalidPageResponse("consent");
    const consents = result.data as ListedConsent[];
    const nextOffsetHeader =
      typeof result.response.headers?.get === "function"
        ? result.response.headers.get("X-Next-Offset")
        : null;
    const revisionHeader =
      typeof result.response.headers?.get === "function"
        ? result.response.headers.get("X-Consents-Revision")
        : null;
    const revision = pageRevision("consent", revisionHeader);
    if (
      options.expectedRevision !== undefined &&
      revision !== options.expectedRevision
    ) {
      throw consentsRevisionConflict();
    }
    return {
      consents,
      // Snapshot-aware servers define an absent header as terminal. Only a
      // headerless legacy server needs the exactly-full-page fallback.
      nextOffset:
        revision !== null && nextOffsetHeader === null
          ? null
          : pageNextOffset(
              "consent",
              nextOffsetHeader,
              offset,
              consents,
              CONSENT_LIST_PAGE_SIZE,
            ),
      revision,
    };
  },
  listConsents: async (): Promise<ListedConsent[]> => {
    for (let attempt = 0; attempt <= MAX_LIST_SNAPSHOT_RESTARTS; attempt += 1) {
      try {
        const all: ListedConsent[] = [];
        const seen = new Set<string>();
        let offset = 0;
        let revision: string | null = null;
        let revisionMode: "unknown" | "snapshot" | "legacy" = "unknown";
        for (let page = 0; page < MAX_CONSENT_LIST_PAGES; page += 1) {
          const result = await api.listConsentsPage({
            offset,
            ...(revisionMode === "snapshot" && revision !== null
              ? { expectedRevision: revision }
              : {}),
          });
          const receivedRevision = result.revision ?? null;
          if (revisionMode === "unknown") {
            revisionMode = receivedRevision === null ? "legacy" : "snapshot";
            revision = receivedRevision;
          } else if (
            (revisionMode === "snapshot" && receivedRevision !== revision) ||
            (revisionMode === "legacy" && receivedRevision !== null)
          ) {
            throw consentsRevisionConflict();
          }
          for (const consent of result.consents) {
            if (seen.has(consent.id)) continue;
            seen.add(consent.id);
            all.push(consent);
          }
          if (result.nextOffset === null) return all;
          offset = result.nextOffset;
        }
        throw new ApiError(
          0,
          "server keeps returning consent continuations — aborting the request",
        );
      } catch (err) {
        if (
          err instanceof ApiError &&
          err.status === 409 &&
          err.code === "collection_changed" &&
          attempt < MAX_LIST_SNAPSHOT_RESTARTS
        ) {
          continue;
        }
        throw err;
      }
    }
    throw new ApiError(0, "could not obtain a stable consent snapshot");
  },
  /** Revoke: verifier-gated like every disclosure-widening/narrowing action. */
  revokeConsent: async (consentId: string, verifierB64: string) => {
    if (!CONSENT_ID_PATTERN.test(consentId)) {
      throw new ApiError(0, "invalid consent id — refusing the request");
    }
    return request(
      "DELETE",
      `${API_PREFIX}/consents/${consentId}`,
      undefined,
      { "X-Account-Verifier": verifierB64 },
      { sensitive: true },
    );
  },
};
