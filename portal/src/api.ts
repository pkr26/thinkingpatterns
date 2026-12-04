/**
 * Same-origin portal API client with an in-memory bearer token.
 *
 * The sign-in destination is fixed to prevent an attacker-controlled server
 * from collecting password-derived verifiers or enrollment tokens. Production
 * routes /api through the portal's HTTPS origin; development uses Vite's proxy.
 */

const API_PREFIX = "/api/v1";

/** Request deadline (2026-09-17 audit): without one, a hung backend parks
 * the UI forever on a fetch that will never answer — the mobile client has
 * had the same 15 s cap since v1. */
const REQUEST_TIMEOUT_MS = 15_000;

/**
 * A portal token is deliberately usable only against an HTTPS origin.  The
 * sole exception is an explicit loopback server while running a development
 * or test build; accepting arbitrary `http:` here would hand a bearer token
 * to any network observer on a clinic Wi-Fi network.
 *
 * Keep this policy next to the fetch implementation rather than solely in
 * LoginView.  That way a future caller cannot bypass the form and install a
 * session for an unsafe origin programmatically.
 */
function isDevelopmentBuild(): boolean {
  return import.meta.env.DEV === true || import.meta.env.MODE === "test";
}

function isExplicitLoopback(hostname: string): boolean {
  const host = hostname.toLowerCase();
  return (
    host === "localhost" ||
    host === "127.0.0.1" ||
    host === "[::1]" ||
    host === "::1"
  );
}

export function normalizeApiBaseUrl(candidate: string): string {
  const trimmed = candidate.trim();
  if (trimmed === "") return "";
  try {
    const url = new URL(trimmed);
    const permittedProtocol =
      url.protocol === "https:" ||
      (isDevelopmentBuild() &&
        url.protocol === "http:" &&
        isExplicitLoopback(url.hostname));
    // Credentials, query strings, and fragments do not belong in a stable
    // API base.  In particular, a userinfo component is easy to misread in a
    // login form and has historically been used for URL spoofing.
    if (
      !permittedProtocol ||
      url.username ||
      url.password ||
      url.search ||
      url.hash
    )
      return "";
    return url.origin + url.pathname.replace(/\/+$/, "");
  } catch {
    return "";
  }
}

function requireSafeBaseUrl(baseUrl: string): string {
  const normalized = normalizeApiBaseUrl(baseUrl);
  if (!normalized || normalized !== baseUrl) {
    throw new ApiError(
      0,
      "use an HTTPS server URL (or an explicit local development server)",
    );
  }
  return normalized;
}

export class ApiError extends Error {
  constructor(
    public status: number,
    message: string,
    public code?: string,
  ) {
    super(message);
    this.name = "ApiError";
  }
}

interface Session {
  token: string;
  baseUrl: string;
  /** Cancels all in-flight authenticated fetches at logout / expiry. */
  controller: AbortController;
}

let session: Session | null = null;

export function setSession(token: string, baseUrl: string): void {
  if (!token.trim()) throw new ApiError(0, "invalid empty session token");
  const safeBaseUrl = requireSafeBaseUrl(baseUrl);
  // A replacement session must not leave requests for the old clinician
  // account alive in the background.
  clearSession();
  session = { token, baseUrl: safeBaseUrl, controller: new AbortController() };
  // A new session re-arms the 401 latch below: every sign-in gets its own
  // one-shot expiry fire, even without a page reload in between.
  unauthorizedFired = false;
}

export function clearSession(): void {
  session?.controller.abort();
  session = null;
}

export function hasSession(): boolean {
  return session !== null;
}

function message(detail: unknown, status: number): string {
  return detailToMessage(detail, status);
}

/** Server-provided detail is attacker-controllable text (a hostile or
 * compromised backend): cap length, strip URLs (ANY scheme — tel:,
 * custom-app schemes, not just http), scheme-less domains, phone-like
 * digit runs, and invisible/bidi characters so the role=alert banner can
 * never be turned into a phishing surface ("contact
 * mindpattern-support.example.com or call 555-0134" aimed at clinicians).
 * Ported from web/src/api/client.ts — FE-1, pentest 2026-09-29; that copy
 * was itself ported from the mobile client's F2 sanitizer, so all three
 * clients now sanitize identically. The corpus lives in tests/api.test.ts. */
const MAX_ERROR_MESSAGE_CHARS = 200;

export function sanitizeDetail(text: string): string {
  const stripped = text
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    // Bidi overrides / isolates and zero-width characters: invisible
    // homoglyph tricks that can flip or disguise error-dialog text.
    // U+2060-U+206F (word joiner, invisible math/operators) and U+FEFF
    // are in the strip set because the 2026-09-19 mobile audit smuggled a
    // word joiner INSIDE a domain ("bit\u2060.ly") so the domain rules
    // below never matched it. Invisibles go FIRST so the domain regexes
    // see the cleaned text.
    .replace(/[\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff]/g, "")
    .replace(/https?:\/\/\S+/gi, "")
    // Any other scheme://… (evilapp://pay, ftp://…) — same phishing class;
    // the scheme AND its payload go, like the http case above.
    .replace(/[a-z][a-z0-9+.-]*:\/\/\S+/gi, "")
    // Scheme-less domains ("go to evil.com/support") — ANY alpha TLD of
    // 2-24 chars, never an allowlist: the 2026-09-19 mobile audit walked
    // bit.ly / mindpattern-support.de / discord.gg straight through the
    // old com|net|org|… list. Over-stripping ("node.js" in a stack
    // trace) is the safe direction for attacker-controlled text.
    .replace(/\b(?:[a-z0-9-]+\.)+[a-z]{2,24}\b(?::\d+)?(?:\/\S*)?/gi, "")
    // Phone-like digit runs ("call 555-0134") — separators included.
    .replace(/\d[\d\s().-]{2,}\d/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return stripped.length > MAX_ERROR_MESSAGE_CHARS
    ? `${stripped.slice(0, MAX_ERROR_MESSAGE_CHARS)}…`
    : stripped;
}

/** Map a server error body's `detail` to banner copy. FastAPI validation
 * errors put a list of message objects there; both shapes sanitize.
 * Exported for tests: the sanitization is a security property. */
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

/** Finish the header wait even if an alternate fetch ignores its signal. */
function waitForResponseHeaders(pending: Promise<Response>, signal: AbortSignal): Promise<Response> {
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    if (signal.aborted) onAbort();
    else signal.addEventListener("abort", onAbort, { once: true });
    void pending.then(
      (response) => {
        signal.removeEventListener("abort", onAbort);
        if (signal.aborted) {
          if (response instanceof Response) void response.body?.cancel().catch(() => undefined);
          return;
        }
        resolve(response);
      },
      (error) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

/** fetch with a deadline; a timeout surfaces as the same ApiError(0, …)
 * shape as an unreachable server. */
async function fetchWithTimeout(
  url: string,
  init: RequestInit,
  expectedOrigin: string,
  sessionSignal?: AbortSignal,
): Promise<Response> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout>;
  const cleanup = (): void => {
    clearTimeout(timer);
    sessionSignal?.removeEventListener("abort", abortForSessionEnd);
  };
  const abortForSessionEnd = (): void => {
    controller.abort();
    cleanup();
  };
  timer = setTimeout(() => {
    controller.abort();
    cleanup();
  }, REQUEST_TIMEOUT_MS);
  if (sessionSignal?.aborted) controller.abort();
  else
    sessionSignal?.addEventListener("abort", abortForSessionEnd, {
      once: true,
    });
  try {
    controller.signal.throwIfAborted();
    const pending = fetch(url, {
      ...init,
      // Credentials are supplied only in Authorization, never ambient
      // cookies.  Refusing redirects means a 30x cannot forward that bearer
      // token to another origin before this code gets to inspect it.
      credentials: "omit",
      redirect: "error",
      cache: "no-store",
      referrerPolicy: "no-referrer",
      signal: controller.signal,
    });
    let response = await waitForResponseHeaders(pending, controller.signal);
    // Browsers normally reject redirect:error before exposing a response.
    // This explicit check also protects alternate fetch implementations and
    // makes the invariant visible in tests.
    if (response.url) {
      try {
        if (new URL(response.url).origin !== new URL(expectedOrigin).origin) {
          throw new ApiError(
            0,
            "server redirected the request to a different origin",
          );
        }
      } catch (err) {
        if (err instanceof ApiError) throw err;
        throw new ApiError(0, "server returned an invalid response origin");
      }
    }
    // HEAD and 204 responses finish at the headers. Never try to consume
    // a body or turn an acknowledged atomic commit into a transport error.
    if (init.method === "HEAD" || response.status === 204) {
      void response.body?.cancel().catch(() => undefined);
      cleanup();
      return response;
    }
    if (response instanceof Response && response.body)
      response = guardResponseStream(
        response,
        controller,
        cleanup,
        16 * 1024 * 1024,
      );
    for (const method of [
      "text",
      "json",
      "arrayBuffer",
      "blob",
      "formData",
    ] as const) {
      const original = response[method]?.bind(response);
      if (!original) continue;
      Object.defineProperty(response, method, {
        configurable: true,
        value: async () => {
          let detachAbort = () => {};
          try {
            // Race consumption against abort even for alternate fetch implementations that ignore its signal.
            const value = await new Promise<unknown>((resolve, reject) => {
              const onAbort = (): void => {
                // An already-settled native body can notify an earlier
                // observer that signs out synchronously. Its queued result
                // must reach this consumer before that sign-out's abort.
                queueMicrotask(() =>
                  reject(
                    new ApiError(
                      0,
                      sessionSignal?.aborted
                        ? "session ended"
                        : "request timed out while reading response",
                    ),
                  ),
                );
              };
              if (controller.signal.aborted) {
                onAbort();
                return;
              }
              controller.signal.addEventListener("abort", onAbort, {
                once: true,
              });
              detachAbort = () => controller.signal.removeEventListener("abort", onAbort);
              void Promise.resolve(original()).then(resolve, reject);
            });
            if (controller.signal.aborted)
              throw new ApiError(0, "session ended or response timed out");
            return value;
          } finally {
            detachAbort();
            cleanup();
          }
        },
      });
    }
    return response;
  } catch (err) {
    cleanup();
    if (err instanceof ApiError) throw err;
    if (err instanceof Error && err.name === "AbortError") {
      if (sessionSignal?.aborted) throw new ApiError(0, "session ended");
      throw new ApiError(
        0,
        `request timed out after ${REQUEST_TIMEOUT_MS / 1000}s`,
      );
    }
    throw err;
  }
}

/** Session-expiry hook (2026-09-17): any 401 fires this ONCE per session
 *  (setSession re-arms it) — App swaps the whole UI to an explicit
 *  "session expired" sign-in instead of a cryptic banner while keys sit
 *  in memory. */
let unauthorizedHandler: (() => void) | null = null;
let unauthorizedFired = false;
export function setUnauthorizedHandler(fn: (() => void) | null): void {
  unauthorizedHandler = fn;
  unauthorizedFired = false;
}

interface ApiResponse<T> {
  data: T;
  headers: Headers;
}

/** Authenticated request retaining response headers for the few endpoints
 * whose pagination contract is header-based.  Keeping parsing and status
 * handling centralized prevents a header-aware caller from accidentally
 * bypassing the session/redirect protections above. */
async function requestWithResponse<T>(
  method: string,
  path: string,
  body?: unknown,
  extraHeaders: Record<string, string> = {},
): Promise<ApiResponse<T>> {
  const activeSession = session;
  if (!activeSession) throw new ApiError(0, "not signed in");
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Authorization: `Bearer ${activeSession.token}`,
    ...extraHeaders,
  };
  let response: Response;
  try {
    response = await fetchWithTimeout(
      `${activeSession.baseUrl}${API_PREFIX}${path}`,
      {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
      },
      activeSession.baseUrl,
      activeSession.controller.signal,
    );
  } catch (err) {
    if (err instanceof ApiError) throw err;
    throw new ApiError(0, "server unreachable — check your connection");
  }
  // A fetch implementation can resolve despite an abort race.  Do not parse
  // or return protected content once logout / expiry has replaced the
  // session that initiated this request.
  if (session !== activeSession) throw new ApiError(0, "session ended");
  if (response.status === 401 && !unauthorizedFired) {
    unauthorizedFired = true;
    unauthorizedHandler?.();
  }
  if (method === "HEAD") {
    if (session !== activeSession) throw new ApiError(0, "session ended");
    if (!response.ok) throw new ApiError(response.status, message(undefined, response.status));
    return { data: null as T, headers: response.headers };
  }
  if (response.status === 204)
    return { data: null as T, headers: response.headers };
  const data = (await response.json().catch((err) => {
    if (!response.ok && err instanceof SyntaxError) return {};
    throw err;
  })) as { detail?: unknown; code?: unknown };
  if (session !== activeSession) throw new ApiError(0, "session ended");
  if (!response.ok) {
    throw new ApiError(
      response.status,
      message(data?.detail, response.status),
      typeof data?.code === "string" ? data.code : undefined,
    );
  }
  return { data: data as T, headers: response.headers };
}

async function request<T>(
  method: string,
  path: string,
  body?: unknown,
  extraHeaders: Record<string, string> = {},
): Promise<T> {
  return (await requestWithResponse<T>(method, path, body, extraHeaders)).data;
}

// --- unauthenticated auth flow (uses the same request core, no token) ------

async function authRequest<T>(
  baseUrl: string,
  method: string,
  path: string,
  body?: unknown,
  extraHeaders: Record<string, string> = {},
): Promise<T> {
  const safeBaseUrl = requireSafeBaseUrl(baseUrl);
  let response: Response;
  try {
    response = await fetchWithTimeout(
      `${safeBaseUrl}${API_PREFIX}${path}`,
      {
        method,
        headers: { "Content-Type": "application/json", ...extraHeaders },
        body: body === undefined ? undefined : JSON.stringify(body),
      },
      safeBaseUrl,
    );
  } catch (err) {
    if (err instanceof ApiError) throw err;
    throw new ApiError(0, "server unreachable — check your connection");
  }
  const data = (await response.json().catch((err) => {
    if (err instanceof SyntaxError) return {};
    throw err;
  })) as { detail?: unknown; code?: unknown };
  if (!response.ok) {
    throw new ApiError(
      response.status,
      message(data?.detail, response.status),
      typeof data?.code === "string" ? data.code : undefined,
    );
  }
  return data as T;
}

export interface TokenResponse {
  token: string;
  user_id: string;
  expires_in: number;
  role: string;
  /** The account's key scheme (2026-09-26 wave). OPTIONAL and ignored by
   *  this client: therapist accounts stay v1 (the envelope is a patient-
   * side scheme), and the portal treats the bearer as an opaque string —
   *  unknown response fields must never break session adoption. */
  key_scheme?: string;
  /** Clinician data routes remain blocked until mandatory MFA enrollment. */
  mfa_enrollment_required?: boolean;
}

/** The therapist-side pairing SAS read (2026-09-26): the SAME "123 456"
 *  the patient's app shows for this live pairing session, plus the wrap
 *  key's coarse fingerprint. Both humans compare them out of band. */
export interface TherapistPairingSas {
  sas: string;
  wrap_key_fingerprint: string;
  expires_in: number;
}

/** Non-personal deployment policy advertised by GET /meta. */
export interface ServerMeta {
  sharing_available: boolean;
}

export const MINIMUM_AGE_ATTESTATION = "minimum_age_confirmed_v1" as const;

export const auth = {
  meta: (baseUrl: string) => authRequest<ServerMeta>(baseUrl, "GET", "/meta"),
  saltFor: (baseUrl: string, username: string) =>
    authRequest<{ salt: string }>(baseUrl, "POST", "/auth/salt", { username }),
  login: (
    baseUrl: string,
    username: string,
    verifierB64: string,
    totpCode?: string,
  ) =>
    authRequest<TokenResponse>(
      baseUrl,
      "POST",
      "/auth/login",
      totpCode === undefined
        ? { username, verifier: verifierB64 }
        : { username, verifier: verifierB64, totp_code: totpCode },
    ),
  registerTherapist: (
    baseUrl: string,
    payload: {
      username: string;
      salt: string;
      verifier: string;
      display_name: string;
      wrap_pub_key: string;
      wrap_key_blob: string;
      age_attestation: typeof MINIMUM_AGE_ATTESTATION;
    },
    enrollmentToken?: string,
  ) =>
    authRequest<TokenResponse>(
      baseUrl,
      "POST",
      "/therapist/register",
      payload,
      enrollmentToken?.trim()
        ? { "X-Therapist-Enrollment-Token": enrollmentToken.trim() }
        : {},
    ),

  /** S-12 (pentest 2026-09-26): revoke a JUST-MINTED bearer the portal is
   *  about to throw away — the patient-role rejection path used to drop the
   *  token locally while it stayed live server-side for its full TTL. Same
   *  hardening and keepalive contract as api.logout(), but on explicit
   *  credentials (the session is not installed yet, and must never be).
   *  Best-effort like logout(): callers swallow failures. */
  logoutBearer: async (baseUrl: string, token: string): Promise<null> => {
    let response: Response;
    try {
      response = await fetchWithTimeout(
        `${baseUrl}${API_PREFIX}/auth/logout`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${token}`,
          },
          keepalive: true,
        },
        baseUrl,
      );
    } catch {
      return null;
    }
    if (response.status === 204) return null;
    await response.json().catch((err) => {
      if (err instanceof SyntaxError) return {};
      throw err;
    });
    return null;
  },
};

// --- authenticated therapist endpoints (backend schemas) ----------------------

export interface TherapistMe {
  notes_keyring_blob?: string | null;
  custody_version?: number;
  username: string;
  display_name: string;
  wrap_pub_key: string;
  wrap_key_blob: string;
  /** Additive (2026-09-22): honest TOTP state for the security panel. */
  totp_enabled?: boolean;
}

/** One row of the therapist's own action history (2026-09-21 audit B-4):
 *  every portal read/write, newest first. `patient_name` is null on
 *  self-lifecycle rows (e.g. wrap-key rotation). */
export interface AccessLogRow {
  at: string;
  action: string;
  patient_name: string | null;
}

export interface Patient {
  user_id: string;
  username: string;
  status: string;
  granted_at: string;
  revoked_at: string | null;
  ephemeral_pub: string | null;
  wrapped_key: string | null;
  /** Voice-sharing grant (VOICE_PLAN 2026-09-29, audit M-8): whether the
   *  patient lets this therapist fetch kept voice recordings. OPTIONAL
   *  and additive — a backend whose consent listing predates the field
   *  omits it, and every consumer FAILS CLOSED (undefined reads as "no
   *  grant"; the server enforces the identical wall with 403
   *  consent_voice_share_required on the audio fetch). */
  share_voice?: boolean;
  /** Caseload summary (2026-09-19): ECIES-wrapped to this therapist at the
   *  patient's last recompute; null until that first recompute and after a
   *  revoke. Decrypted locally with decryptCaseloadSummary. */
  summary_blob?: string | null;
  summary_eph_pub?: string | null;
  summary_updated_at?: string | null;
}

/** Revoked relationship rows are retained, so an active patient may be
 * displaced beyond the first page. Keep this in sync with the server cap. */
export const THERAPIST_PATIENT_PAGE_SIZE = 200;
export const MAX_THERAPIST_PATIENT_PAGES = 6;

export interface PatientListPage {
  patients: Patient[];
  nextOffset: number | null;
  /** Undefined only for a pre-snapshot server. */
  revision?: string;
}

function patientsRevisionConflict(): ApiError {
  return new ApiError(
    409,
    "patients changed while paging; retry the request",
    "collection_changed",
  );
}

export interface InsightsSummary {
  phase: string;
  active_days: number;
  streak: number;
  days_remaining: number;
  blob: string | null;
  /** Analysis generation echoed OUTSIDE the ciphertext (backend
   *  schemas.InsightsResponse): "must equal the ``state_seq`` inside the
   *  decrypted payload and must never decrease" — the rollback-replay
   *  sentinel the patient clients verify (web/src/stateSeqGuard.ts) and
   *  that PatientView consumes after decrypting the blob (2026-09-26
   *  audit L: the field used to be dropped here entirely, so the guard
   *  could never fire on the therapist path). */
  state_seq: number;
}

/** 2026-09-26 audit L: the insights `state_seq` echo is a security
 *  sentinel, so it is validated like every other numeric wire field — a
 *  canonical non-negative safe integer. A float, string, NaN, or negative
 *  value must never reach the equality check in the view, where it could
 *  silently pass (NaN !== NaN) or be coerced into a "match". */
function validatedStateSeq(value: unknown, resource: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new ApiError(
      0,
      `server returned an invalid ${resource} state sequence`,
    );
  }
  return value;
}

export interface PortalEntry {
  id: string;
  client_entry_id: string;
  blob: string;
  entry_date: string;
  received_at: string;
  /** Additive (backend EntryOut, 2026-09-20 M-2): the row's content
   * generation — v2 entries bind it into the four-part entry AAD. Older
   * serialized shapes without the field still decode (additive rule). */
  content_version?: number;
  /** Unexpired kept-recording metadata (VOICE_PLAN 2026-09-29); absent on
   *  entries without audio and on pre-voice backends. */
  audio?: { attachment_id: string; expires_at: string } | null;
}

/** GET /therapist/patients/{id}/audio/{attachmentId} (VOICE_PLAN): the
 *  encrypted recording + playback metadata. Requires the consent's
 *  share_voice grant; every fetch is audit-logged server-side. */
export interface PortalAudioAttachment {
  id: string;
  client_entry_id: string;
  blob: string;
  mime_type: string;
  duration_seconds: number;
  size_bytes: number;
  created_at: string;
  expires_at: string;
}

/** The backend caps a therapist evidence response at 25 rows and 2 MiB of
 * raw ciphertext.  Never expose a caller-controlled larger page request. */
export const THERAPIST_ENTRY_PAGE_SIZE = 25;
export const THERAPIST_ENTRY_PAGE_BYTES = 2 * 1024 * 1024;

export interface PortalMeasure {
  id: string;
  client_measure_id: string;
  blob: string;
  measure_date: string;
  received_at: string;
}

/** One measures page request (audit L-76 / M-4, 2026-09-20): the backend
 *  serves this many rows per request at most (its own cap is 500) over the
 *  deterministic order measure_date DESC, received_at DESC, id DESC.
 *  100 stays well under the server cap on every backend generation,
 *  keeping each response small while the caller pages. */
export const THERAPIST_MEASURE_PAGE_SIZE = 100;

/** 2026-09-26 audit L: the measures byte budget — the identical A-3
 *  contract entries and notes already run. The server byte-truncates a
 *  page to this many raw ciphertext bytes when the caller opts in with
 *  `page_bytes`, and answers an explicit 413 to a legacy unopted request
 *  that would exceed it (backend read_patient_measures). */
export const THERAPIST_MEASURE_PAGE_BYTES = 2 * 1024 * 1024;

export interface PatientMeasuresPage {
  measures: PortalMeasure[];
  /** Absent means this page completed the deterministic listing. */
  nextOffset: number | null;
  /** The immutable snapshot revision advertised by a revision-aware
   *  backend (X-Measures-Revision); undefined is deliberate compatibility
   *  mode for an older headerless backend. */
  revision?: string;
}

export interface PatientEntriesPage {
  entries: PortalEntry[];
  /** Absent means this filtered result set is complete. */
  nextOffset: number | null;
  /**
   * The immutable snapshot revision advertised by a revision-aware backend.
   * Undefined is deliberate compatibility mode for an older headerless
   * backend; callers must then retain the bounded offset fallback.
   */
  revision?: string;
}

function validatedNextOffset(
  header: string | null,
  offset: number,
  rowCount: number,
  pageSize: number,
  resource: string,
): number | null {
  if (header === null) {
    // Compatibility with an older backend that ignores `page_bytes` and has
    // no continuation header: a full requested page is the one unambiguous
    // signal that another offset may exist. A short page remains terminal.
    // The caller's finite page cap bounds the one harmless extra request
    // when the total is an exact multiple of pageSize.
    return rowCount === pageSize ? offset + rowCount : null;
  }
  // Decimal-only parsing avoids Number("1e3"), signs, whitespace, and
  // precision loss quietly changing pagination state.
  if (!/^(?:0|[1-9][0-9]*)$/.test(header)) {
    throw new ApiError(
      0,
      `server returned an invalid ${resource} continuation`,
    );
  }
  const nextOffset = Number(header);
  // Offset pagination must advance exactly past the materialized rows. This
  // catches a malformed/proxy-injected cursor before it can loop or skip
  // evidence, including the impossible "more after an empty page" case.
  if (
    !Number.isSafeInteger(nextOffset) ||
    rowCount === 0 ||
    nextOffset !== offset + rowCount
  ) {
    throw new ApiError(
      0,
      `server returned an invalid ${resource} continuation`,
    );
  }
  return nextOffset;
}

/** The server's snapshot counter is a signed 64-bit integer. Keep it as its
 * canonical decimal wire representation: a JavaScript number would lose the
 * low bits for most valid server values, and then bind a continuation to the
 * wrong snapshot. */
const MAX_SIGNED_64_REVISION = "9223372036854775807";

function isCanonicalRevision(revision: string): boolean {
  return (
    /^(?:0|[1-9][0-9]{0,18})$/.test(revision) &&
    (revision.length < MAX_SIGNED_64_REVISION.length ||
      (revision.length === MAX_SIGNED_64_REVISION.length &&
        revision <= MAX_SIGNED_64_REVISION))
  );
}

/** Parse the optional collection snapshot token without ever allowing an
 * arbitrary response header to become a continuation query value. */
function validatedRevision(
  header: string | null,
  expectedRevision: string | undefined,
  resource: string,
): string | undefined {
  if (header === null) {
    // A headerless server predates snapshots. It is safe to use its legacy
    // bounded pagination only before a snapshot has been established; once
    // a continuation carries a revision, silently dropping it would reopen
    // cross-page drift.
    if (expectedRevision !== undefined) {
      throw new ApiError(0, `server dropped the ${resource} snapshot revision`);
    }
    return undefined;
  }
  if (!isCanonicalRevision(header)) {
    throw new ApiError(
      0,
      `server returned an invalid ${resource} snapshot revision`,
    );
  }
  if (expectedRevision !== undefined && header !== expectedRevision) {
    throw new ApiError(
      0,
      `server returned a changed ${resource} snapshot revision`,
    );
  }
  return header;
}

function assertExpectedRevision(
  revision: string | undefined,
  resource: string,
): void {
  if (revision !== undefined && !isCanonicalRevision(revision)) {
    throw new ApiError(0, `invalid ${resource} snapshot revision`);
  }
}

export interface Note {
  id: string;
  client_note_id: string;
  pattern_pid: string | null;
  blob: string;
  created_at: string;
  updated_at: string;
  /** Additive (backend NoteOut, 2026-09-26 audit item 15): the note's
   * optimistic-concurrency version — 1 on create, +1 on every changing
   * PATCH. The portal echoes it back as base_version on edits; older
   * serialized shapes without the field still decode (additive rule). */
  version?: number;
}

/** One superseded revision of a note (P3, 2026-09-21): the prior blob
 *  (same AAD as the live note) and when it was superseded. */
export interface NoteRevision {
  id: string;
  blob: string;
  created_at: string;
}

/** Notes have a larger item-count bound than evidence pages, but the server
 * still byte-truncates at 2 MiB and advertises continuation explicitly. */
export const THERAPIST_NOTE_PAGE_SIZE = 100;
export const THERAPIST_NOTE_PAGE_BYTES = 2 * 1024 * 1024;

export interface PatientNotesPage {
  notes: Note[];
  /** Absent means this therapist-private chart is complete. */
  nextOffset: number | null;
  /** Undefined when the connected backend predates snapshot pagination. */
  revision?: string;
}

export const api = {
  /** 2026-09-26 audit M-P1: server-side revocation for every lock boundary
   *  (sign-out button, 10-minute idle lock, 401 expiry latch, bfcache
   *  restore). Since the 2026-09-26 remediation wave the server revokes
   *  THIS bearer's jti (per-device sign-out — other sessions of the same
   *  account stay live); a legacy jti-less bearer still falls back to the
   *  account-wide epoch bump server-side. The default token TTL is 24h,
   *  so without this call a bearer copied off a shared clinic machine
   *  stayed valid long after "sign out".
   *
   *  Deliberately does NOT ride the session's AbortController (the same
   *  contract as the web client's logout): the caller fires this
   *  immediately before clearSession(), whose abort would cancel the very
   *  revocation the request exists to perform. Every other hardening stays
   *  — 15 s deadline, no ambient credentials, redirect refusal, response
   *  origin recheck — and the request runs on the token captured at call
   *  time. Callers MUST treat it as best-effort: a failure (offline
   *  backend, already-dead token) is theirs to swallow, never to block the
   *  local lockdown with. The 401 latch is intentionally not wired here —
   *  logout is fired from inside lockDown, and re-entering the handler
   *  from it would recurse into a second teardown mid-lockdown. */
  logout: async (): Promise<null> => {
    const activeSession = session;
    if (!activeSession) throw new ApiError(0, "not signed in");
    let response: Response;
    try {
      response = await fetchWithTimeout(
        `${activeSession.baseUrl}${API_PREFIX}/auth/logout`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${activeSession.token}`,
          },
          // 2026-09-26 audit follow-up (portal N-2): the audit doc's
          // keepalive requirement — a logout fired at sign-out must
          // survive the tab being closed/navigated inside the fetch
          // window (no body, so the 64 KiB keepalive cap is irrelevant).
          keepalive: true,
        },
        activeSession.baseUrl,
      );
    } catch (err) {
      if (err instanceof ApiError) throw err;
      throw new ApiError(0, "server unreachable — check your connection");
    }
    if (response.status === 204) return null;
    const data = (await response.json().catch((err) => {
      if (err instanceof SyntaxError) return {};
      throw err;
    })) as { detail?: unknown; code?: unknown };
    if (!response.ok) {
      throw new ApiError(
        response.status,
        message(data?.detail, response.status),
        typeof data?.code === "string" ? data.code : undefined,
      );
    }
    return null;
  },
  me: () => request<TherapistMe>("GET", "/therapist/me"),
  installNotesCustody: (payload: {
    verifier: string;
    operation_id: string;
    expected_custody_version: number;
    custody_version: number;
    notes_keyring_blob: string;
  }) => request<null>("PUT", "/therapist/custody", payload),
  changePasswordAtomic: (payload: {
    verifier: string;
    operation_id: string;
    expected_custody_version: number;
    custody_version: number;
    new_salt: string;
    new_verifier: string;
    wrap_pub_key: string;
    wrap_key_blob: string;
    notes_keyring_blob: string;
  }) => request<null>("PUT", "/therapist/password", payload),
  /** The newest 100 of this therapist's own audited actions (B-4). */
  accessLog: () =>
    request<AccessLogRow[]>("GET", "/therapist/access-log?limit=100"),
  patientsPage: async (
    params: { offset?: number; expectedRevision?: string } = {},
  ): Promise<PatientListPage> => {
    const offset = params.offset ?? 0;
    if (!Number.isSafeInteger(offset) || offset < 0 || offset > 1000) {
      throw new ApiError(0, "invalid patient page offset");
    }
    assertExpectedRevision(params.expectedRevision, "patients");
    const search = new URLSearchParams({
      limit: String(THERAPIST_PATIENT_PAGE_SIZE),
      offset: String(offset),
    });
    if (params.expectedRevision !== undefined)
      search.set("expected_revision", params.expectedRevision);
    const response = await requestWithResponse<Patient[]>(
      "GET",
      `/therapist/patients?${search.toString()}`,
    );
    if (
      !Array.isArray(response.data) ||
      response.data.length > THERAPIST_PATIENT_PAGE_SIZE
    ) {
      throw new ApiError(0, "server returned an invalid patients page");
    }
    const revision = validatedRevision(
      response.headers.get("X-Patients-Revision"),
      undefined,
      "patients",
    );
    if (
      params.expectedRevision !== undefined &&
      revision !== params.expectedRevision
    ) {
      throw patientsRevisionConflict();
    }
    return {
      patients: response.data,
      nextOffset:
        revision === undefined
          ? validatedNextOffset(
              response.headers.get("X-Next-Offset"),
              offset,
              response.data.length,
              THERAPIST_PATIENT_PAGE_SIZE,
              "patients",
            )
          : response.headers.get("X-Next-Offset") === null
            ? null
            : validatedNextOffset(
                response.headers.get("X-Next-Offset"),
                offset,
                response.data.length,
                THERAPIST_PATIENT_PAGE_SIZE,
                "patients",
              ),
      revision,
    };
  },
  patients: async (): Promise<Patient[]> => {
    for (let attempt = 0; attempt <= 1; attempt += 1) {
      try {
        const all: Patient[] = [];
        const seen = new Set<string>();
        let offset = 0;
        // undefined is the initial page, null is the legacy wire format,
        // and a string pins all remaining pages to one snapshot.
        let revision: string | null | undefined;
        for (let page = 0; page < MAX_THERAPIST_PATIENT_PAGES; page += 1) {
          const result = await api.patientsPage({
            offset,
            ...(typeof revision === "string" ? { expectedRevision: revision } : {}),
          });
          const receivedRevision = result.revision ?? null;
          if (revision !== undefined && receivedRevision !== revision) {
            throw patientsRevisionConflict();
          }
          revision = receivedRevision;
          for (const patient of result.patients) {
            if (seen.has(patient.user_id)) continue;
            seen.add(patient.user_id);
            all.push(patient);
          }
          if (result.nextOffset === null) return all;
          offset = result.nextOffset;
        }
        throw new ApiError(
          0,
          "server keeps returning patient continuations — aborting the request",
        );
      } catch (err) {
        if (
          err instanceof ApiError &&
          err.status === 409 &&
          err.code === "collection_changed" &&
          attempt < 1
        ) {
          continue;
        }
        throw err;
      }
    }
    throw new ApiError(0, "could not obtain a stable patient snapshot");
  },
  checkPatientSharing: (userId: string) =>
    request<null>("HEAD", `/therapist/patients/${encodeURIComponent(userId)}/insights`),
  patientInsights: async (userId: string): Promise<InsightsSummary> => {
    const summary = await request<InsightsSummary>(
      "GET",
      `/therapist/patients/${encodeURIComponent(userId)}/insights`,
    );
    if (summary === null || typeof summary !== "object") {
      throw new ApiError(0, "server returned an invalid insights summary");
    }
    // 2026-09-26 audit L: surface the echoed generation as a validated
    // integer — PatientView compares it against the seq embedded in the
    // decrypted blob (rollback-replay detection).
    return {
      ...summary,
      state_seq: validatedStateSeq(summary.state_seq, "insights"),
    };
  },
  /** 2026-09-26 audit L: the measures traversal now runs the IDENTICAL
   *  snapshot-revision contract as entries and notes (backend
   *  read_patient_measures, ported A-3): byte-bounded pages opt in via
   *  `page_bytes`, continuation comes from the validated X-Next-Offset
   *  header, and every page after the first carries the pinned
   *  `expected_revision` — a concurrent patient create answers 409
   *  collection_changed instead of letting offset paging over the DESC
   *  list duplicate or silently drop rows. The legacy limit/offset-only
   *  shape (and the caller-side id-dedupe heuristic it forced) is gone. */
  patientMeasures: async (
    userId: string,
    params: { offset?: number; expectedRevision?: string } = {},
  ): Promise<PatientMeasuresPage> => {
    const offset = params.offset ?? 0;
    if (!Number.isSafeInteger(offset) || offset < 0) {
      throw new ApiError(0, "invalid measure page offset");
    }
    assertExpectedRevision(params.expectedRevision, "measures");
    const search = new URLSearchParams();
    search.set("limit", String(THERAPIST_MEASURE_PAGE_SIZE));
    // Explicitly opt into a byte-short page. Older portals that do not know
    // X-Next-Offset receive a clear 413 rather than silently losing rows.
    search.set("page_bytes", String(THERAPIST_MEASURE_PAGE_BYTES));
    if (offset > 0) search.set("offset", String(offset));
    if (params.expectedRevision !== undefined) {
      search.set("expected_revision", params.expectedRevision);
    }
    const response = await requestWithResponse<PortalMeasure[]>(
      "GET",
      `/therapist/patients/${encodeURIComponent(userId)}/measures?${search.toString()}`,
    );
    if (
      !Array.isArray(response.data) ||
      response.data.length > THERAPIST_MEASURE_PAGE_SIZE
    ) {
      throw new ApiError(0, "server returned an invalid measures page");
    }
    return {
      measures: response.data,
      nextOffset: validatedNextOffset(
        response.headers.get("X-Next-Offset"),
        offset,
        response.data.length,
        THERAPIST_MEASURE_PAGE_SIZE,
        "measures",
      ),
      revision: validatedRevision(
        response.headers.get("X-Measures-Revision"),
        params.expectedRevision,
        "measures",
      ),
    };
  },
  /** Fetch one kept voice recording for playback (VOICE_PLAN 2026-09-29).
   *  The consent must carry share_voice; the server audit-logs every
   *  access. Returns the encrypted blob — decryption stays client-side. */
  patientAudio: (
    userId: string,
    attachmentId: string,
  ): Promise<PortalAudioAttachment> =>
    request<PortalAudioAttachment>(
      "GET",
      `/therapist/patients/${encodeURIComponent(userId)}/audio/${encodeURIComponent(attachmentId)}`,
    ),

  patientEntries: async (
    userId: string,
    params: {
      since?: string;
      until?: string;
      offset?: number;
      expectedRevision?: string;
    } = {},
  ): Promise<PatientEntriesPage> => {
    const offset = params.offset ?? 0;
    if (!Number.isSafeInteger(offset) || offset < 0) {
      throw new ApiError(0, "invalid evidence page offset");
    }
    assertExpectedRevision(params.expectedRevision, "evidence");
    const search = new URLSearchParams();
    if (params.since) search.set("since", params.since);
    if (params.until) search.set("until", params.until);
    search.set("limit", String(THERAPIST_ENTRY_PAGE_SIZE));
    // Opt in explicitly so an older portal cannot mistake a byte-truncated
    // response for the end of its evidence window.
    search.set("page_bytes", String(THERAPIST_ENTRY_PAGE_BYTES));
    if (offset > 0) search.set("offset", String(offset));
    if (params.expectedRevision !== undefined) {
      search.set("expected_revision", params.expectedRevision);
    }
    const response = await requestWithResponse<PortalEntry[]>(
      "GET",
      `/therapist/patients/${encodeURIComponent(userId)}/entries?${search.toString()}`,
    );
    if (
      !Array.isArray(response.data) ||
      response.data.length > THERAPIST_ENTRY_PAGE_SIZE
    ) {
      throw new ApiError(0, "server returned an invalid evidence page");
    }
    return {
      entries: response.data,
      nextOffset: validatedNextOffset(
        response.headers.get("X-Next-Offset"),
        offset,
        response.data.length,
        THERAPIST_ENTRY_PAGE_SIZE,
        "evidence",
      ),
      revision: validatedRevision(
        response.headers.get("X-Entries-Revision"),
        params.expectedRevision,
        "evidence",
      ),
    };
  },
  notes: async (
    userId: string,
    params: { offset?: number; expectedRevision?: string } = {},
  ): Promise<PatientNotesPage> => {
    const offset = params.offset ?? 0;
    if (!Number.isSafeInteger(offset) || offset < 0) {
      throw new ApiError(0, "invalid note page offset");
    }
    assertExpectedRevision(params.expectedRevision, "note");
    const search = new URLSearchParams();
    search.set("limit", String(THERAPIST_NOTE_PAGE_SIZE));
    // Explicitly opt into a byte-short page. Older portals that do not know
    // X-Next-Offset receive a clear 413 rather than silently losing notes.
    search.set("page_bytes", String(THERAPIST_NOTE_PAGE_BYTES));
    if (offset > 0) search.set("offset", String(offset));
    if (params.expectedRevision !== undefined) {
      search.set("expected_revision", params.expectedRevision);
    }
    const response = await requestWithResponse<Note[]>(
      "GET",
      `/therapist/patients/${encodeURIComponent(userId)}/notes?${search.toString()}`,
    );
    if (
      !Array.isArray(response.data) ||
      response.data.length > THERAPIST_NOTE_PAGE_SIZE
    ) {
      throw new ApiError(0, "server returned an invalid note page");
    }
    return {
      notes: response.data,
      nextOffset: validatedNextOffset(
        response.headers.get("X-Next-Offset"),
        offset,
        response.data.length,
        THERAPIST_NOTE_PAGE_SIZE,
        "note",
      ),
      revision: validatedRevision(
        response.headers.get("X-Notes-Revision"),
        params.expectedRevision,
        "note",
      ),
    };
  },
  createNote: (
    userId: string,
    payload: {
      client_note_id: string;
      pattern_pid?: string | null;
      blob: string;
      custody_version?: number;
    },
  ) =>
    request<Note>(
      "POST",
      `/therapist/patients/${encodeURIComponent(userId)}/notes`,
      payload,
    ),
  noteRevisions: (noteId: string) =>
    request<NoteRevision[]>(
      "GET",
      `/therapist/notes/${encodeURIComponent(noteId)}/revisions`,
    ),
  /** Deep-audit 2026-09-28 HIGH fix: the backend made base_version
   * REQUIRED on PATCH (2026-09-26 audit item 15 — fail-closed optimistic
   * concurrency for clinical notes); sending {blob} alone 400'd every
   * note edit. baseVersion is the version of the note this edit was
   * based on (Note.version); the server answers 409 version_conflict
   * when a colleague's edit landed first. */
  /** 2026-10-01 audit C3: one-time batch re-seal of legacy note blobs
   *  (and their revision history) under the v2 identity key, during a
   *  password change while both keys are available. Verifier-gated like
   *  every credential move; all-or-nothing per request. */
  rekeyNotes: (
    verifierB64: string,
    items: Array<{
      note_id: string;
      blob: string;
      base_version: number;
      revision_blobs: Array<{ revision_id: string; blob: string }>;
    }>,
    expectedWrapPubKey: string,
    custodyVersion?: number,
  ) =>
    request<null>(
      "PUT",
      "/therapist/notes/rekey",
      {
        items, expected_wrap_pub_key: expectedWrapPubKey,
        ...(custodyVersion === undefined
          ? {}
          : { custody_version: custodyVersion }),
      },
      { "X-Account-Verifier": verifierB64 },
    ),
  updateNote: (
    noteId: string,
    blob: string,
    baseVersion: number,
    custodyVersion?: number,
  ) =>
    request<Note>("PATCH", `/therapist/notes/${encodeURIComponent(noteId)}`, {
      blob,
      base_version: baseVersion,
      ...(custodyVersion === undefined
        ? {}
        : { custody_version: custodyVersion }),
    }),
  deleteNote: (noteId: string) =>
    request<null>("DELETE", `/therapist/notes/${encodeURIComponent(noteId)}`),
  newPairingCode: () =>
    request<{ code: string; expires_in: number }>(
      "POST",
      "/therapist/pairing-codes",
    ),
  /** The therapist-side SAS read (2026-09-26): the patient reads their
   *  verification code (and their account id) back after entering this
   *  session's pairing code; entering that id here pulls the SAS the
   *  SERVER derived for the same (code, wrap key, patient) triple, so the
   *  two humans can compare by voice before the grant is confirmed. The
   *  code rides the X-Pairing-Code HEADER (never the URL — a live
   *  single-use credential must not sit on request lines that generic
   *  proxies and logs capture); the account id rides the query string (an
   *  opaque random id the patient reads aloud). Unknown/expired/consumed
   *  codes answer the flat 404 — indistinguishable by design. */
  pairingSas: (patientUserId: string, pairingCode: string) =>
    request<TherapistPairingSas>(
      "GET",
      `/therapist/pairing/sas?patient_user_id=${encodeURIComponent(patientUserId)}`,
      undefined,
      { "X-Pairing-Code": pairingCode },
    ),
  /** Audit NEW-3 / F.4 (2026-09-22): PUT /account/credential — rotate the
   *  LOGIN credential (backend schemas.CredentialRotateRequest). Verifier-
   *  gated on the CURRENT password's derived verifier, so a stolen bearer
   *  cannot swap the credential and lock the real user out; new_salt and
   *  new_verifier carry the register payload's shapes (16 and 32 raw
   *  bytes, base64). The server bumps the token epoch on success, so every
   *  bearer — this session's included — dies with the 204: the caller must
   *  sign the user out immediately after and say why. */
  rotateCredential: (
    verifierB64: string,
    newSaltB64: string,
    newVerifierB64: string,
  ) =>
    request<null>("PUT", "/account/credential", {
      verifier: verifierB64,
      new_salt: newSaltB64,
      new_verifier: newVerifierB64,
    }),
  /** Audit NEW-3 / F.4 (2026-09-22): PUT /therapist/wrap-key — re-publish
   *  the sharing keypair (backend schemas.WrapKeyRotateRequest). The proof
   *  of password knowledge rides the X-Account-Verifier header (the body
   *  stays the register payload's {wrap_pub_key, wrap_key_blob} shape).
   *  Three callers: the password change re-seals the SAME private key
   *  under the new password-derived KEK (ordering contract: this FIRST,
   *  while both passwords are derivable, THEN rotateCredential), the
   *  recovery form undoes that window, and the compromise rotation
   *  publishes a genuinely fresh keypair. */
  rotateWrapKey: (
    verifierB64: string,
    wrapPubKeyB64: string,
    wrapKeyBlobB64: string,
    expectedCustodyVersion?: number,
  ) =>
    request<null>(
      "PUT",
      "/therapist/wrap-key",
      {
        wrap_pub_key: wrapPubKeyB64,
        wrap_key_blob: wrapKeyBlobB64,
        ...(expectedCustodyVersion === undefined
          ? {}
          : { expected_custody_version: expectedCustodyVersion }),
      },
      { "X-Account-Verifier": verifierB64 },
    ),
  /** Therapist TOTP administration (mandatory before patient-data access).
   *  Three-step enrollment is verifier-gated: setup arms a
   *  PENDING secret and shows it exactly once; enable proves the
   *  authenticator holds it; disable requires the verifier AND a fresh
   *  code (so neither a phished password nor a stolen bearer strips the
   *  factor). See the README security section for the full contract. */
  totpSetup: (verifierB64: string) =>
    request<{ secret_base32: string; otpauth_uri: string }>(
      "POST",
      "/account/totp/setup",
      { verifier: verifierB64 },
    ),
  /** S-3 (pentest 2026-09-26): enable now answers 200 with the one-time
   *  recovery-code set — the ONLY time these codes exist in the clear.
   *  Each is a single-use 10-char code redeemable at sign-in in place of
   *  the 6-digit authenticator code. */
  totpEnable: (verifierB64: string, code: string) =>
    request<{ backup_codes: string[]; session: TokenResponse }>("POST", "/account/totp/enable", {
      verifier: verifierB64,
      code,
    }),
  totpDisable: (verifierB64: string, code: string) =>
    request<null>("POST", "/account/totp/disable", {
      verifier: verifierB64,
      code,
    }),
};

/** Fence every stream read, including callers consuming Response.body directly. */
function guardResponseStream(
  response: Response,
  controller: AbortController,
  cleanup: () => void,
  maxBytes: number,
): Response {
  if (!response.body) return response;
  const reader = response.body.getReader();
  let received = 0;
  let finished = false;
  let detachAbort = () => {};
  const finish = () => {
    finished = true;
    detachAbort();
    cleanup();
  };
  const stream = new ReadableStream<Uint8Array>({
    start(target) {
      const abort = () => {
        if (!finished) {
          finish();
          target.error(new ApiError(0, "session ended or response timed out"));
          void reader.cancel().catch(() => undefined);
        }
      };
      if (controller.signal.aborted) abort();
      else {
        controller.signal.addEventListener("abort", abort, { once: true });
        detachAbort = () => controller.signal.removeEventListener("abort", abort);
      }
    },
    async pull(target) {
      if (finished) return;
      try {
        const row = await reader.read();
        if (finished || controller.signal.aborted) return;
        if (row.done) {
          finish();
          target.close();
          return;
        }
        received += row.value.byteLength;
        if (received > maxBytes)
          throw new ApiError(
            0,
            "Server response exceeded this client's safe size limit.",
          );
        target.enqueue(row.value);
      } catch (err) {
        if (!finished) {
          finish();
          target.error(err);
          void reader.cancel().catch(() => undefined);
        }
      }
    },
    cancel(reason) {
      finish();
      return reader.cancel(reason);
    },
  });
  const guarded = new Response(stream, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
  Object.defineProperty(guarded, "url", { value: response.url });
  return guarded;
}
