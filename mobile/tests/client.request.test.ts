/**
 * The real api client (no module mock): fetch is stubbed at the global so
 * every request() branch runs — headers, 204, error mapping, timeout,
 * unreachable, malformed JSON — plus the stored-URL policy and the
 * listEntries pagination loop.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import storage from "./helpers/storageMock";
import {
  api,
  ApiError,
  DEFAULT_BASE_URL,
  detailToMessage,
  ENTRY_PAGE_BYTES,
  getBaseUrl,
  isInsecureHttpAllowed,
  MEASURE_PAGE_BYTES,
  setBaseUrl,
  setUnauthorizedHandler,
} from "../src/api/client";
import { captureLocalWritePermit, changeLocalSessionOwner } from "../src/localWriteGuard";

// The real client validates the FINAL url of every response (redirect
// hardening); node Response objects carry url === "" so the mock pins a
// same-origin url on every stubbed response by default.
const jsonResponse = (
  body: unknown,
  status = 200,
  url = DEFAULT_BASE_URL,
  headers: Record<string, string> = {},
): Response => {
  const response = new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
  Object.defineProperty(response, "url", { value: url });
  return response;
};

beforeEach(() => {
  storage.__reset();
  vi.stubGlobal("fetch", vi.fn(async () => jsonResponse({ ok: true })));
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("stored base URL policy", () => {
  it("defaults to the local dev server", async () => {
    expect(await getBaseUrl()).toBe(DEFAULT_BASE_URL);
    // The suite's environment mirrors a DEV build (tests/helpers/
    // i18nSetup.ts sets __DEV__ = true), so the default here is the dev
    // branch of the build-selected constant.
    expect(DEFAULT_BASE_URL).toBe("http://localhost:8000");
  });

  // 2026-09-26 audit LOW: the default is __DEV__-selected — a release
  // build must never silently default to the device-local dev server.
  it("selects the default by build: release builds get the loud HTTPS placeholder", async () => {
    const originalDevDescriptor = Object.getOwnPropertyDescriptor(globalThis, "__DEV__");
    try {
      vi.stubGlobal("__DEV__", false);
      vi.resetModules();
      const release = await import("../src/api/client");
      // The single release-config point: a PLACEHOLDER origin, never a real
      // deployment — operators must replace it at release-config time, and
      // a build left on it fails loudly (no such host) rather than quietly
      // shipping a dev default.
      expect(release.PRODUCTION_BASE_URL).toBe("https://api.mindpattern.example");
      expect(release.DEFAULT_BASE_URL).toBe(release.PRODUCTION_BASE_URL);
      expect(release.DEFAULT_BASE_URL).not.toContain("localhost");
      // …and the placeholder is still a valid product-grammar URL, so the
      // release default survives parseServerUrl without special-casing.
      expect(release.parseServerUrl(release.DEFAULT_BASE_URL)).not.toBeNull();
      expect(Reflect.deleteProperty(globalThis, "__DEV__")).toBe(true);
      expect("__DEV__" in globalThis).toBe(false);
      vi.resetModules();
      await expect(import("../src/api/client")).resolves.toMatchObject({
        PRODUCTION_BASE_URL: release.PRODUCTION_BASE_URL,
        DEFAULT_BASE_URL: release.PRODUCTION_BASE_URL,
      });
    } finally {
      if (originalDevDescriptor) Object.defineProperty(globalThis, "__DEV__", originalDevDescriptor);
      else Reflect.deleteProperty(globalThis, "__DEV__");
      vi.resetModules();
    }
  });

  it("persists valid https URLs and clears the insecure flag", async () => {
    expect(await setBaseUrl("https://api.example.com:8443/v1/")).toBeNull();
    expect(await getBaseUrl()).toBe("https://api.example.com:8443/v1");
    expect(await isInsecureHttpAllowed()).toBe(false);
  });

  it("rejects malformed URLs with actionable guidance", async () => {
    expect(await setBaseUrl("not a url")).toMatch(/full URL like https/);
    expect(await setBaseUrl("ftp://example.com")).toMatch(/full URL like https/);
    expect(await setBaseUrl("https://api.example.com:abc")).toMatch(/full URL like https/);
    expect(await setBaseUrl("https://api.example.com:65536")).toMatch(/full URL like https/);
    expect(await getBaseUrl()).toBe(DEFAULT_BASE_URL);
  });

  it("refuses plain-HTTP remote servers without explicit consent", async () => {
    const error = await setBaseUrl("http://nas.lan:8000");
    expect(error).toMatch(/plain HTTP/i);
    expect(await getBaseUrl()).toBe(DEFAULT_BASE_URL);
  });

  it("never permits a remote cleartext server, even with a legacy consent flag", async () => {
    expect(await setBaseUrl("http://nas.lan:8000", { allowInsecure: true })).toMatch(/plain HTTP/i);
    expect(await getBaseUrl()).toBe(DEFAULT_BASE_URL);
    expect(await isInsecureHttpAllowed()).toBe(false);
    expect(await isInsecureHttpAllowed("http://nas.lan:8000")).toBe(false);
  });

  // 2026-09-26 audit LOW: a corrupt persisted base URL (restored backup,
  // tampering) used to hit `new URL(base)` BEFORE the graceful refusal —
  // callers received a raw TypeError instead of the typed ApiError(0) every
  // failure branch is written against.
  it("a corrupt persisted base URL is a typed ApiError refusal, never a raw TypeError", async () => {
    await storage.setItem("@mindpattern/base_url", "::::not a url");
    await expect(getBaseUrl()).resolves.toBe("::::not a url"); // corrupt value persisted
    const failure = await api.meta().catch((err: unknown) => err);
    expect(failure).toBeInstanceOf(ApiError);
    expect(failure).toMatchObject({
      status: 0,
      message: expect.stringContaining("refusing to send data to an invalid or cleartext remote server URL"),
    });
    expect(fetch).not.toHaveBeenCalled(); // nothing reached the network
  });

  it("does not retain a legacy cleartext-consent exception", async () => {
    await setBaseUrl("http://nas.lan:8000", { allowInsecure: true });
    expect(await isInsecureHttpAllowed()).toBe(false);
    await setBaseUrl("http://other.lan:8000", { allowInsecure: true });
    expect(await isInsecureHttpAllowed("http://nas.lan:8000")).toBe(false);
    expect(await isInsecureHttpAllowed("http://other.lan:8000")).toBe(false);
  });

  it("allows loopback http without consent and records it as not-allowed", async () => {
    expect(await setBaseUrl("http://127.0.0.1:9000")).toBeNull();
    expect(await getBaseUrl()).toBe("http://127.0.0.1:9000");
    expect(await isInsecureHttpAllowed()).toBe(false);
  });

  // M1: a live session token must never travel to a newly configured origin.
  it("clears the stored session when the base URL changes origin", async () => {
    await setBaseUrl("https://old.example.com");
    await api.setSession("tok-secret", "abababababababababababababababab", "alice");
    await api.cacheSalt("alice", "c2FsdA==");
    await storage.setItem("@mindpattern/last_recompute_user-1", "2026-09-04");
    await storage.setItem("@mindpattern/unlockproof_user-1", "cHJvb2Y=");
    await storage.setItem("mindpattern.moodlog.user-1", "blob");
    expect(await api.isLoggedIn()).toBe(true);

    expect(await setBaseUrl("https://evil.example.com")).toBeNull();
    expect(await api.isLoggedIn()).toBe(false);
    expect(await api.getUserId()).toBeNull();
    expect(await api.getUsername()).toBeNull();
    // Origin-bound local state is wiped too: another server's salt/proof/
    // stamp/mood-log must never leak into the new origin's account.
    // Audit 2026-09-28: the salt cache keys are now base64url-encoded per
    // username (offlineQueue's scopeId discipline) — the purge covers BOTH
    // the encoded form and any legacy raw-username key.
    expect(await storage.getItem("@mindpattern/salt_YWxpY2U")).toBeNull();
    expect(await storage.getItem("@mindpattern/salt_alice")).toBeNull();
    expect(await storage.getItem("@mindpattern/last_recompute_user-1")).toBeNull();
    expect(await storage.getItem("@mindpattern/unlockproof_user-1")).toBeNull();
    expect(await storage.getItem("mindpattern.moodlog.user-1")).toBeNull();

    // The very next request carries NO Authorization header to the new origin.
    vi.stubGlobal("fetch", vi.fn(async () => jsonResponse({ ok: true }, 200, "https://evil.example.com/api/v1/meta")));
    await api.meta();
    const [, init] = vi.mocked(fetch).mock.calls[0] as [string, RequestInit];
    expect((init.headers as Record<string, string>).Authorization).toBeUndefined();
  });

  it("keeps the session when the saved URL is unchanged", async () => {
    await setBaseUrl("https://same.example.com");
    await api.setSession("tok-secret", "abababababababababababababababab", "alice");
    expect(await setBaseUrl("https://same.example.com")).toBeNull();
    expect(await api.isLoggedIn()).toBe(true);
  });

  it("fails closed before publishing a new origin when exhaustive key enumeration is unavailable", async () => {
    await setBaseUrl("https://old.example.com");
    await api.setSession("tok-secret", "abababababababababababababababab", "alice");
    const originalGetAllKeys = storage.getAllKeys.bind(storage);
    (storage as { getAllKeys: typeof storage.getAllKeys }).getAllKeys = async () => {
      throw new Error("getAllKeys unsupported on this platform");
    };
    try {
      await expect(setBaseUrl("https://new.example.com")).rejects.toThrow("getAllKeys unsupported");
    } finally {
      (storage as { getAllKeys: typeof storage.getAllKeys }).getAllKeys = originalGetAllKeys;
    }
    // Credentials are still retired immediately, but the destination is not
    // exposed until every old-origin account slot can be proven gone.
    expect(await getBaseUrl()).toBe("https://old.example.com");
    expect(await api.isLoggedIn()).toBe(false);
  });
});

describe("request plumbing", () => {
  it("sends JSON with the bearer token when a session exists", async () => {
    await api.setSession("tok-1", "abababababababababababababababab", "alice");
    await api.meta();
    const [url, init] = vi.mocked(fetch).mock.calls[0] as [string, RequestInit];
    expect(url).toBe(`${DEFAULT_BASE_URL}/api/v1/meta`);
    expect(init.method).toBe("GET");
    expect(init.headers).toMatchObject({ "Content-Type": "application/json", Authorization: "Bearer tok-1" });
  });

  it("omits Authorization when not logged in", async () => {
    await api.meta();
    const [, init] = vi.mocked(fetch).mock.calls[0] as [string, RequestInit];
    expect((init.headers as Record<string, string>).Authorization).toBeUndefined();
  });

  it("returns parsed JSON bodies", async () => {
    await api.setSession("test-session", "a".repeat(32), "alice");
    vi.mocked(fetch).mockResolvedValue(jsonResponse({ phase: "insight" }));
    expect(await api.insights()).toEqual({ phase: "insight" });
  });

  it("returns null for 204 and never parses a body", async () => {
    await api.setSession("test-session", "a".repeat(32), "alice");
    vi.mocked(fetch).mockResolvedValue(new Response(null, { status: 204 }));
    expect(await api.logout()).toBeNull();
  });

  it("maps error details to ApiError (string, validation list, absent)", async () => {
    await api.setSession("test-session", "a".repeat(32), "alice");
    vi.mocked(fetch).mockResolvedValue(jsonResponse({ detail: "nope" }, 403));
    await expect(api.insights()).rejects.toMatchObject({ status: 403, message: "nope" });

    vi.mocked(fetch).mockResolvedValue(jsonResponse({ detail: [{ msg: "field required" }] }, 422));
    await expect(api.createEntry("e", "b", "2026-01-01")).rejects.toMatchObject({ status: 422, message: "field required" });

    vi.mocked(fetch).mockResolvedValue(jsonResponse({ odd: true }, 500));
    await expect(api.insights()).rejects.toMatchObject({ status: 500, message: "request failed (500)" });

    // Malformed JSON on an error status falls back to the status message.
    vi.mocked(fetch).mockResolvedValue(new Response("<html>", { status: 502 }));
    await expect(api.insights()).rejects.toMatchObject({ status: 502, message: "request failed (502)" });
  });

  it("treats a response body that is not JSON as empty on success", async () => {
    vi.mocked(fetch).mockResolvedValue(new Response("not json", { status: 200 }));
    await expect(api.meta()).resolves.toEqual({});
  });

  it("reports request timeouts distinctly from unreachable servers", async () => {
    const messageOf = async (): Promise<string> => {
      const error = await api.meta().catch((e) => e);
      expect(error.status).toBe(0);
      return error.message as string;
    };

    const aborted = Object.assign(new Error("The operation was aborted"), { name: "AbortError" });
    vi.mocked(fetch).mockRejectedValue(aborted);
    expect(await messageOf()).toBe("request timed out after 15s");

    // An Error that is NOT an AbortError must land on unreachable, not timeout.
    vi.mocked(fetch).mockRejectedValue(new TypeError("fetch failed"));
    expect(await messageOf()).toBe("server unreachable — check the server URL or your connection");

    // Non-Error rejections land on the same unreachable path.
    vi.mocked(fetch).mockRejectedValue("boom" as never);
    expect(await messageOf()).toBe("server unreachable — check the server URL or your connection");

    // A non-Error carrying an AbortError name still lacks instanceof Error.
    vi.mocked(fetch).mockRejectedValue({ name: "AbortError" } as never);
    expect(await messageOf()).toBe("server unreachable — check the server URL or your connection");
  });

  it("clears the timeout timer once the request settles", async () => {
    vi.useFakeTimers();
    try {
      let capturedSignal: AbortSignal | undefined;
      vi.mocked(fetch).mockImplementation(
        ((_url: unknown, init?: RequestInit) => {
          capturedSignal = init?.signal as AbortSignal;
          return Promise.resolve(jsonResponse({ ok: true }));
        }) as never,
      );
      await api.meta();
      // Long past the 15s timeout: the completed request's signal must never
      // be aborted — the timer was cleared in the finally block.
      await vi.advanceTimersByTimeAsync(60_000);
      expect(capturedSignal?.aborted).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("aborts stalled requests through the 15s timeout controller", async () => {
    vi.useFakeTimers();
    try {
      vi.mocked(fetch).mockImplementation(
        ((_url: unknown, init?: RequestInit) =>
          new Promise((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () =>
              reject(Object.assign(new Error("The operation was aborted"), { name: "AbortError" })),
            );
          })) as never,
      );
      const pending = api.meta();
      const error = await (async () => {
        const result = pending.catch((e) => e);
        await vi.advanceTimersByTimeAsync(15_000);
        return result;
      })();
      expect(error.status).toBe(0);
      expect(error.message).toBe("request timed out after 15s");
    } finally {
      vi.useRealTimers();
    }
  });

  it("ApiError carries status and name", () => {
    const err = new ApiError(418, "teapot");
    expect(err).toBeInstanceOf(Error);
    expect(err.name).toBe("ApiError");
    expect(err.status).toBe(418);
  });
});

describe("401 session-death hook", () => {
  afterEach(() => {
    setUnauthorizedHandler(null);
  });

  it("invokes the handler on an authenticated 401 BEFORE throwing, for every endpoint", async () => {
    await api.setSession("tok-1", "abababababababababababababababab", "alice");
    const calls: string[] = [];
    // The handler observes the vault state at invocation time; here we just
    // record the call order relative to the thrown ApiError.
    (setUnauthorizedHandler as (handler: () => void) => void)(() => calls.push("locked"));
    vi.mocked(fetch).mockImplementation(async () => jsonResponse({ detail: "invalid token" }, 401));

    // Insights fetch and question fetch — the audit's inconsistent pair.
    await expect(api.insights()).rejects.toMatchObject({ status: 401 });
    await expect(api.questionToday()).rejects.toMatchObject({ status: 401 });
    expect(calls).toEqual(["locked", "locked"]);
  });

  it("does NOT trip on a 401 that carried no token (failed login = bad credentials, not session death)", async () => {
    const handler = vi.fn();
    setUnauthorizedHandler(handler);
    vi.mocked(fetch).mockResolvedValue(jsonResponse({ detail: "bad verifier" }, 401));
    await expect(api.login("alice", "dg==")).rejects.toMatchObject({ status: 401 });
    expect(handler).not.toHaveBeenCalled();
  });

  it("login never sends the bearer and never locks the vault, even mid-session (H-2 wart)", async () => {
    // A biometric-unlocked session holds a live token while reauth verifies
    // a password online. A wrong password answers 401 — that must stay
    // "wrong password", not fire the vault-lock hook under the alert.
    await api.setSession("tok-1", "abababababababababababababababab", "alice");
    const handler = vi.fn();
    setUnauthorizedHandler(handler);
    vi.mocked(fetch).mockResolvedValue(jsonResponse({ detail: "bad verifier" }, 401));
    await expect(api.login("alice", "wrong-verifier")).rejects.toMatchObject({ status: 401 });
    expect(handler).not.toHaveBeenCalled();
    // And the stale bearer is not shipped on the verifier-authenticated
    // request at all.
    const sent = vi.mocked(fetch).mock.calls[0]?.[1];
    expect(sent?.headers).not.toHaveProperty("Authorization");
  });

  it("a throwing handler never masks the 401 ApiError", async () => {
    await api.setSession("tok-1", "abababababababababababababababab", "alice");
    setUnauthorizedHandler(() => {
      throw new Error("hook exploded");
    });
    vi.mocked(fetch).mockResolvedValue(jsonResponse({ detail: "invalid token" }, 401));
    await expect(api.insights()).rejects.toMatchObject({ status: 401, message: "invalid token" });
  });

  it("works with no handler registered (hook is optional)", async () => {
    await api.setSession("tok-1", "abababababababababababababababab", "alice");
    setUnauthorizedHandler(null);
    vi.mocked(fetch).mockResolvedValue(jsonResponse({ detail: "invalid token" }, 401));
    await expect(api.insights()).rejects.toMatchObject({ status: 401 });
  });

  it("erases only on explicit account-death proof, with gone limited to account lifecycle routes", async () => {
    const owner = "abababababababababababababababab";
    await api.setSession("tok-1", owner, "alice");
    const handler = vi.fn();
    setUnauthorizedHandler(handler);

    vi.mocked(fetch).mockResolvedValueOnce(jsonResponse({ detail: "resource gone", code: "gone" }, 410));
    await expect(api.insights()).rejects.toMatchObject({ status: 410, code: "gone" });
    expect(handler).not.toHaveBeenCalled();

    vi.mocked(fetch).mockResolvedValueOnce(jsonResponse({ detail: "attachment expired", code: "audio_expired" }, 410));
    await expect(api.insights()).rejects.toMatchObject({ status: 410, code: "audio_expired" });
    expect(handler).not.toHaveBeenCalled();

    vi.mocked(fetch).mockResolvedValueOnce(jsonResponse({ detail: "deleted", code: "account_deleted" }, 410));
    await expect(api.insights()).rejects.toMatchObject({ status: 410, code: "account_deleted" });
    expect(handler).toHaveBeenLastCalledWith(expect.objectContaining({ accountDeleted: true, userId: owner }));

    handler.mockClear();
    vi.mocked(fetch).mockResolvedValueOnce(jsonResponse({ detail: "gone", code: "gone" }, 410));
    await expect(api.deleteAccount("verifier")).rejects.toMatchObject({ status: 410, code: "gone" });
    expect(handler).toHaveBeenCalledWith(expect.objectContaining({ accountDeleted: true, userId: owner }));
  });
});

describe("session storage helpers", () => {
  it("rehydrates the active write owner before a cold-start session is published", async () => {
    const owner = "abababababababababababababababab";
    await api.setSession("tok", owner, "alice");
    // Simulate process-local lifecycle loss while the encrypted credential
    // tuple remains durable.
    changeLocalSessionOwner(null);
    expect(() => captureLocalWritePermit(owner)).toThrow(/account\/session changed/);
    await expect(api.isLoggedIn()).resolves.toBe(true);
    expect(() => captureLocalWritePermit(owner)).not.toThrow();
  });

  it("stores and clears token, user id and username", async () => {
    expect(await api.isLoggedIn()).toBe(false);
    await api.setSession("tok", "abababababababababababababababab");
    expect(await api.getUserId()).toBe("abababababababababababababababab");
    expect(await api.getUsername()).toBeNull();

    await api.setSession("tok", "abababababababababababababababab", "alice");
    expect(await api.getUsername()).toBe("alice");
    expect(await api.isLoggedIn()).toBe(true);

    await api.clearSession();
    expect(await api.isLoggedIn()).toBe(false);
    expect(await api.getUserId()).toBeNull();
    expect(await api.getUsername()).toBeNull();
  });
});

describe("listEntries pagination", () => {
  beforeEach(async () => { await api.setSession("test-session", "a".repeat(32), "alice"); });
  it("requests the 2 MiB opt-in and follows an exact continuation after a byte-short page", async () => {
    const firstPage = [{ client_entry_id: "e-0" }, { client_entry_id: "e-1" }];
    const shortPage = [{ client_entry_id: "last" }];
    vi.mocked(fetch)
      .mockResolvedValueOnce(jsonResponse(firstPage, 200, DEFAULT_BASE_URL, { "X-Next-Offset": "2" }))
      .mockResolvedValueOnce(jsonResponse(shortPage));

    const entries = await api.listEntries();

    expect(entries).toHaveLength(3);
    const urls = vi.mocked(fetch).mock.calls.map(([u]) => u as string);
    expect(urls[0]).toContain(`limit=500&offset=0&page_bytes=${ENTRY_PAGE_BYTES}`);
    expect(urls[1]).toContain(`limit=500&offset=2&page_bytes=${ENTRY_PAGE_BYTES}`);
    expect(urls).toHaveLength(2);
  });

  it("returns a typed page with null continuation when the header is absent", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(jsonResponse([{ id: 1 }]));
    await expect(api.listEntriesPage({ limit: 7, offset: 4 })).resolves.toEqual({
      entries: [{ id: 1 }],
      nextOffset: null,
      revision: null,
    });
    const [url] = vi.mocked(fetch).mock.calls[0] as [string, RequestInit];
    expect(url).toBe(`${DEFAULT_BASE_URL}/api/v1/entries?limit=7&offset=4&page_bytes=${ENTRY_PAGE_BYTES}`);
    expect(vi.mocked(fetch)).toHaveBeenCalledTimes(1);
  });

  it("uses the legacy full-page fallback when an older server ignores page_bytes", async () => {
    const entries = [{ id: 1 }, { id: 2 }];
    vi.mocked(fetch).mockResolvedValueOnce(jsonResponse(entries));
    await expect(api.listEntriesPage({ limit: 2, offset: 4 })).resolves.toEqual({
      entries,
      nextOffset: 6,
      revision: null,
    });
  });

  it("preserves a full 64-bit snapshot revision and sends it on an explicit continuation", async () => {
    const revision = "9223372036854775807";
    vi.mocked(fetch).mockResolvedValueOnce(
      jsonResponse([{ client_entry_id: "e-1" }], 200, DEFAULT_BASE_URL, { "X-Entries-Revision": revision }),
    );

    await expect(api.listEntriesPage({ limit: 7, offset: 4, expectedRevision: revision })).resolves.toEqual({
      entries: [{ client_entry_id: "e-1" }],
      nextOffset: null,
      revision,
    });
    const [url] = vi.mocked(fetch).mock.calls[0] as [string, RequestInit];
    expect(url).toBe(
      `${DEFAULT_BASE_URL}/api/v1/entries?limit=7&offset=4&page_bytes=${ENTRY_PAGE_BYTES}&expected_revision=${revision}`,
    );
  });

  it("rejects malformed revisions and a response that does not echo the expected snapshot", async () => {
    for (const revision of ["", "01", "-1", "1.0", "1,2", "9223372036854775808"]) {
      vi.mocked(fetch).mockResolvedValueOnce(
        jsonResponse([], 200, DEFAULT_BASE_URL, { "X-Entries-Revision": revision }),
      );
      await expect(api.listEntriesPage()).rejects.toMatchObject({
        status: 0,
        message: "invalid entry page response — refusing the response",
      });
    }

    vi.mocked(fetch).mockResolvedValueOnce(
      jsonResponse([], 200, DEFAULT_BASE_URL, { "X-Entries-Revision": "8" }),
    );
    await expect(api.listEntriesPage({ expectedRevision: "7" })).rejects.toMatchObject({
      status: 409,
      code: "collection_changed",
    });

    // A mixed deployment must not silently turn a pinned walk back into
    // legacy offset paging midway through the journal.
    vi.mocked(fetch).mockResolvedValueOnce(jsonResponse([]));
    await expect(api.listEntriesPage({ expectedRevision: "7" })).rejects.toMatchObject({
      status: 409,
      code: "collection_changed",
    });

    for (const revision of ["", "01", "-1", "1.5", "9223372036854775808"]) {
      await expect(api.listEntriesPage({ expectedRevision: revision })).rejects.toMatchObject({ status: 0 });
    }
  });

  it("pins aggregate paging to its first snapshot and restarts once after a 409", async () => {
    vi.mocked(fetch)
      .mockResolvedValueOnce(
        jsonResponse([{ client_entry_id: "stale" }], 200, DEFAULT_BASE_URL, {
          "X-Next-Offset": "1",
          "X-Entries-Revision": "5",
        }),
      )
      .mockResolvedValueOnce(jsonResponse({ detail: "changed", code: "collection_changed" }, 409))
      .mockResolvedValueOnce(
        jsonResponse([{ client_entry_id: "fresh" }], 200, DEFAULT_BASE_URL, {
          "X-Next-Offset": "1",
          "X-Entries-Revision": "6",
        }),
      )
      .mockResolvedValueOnce(
        jsonResponse([{ client_entry_id: "older" }], 200, DEFAULT_BASE_URL, { "X-Entries-Revision": "6" }),
      );

    await expect(api.listEntries()).resolves.toEqual([{ client_entry_id: "fresh" }, { client_entry_id: "older" }]);
    const urls = vi.mocked(fetch).mock.calls.map(([url]) => String(url));
    expect(urls[0]).not.toContain("expected_revision=");
    expect(urls[1]).toContain("expected_revision=5");
    expect(urls[2]).not.toContain("expected_revision=");
    expect(urls[3]).toContain("expected_revision=6");
  });

  it("stops immediately on a no-continuation first page and forwards since", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(jsonResponse([{ id: 1 }]));
    await api.listEntries("2026-01-01");
    const [url] = vi.mocked(fetch).mock.calls[0] as [string, RequestInit];
    expect(url).toBe(
      `${DEFAULT_BASE_URL}/api/v1/entries?limit=500&offset=0&page_bytes=${ENTRY_PAGE_BYTES}&since=2026-01-01`,
    );
    expect(vi.mocked(fetch)).toHaveBeenCalledTimes(1);
  });

  it("continues through a full header-less legacy page instead of silently truncating history", async () => {
    const fullPage = Array.from({ length: 500 }, (_, i) => ({ client_entry_id: `e-${i}` }));
    vi.mocked(fetch)
      .mockResolvedValueOnce(jsonResponse(fullPage))
      .mockResolvedValueOnce(jsonResponse([]));
    const entries = await api.listEntries();
    expect(entries).toHaveLength(500);
    expect(vi.mocked(fetch)).toHaveBeenCalledTimes(2);
    // The wire path carries ONLY the pagination params — a spurious
    // `since=undefined` would break incremental sync.
    expect((vi.mocked(fetch).mock.calls[0] as [string])[0]).toBe(
      `${DEFAULT_BASE_URL}/api/v1/entries?limit=500&offset=0&page_bytes=${ENTRY_PAGE_BYTES}`,
    );
    expect((vi.mocked(fetch).mock.calls[1] as [string])[0]).toBe(
      `${DEFAULT_BASE_URL}/api/v1/entries?limit=500&offset=500&page_bytes=${ENTRY_PAGE_BYTES}`,
    );
  });

  it("rejects malformed, non-advancing, or inconsistent continuations before another request", async () => {
    for (const header of ["", "01", "-1", "one", "1, 2", "2"]) {
      vi.mocked(fetch).mockResolvedValueOnce(
        jsonResponse([{ client_entry_id: "e-1" }], 200, DEFAULT_BASE_URL, { "X-Next-Offset": header }),
      );
      await expect(api.listEntriesPage()).rejects.toMatchObject({
        status: 0,
        message: "invalid entry page response — refusing the response",
      });
    }

    // Header-present empty pages violate the contract too: a continuation
    // exists only when there is another row after what was returned.
    vi.mocked(fetch).mockResolvedValueOnce(jsonResponse([], 200, DEFAULT_BASE_URL, { "X-Next-Offset": "0" }));
    await expect(api.listEntriesPage()).rejects.toMatchObject({ status: 0 });
  });
});

describe("endpoint wiring", () => {
  beforeEach(async () => { await api.setSession("test-session", "a".repeat(32), "alice"); });
  it("posts credentials in bodies, never in URLs", async () => {
    await api.saltFor("alice");
    let [url, init] = vi.mocked(fetch).mock.calls[0] as [string, RequestInit];
    expect(url).toBe(`${DEFAULT_BASE_URL}/api/v1/auth/salt`);
    expect(init.method).toBe("POST");
    expect(init.body).toBe(JSON.stringify({ username: "alice" }));

    await api.register("alice", "c2FsdA==", "dmVyaWZpZXI=", "minimum_age_confirmed_v1");
    [url, init] = vi.mocked(fetch).mock.calls[1] as [string, RequestInit];
    expect(url).toBe(`${DEFAULT_BASE_URL}/api/v1/auth/register`);
    expect(init.method).toBe("POST");
    expect(init.body).toBe(JSON.stringify({ username: "alice", salt: "c2FsdA==", verifier: "dmVyaWZpZXI=", age_attestation: "minimum_age_confirmed_v1" }));

    await api.login("alice", "dmVyaWZpZXI=");
    [url, init] = vi.mocked(fetch).mock.calls[2] as [string, RequestInit];
    expect(url).toBe(`${DEFAULT_BASE_URL}/api/v1/auth/login`);
    expect(init.method).toBe("POST");
    expect(init.body).toBe(JSON.stringify({ username: "alice", verifier: "dmVyaWZpZXI=" }));
  });

  it("pins method, path and body for every remaining endpoint", async () => {
    const expectCall = async (
      index: number,
      method: string,
      path: string,
      body: unknown,
      headers?: Record<string, string>,
    ) => {
      const [calledUrl, init] = vi.mocked(fetch).mock.calls[index] as [string, RequestInit];
      expect(calledUrl).toBe(`${DEFAULT_BASE_URL}${path}`);
      expect(init.method).toBe(method);
      if (body === undefined) {
        expect(init.body).toBeUndefined();
      } else {
        expect(JSON.parse(init.body as string)).toEqual(body);
      }
      if (headers) expect(init.headers).toMatchObject(headers);
    };

    await api.createEntry("e-1", "YmxvYg==", "2026-09-03");
    await expectCall(0, "POST", "/api/v1/entries", {
      client_entry_id: "e-1",
      blob: "YmxvYg==",
      entry_date: "2026-09-03",
    });

    await api.deleteEntry("e-1");
    await expectCall(1, "DELETE", "/api/v1/entries/e-1", undefined);

    await api.openProcessingSession("a2V5");
    await expectCall(2, "POST", "/api/v1/processing/sessions", { data_key: "a2V5" });

    await api.recompute("ptok");
    await expectCall(3, "POST", "/api/v1/insights/recompute", undefined, { "X-Processing-Token": "ptok" });

    await api.insights();
    await expectCall(4, "GET", "/api/v1/insights", undefined);

    await api.questionToday();
    await expectCall(5, "GET", "/api/v1/questions/today", undefined);

    await api.exportAccount();
    await expectCall(6, "GET", "/api/v1/account/export", undefined);

    // The v1 account-deletion verifier travels in the dedicated header, not
    // the body (the legacy body field is still accepted server-side).
    await api.deleteAccount("dmVyaWY=");
    await expectCall(7, "DELETE", "/api/v1/account", undefined, { "X-Account-Verifier": "dmVyaWY=" });

    await api.getLlmConsent();
    await expectCall(8, "GET", "/api/v1/account/llm-consent", undefined);

    await api.setLlmConsent(false, "dmVyaWY=");
    await expectCall(9, "PUT", "/api/v1/account/llm-consent", { enabled: false, verifier: "dmVyaWY=" });

    await api.logout();
    await expectCall(10, "POST", "/api/v1/auth/logout", undefined);

    await api.meta();
    await expectCall(11, "GET", "/api/v1/meta", undefined);
  });
});

describe("persisted storage keys", () => {
  // H3: session material must be ENCRYPTED at rest — a device backup must
  // not contain a greppable bearer token.
  it("never stores the token, user id or username in plaintext", async () => {
    await api.setSession("tok-2", "abababababababababababababababab", "bob");
    expect(await storage.getItem("@mindpattern/token")).not.toBe("tok-2");
    expect(await storage.getItem("@mindpattern/token")).not.toContain("tok-2");
    expect(await storage.getItem("@mindpattern/user_id")).not.toBe("abababababababababababababababab");
    expect(await storage.getItem("@mindpattern/username")).not.toBe("bob");
    // But the session still round-trips through the encrypted wrapper.
    expect(await api.getUserId()).toBe("abababababababababababababababab");
    expect(await api.getUsername()).toBe("bob");
    expect(await api.isLoggedIn()).toBe(true);

    await setBaseUrl("https://api.example.com");
    expect(await storage.getItem("@mindpattern/base_url")).toBe("https://api.example.com");
    // Secure server -> insecure consent explicitly cleared.
    expect(await storage.getItem("@mindpattern/insecure_http_ok")).toBe("0");

    await setBaseUrl("http://nas.lan:8000", { allowInsecure: true });
    // A legacy cleartext-consent bit is never an authorization path.
    expect(await storage.getItem("@mindpattern/insecure_http_ok")).toBe("0");

    await api.clearSession();
    expect(await api.isLoggedIn()).toBe(false);
    expect(await api.getUserId()).toBeNull();
    expect(await api.getUsername()).toBeNull();
  });

  it("caches the KDF salt per username, bound to the origin it came from", async () => {
    await api.cacheSalt("alice", "c2FsdA==");
    // Audit 2026-09-28: the key no longer embeds the raw username — it is
    // base64url-encoded (offlineQueue's scopeId discipline).
    expect(await storage.getItem("@mindpattern/salt_alice")).toBeNull();
    expect(await storage.getItem("@mindpattern/salt_YWxpY2U")).not.toBe("c2FsdA=="); // origin-bound record
    expect(await api.getCachedSalt("alice")).toBe("c2FsdA==");
    expect(await api.getCachedSalt("bob")).toBeNull(); // per-username

    // A different origin (server switch): the old origin's salt is REFUSED —
    // cross-origin KDF poisoning must not survive a base-URL change.
    await setBaseUrl("https://api.example.com");
    expect(await api.getCachedSalt("alice")).toBeNull();

    await api.clearCachedSalt("alice");
    expect(await api.getCachedSalt("alice")).toBeNull();
  });

  it("refuses legacy/corrupt salt records rather than guessing", async () => {
    await storage.setItem("@mindpattern/salt_alice", "not json");
    expect(await api.getCachedSalt("alice")).toBeNull();
    await storage.setItem("@mindpattern/salt_bob", JSON.stringify({ o: "http://x" }));
    expect(await api.getCachedSalt("bob")).toBeNull();
  });

  it("migrates a legacy bare { o, s } salt record to the v1 envelope on read", async () => {
    await storage.setItem("@mindpattern/salt_carol", JSON.stringify({ o: DEFAULT_BASE_URL, s: "c2FsdA==" }));
    expect(await api.getCachedSalt("carol")).toBe("c2FsdA==");
    // Audit 2026-09-28: the read-through KEY migration moved the record to
    // the encoded username key and retired the legacy raw-username one; the
    // v1-envelope rewrite then refreshed it in place there.
    expect(await storage.getItem("@mindpattern/salt_carol")).toBeNull();
    // A later public reader must still receive the salt after the legacy
    // slot was retired; do not use private record-byte equality as an oracle.
    expect(await api.getCachedSalt("carol")).toBe("c2FsdA==");
  });

  it("refuses a salt record with an unknown envelope version", async () => {
    await storage.setItem("@mindpattern/salt_dave", JSON.stringify({ v: 2, o: DEFAULT_BASE_URL, s: "c2FsdA==" }));
    expect(await api.getCachedSalt("dave")).toBeNull();
  });

  it("a failed salt-migration rewrite never fails the read", async () => {
    await storage.setItem("@mindpattern/salt_eve", JSON.stringify({ o: DEFAULT_BASE_URL, s: "c2FsdA==" }));
    const originalSetItem = storage.setItem.bind(storage);
    // Audit 2026-09-28: the key migration writes to the ENCODED key — the
    // simulated disk failure must target that key for the rewrite to fail
    // (the legacy read path below still serves the value honestly).
    (storage as { setItem: typeof storage.setItem }).setItem = async (key: string, value: string) => {
      if (key === "@mindpattern/salt_ZXZl") throw new Error("disk full");
      return originalSetItem(key, value);
    };
    try {
      expect(await api.getCachedSalt("eve")).toBe("c2FsdA==");
    } finally {
      (storage as { setItem: typeof storage.setItem }).setItem = originalSetItem;
    }
    // The legacy record is still there (the failed rewrite left it intact).
    expect(await api.getCachedSalt("eve")).toBe("c2FsdA==");
  });
});

describe("error-detail sanitization", () => {
  // M12: invisible bidi / zero-width characters must not survive sanitizing.
  it("strips bidi overrides and zero-width characters (RLO/RTO attack)", async () => {
    const detail = "\u202Eev\u2066il\u2069.example.com \u200Bkeep\u200Dme";
    // The invisible marks are gone AND (2026-09-16 fix) the bare domain is
    // stripped too — scheme-less domains no longer survive the sanitizer.
    expect(detailToMessage(detail, 403)).toBe("keepme");
    // And none of the invisible codepoints remain anywhere in the output.
    expect(detailToMessage(detail, 403)).not.toMatch(/[\u200b-\u200f\u202a-\u202e\u2066-\u2069]/);
  });

  it("keeps normal text untouched", async () => {
    expect(detailToMessage("rate limited", 429)).toBe("rate limited");
  });
});

describe("redirect origin validation", () => {
  // M13: RN fetch follows redirects and re-sends headers — a redirect to a
  // foreign origin must surface as an error instead of a trusted response.
  const redirectedResponse = (url: string): unknown => ({
    ok: true,
    status: 200,
    url,
    json: async () => ({ evil: true }),
  });

  it("refuses responses that landed on a foreign origin", async () => {
    vi.mocked(fetch).mockResolvedValue(redirectedResponse("https://evil.example/api/v1/meta") as never);
    await expect(api.meta()).rejects.toMatchObject({
      status: 0,
      message: expect.stringContaining("redirected"),
    });
  });

  it("accepts same-origin redirects (path-only)", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => redirectedResponse("https://api.example.com/v1/api/v1/meta")));
    try {
      await setBaseUrl("https://api.example.com/v1");
      await expect(api.meta()).resolves.toEqual({ evil: true });
    } finally {
      vi.stubGlobal("fetch", vi.fn(async () => jsonResponse({ ok: true })));
    }
  });
});

describe("sensitive-request redirect hardening", () => {
  beforeEach(async () => { await api.setSession("test-session", "a".repeat(32), "alice"); });
  // H1: requests that ship a verifier or the data key must never accept a
  // response whose final URL cannot be verified (some network stacks leave
  // response.url empty) — that silence is exactly where a redirect hides.
  const unverifiable = (): unknown => ({ ok: true, status: 200, url: "", json: async () => ({}) });

  it("refuses sensitive requests when the final URL is unverifiable", async () => {
    vi.mocked(fetch).mockResolvedValue(unverifiable() as never);
    await expect(api.login("alice", "dmVyaWZpZXI=")).rejects.toMatchObject({
      status: 0,
      message: expect.stringContaining("could not verify"),
    });
    await expect(api.openProcessingSession("a2V5")).rejects.toMatchObject({ status: 0 });
    await expect(api.register("a", "c2FsdA==", "dg==", "minimum_age_confirmed_v1")).rejects.toMatchObject({ status: 0 });
    await expect(api.deleteAccount("dg==")).rejects.toMatchObject({ status: 0 });
    await expect(api.setLlmConsent(true, "dg==")).rejects.toMatchObject({ status: 0 });
    // 2026-09-26 audit LOW: the account export ships the bearer too — it
    // must be refused on an unverifiable final URL like its siblings.
    await expect(api.exportAccount()).rejects.toMatchObject({
      status: 0,
      message: expect.stringContaining("could not verify"),
    });
  });

  it("still allows non-sensitive requests with an unverifiable URL", async () => {
    vi.mocked(fetch).mockResolvedValue(unverifiable() as never);
    await expect(api.meta()).resolves.toEqual({});
  });

  it("refuses sensitive requests that landed on a foreign origin", async () => {
    const response = jsonResponse({ token: "x" }, 200, "https://evil.example/api/v1/auth/login");
    vi.mocked(fetch).mockResolvedValue(response as never);
    await expect(api.login("alice", "dmVyaWZpZXI=")).rejects.toMatchObject({
      message: expect.stringContaining("redirected"),
    });
  });

  it("treats an unparseable final URL as a redirect refusal", async () => {
    const response = jsonResponse({ ok: true }, 200, "::::not-a-url");
    vi.mocked(fetch).mockResolvedValue(response as never);
    await expect(api.meta()).rejects.toMatchObject({
      status: 0,
      message: expect.stringContaining("redirected"),
    });
  });

  it("accepts a response whose url is missing entirely (non-sensitive)", async () => {
    const response = jsonResponse({ ok: true }, 200, null as unknown as string);
    vi.mocked(fetch).mockResolvedValue(response as never);
    await expect(api.meta()).resolves.toEqual({ ok: true });
  });
});

describe("listEntries hostile-server cap", () => {
  beforeEach(async () => { await api.setSession("test-session", "a".repeat(32), "alice"); });
  // M1: a server that always returns valid-looking continuations must not loop the client
  // forever (unbounded memory + battery drain).
  it("aborts loudly after the page cap instead of looping forever", async () => {
    const fullPage = Array.from({ length: 500 }, (_, i) => ({ client_entry_id: `e-${i}` }));
    vi.mocked(fetch).mockImplementation(
      (async (url: RequestInfo | URL) => {
        const offset = Number(new URL(String(url)).searchParams.get("offset"));
        return jsonResponse(fullPage, 200, DEFAULT_BASE_URL, { "X-Next-Offset": String(offset + fullPage.length) });
      }) as never,
    );
    await expect(api.listEntries()).rejects.toMatchObject({
      status: 0,
      message: expect.stringContaining("entry continuations"),
    });
    // One final bounded probe distinguishes an exactly-full legacy terminal
    // page from real overflow. Its nonempty response is never retained.
    expect(vi.mocked(fetch)).toHaveBeenCalledTimes(101);
  });

  it("accepts exactly 100 full header-less legacy pages after one empty terminal probe", async () => {
    const pageSize = 500;
    const maxRows = 100 * pageSize;
    vi.mocked(fetch).mockImplementation(
      (async (url: RequestInfo | URL) => {
        const offset = Number(new URL(String(url)).searchParams.get("offset"));
        if (offset === maxRows) return jsonResponse([]);
        return jsonResponse(
          Array.from({ length: pageSize }, (_, index) => ({ client_entry_id: `legacy-${offset + index}` })),
        );
      }) as never,
    );

    const entries = await api.listEntries();

    expect(entries).toHaveLength(maxRows);
    expect(vi.mocked(fetch)).toHaveBeenCalledTimes(101);
  });

  it("rejects a nonempty cap probe before inspecting or retaining its rows", async () => {
    const overflow = {} as { client_entry_id: string };
    Object.defineProperty(overflow, "client_entry_id", {
      enumerable: true,
      get: () => {
        throw new Error("overflow row was inspected");
      },
    });
    const pageSpy = vi.spyOn(api, "listEntriesPage").mockImplementation(async (options = {}) => {
      const offset = options.offset ?? 0;
      if (offset === 100) return { entries: [overflow] as never, nextOffset: null } as Omit<Awaited<ReturnType<typeof api.listEntriesPage>>, "revision"> as Awaited<ReturnType<typeof api.listEntriesPage>>;
      return { entries: [{ client_entry_id: `e-${offset}` }] as never, nextOffset: offset + 1 } as Omit<Awaited<ReturnType<typeof api.listEntriesPage>>, "revision"> as Awaited<ReturnType<typeof api.listEntriesPage>>;
    });
    try {
      await expect(api.listEntries()).rejects.toMatchObject({
        status: 0,
        message: expect.stringContaining("entry continuations"),
      });
    } finally {
      pageSpy.mockRestore();
    }
  });
});

describe("deleteEntry path validation", () => {
  beforeEach(async () => { await api.setSession("test-session", "a".repeat(32), "alice"); });
  // L1: the entry id is interpolated into the URL path — at-rest tampering
  // must never steer the authenticated DELETE at another endpoint.
  it("refuses ids outside the generated shape", async () => {
    for (const bad of ["../../api/account", "x?verbose=", "a b", "", "e/" + "x".repeat(200)]) {
      await expect(api.deleteEntry(bad)).rejects.toMatchObject({
        status: 0,
        message: expect.stringContaining("invalid entry id"),
      });
    }
    expect(vi.mocked(fetch)).not.toHaveBeenCalled();
  });

  it("percent-encodes legitimate ids into the path", async () => {
    await api.deleteEntry("e-2026-09-04-abc_def");
    const [url] = vi.mocked(fetch).mock.calls[0] as [string, RequestInit];
    expect(url).toBe(`${DEFAULT_BASE_URL}/api/v1/entries/e-2026-09-04-abc_def`);
  });

  it("matches the backend's 1-64 length band exactly", async () => {
    // Boundary: 64 chars is the backend ceiling (schemas.py CLIENT_ID_PATTERN)
    // — a locally-built id longer than that could never upload anyway.
    await api.deleteEntry("x".repeat(64));
    expect(vi.mocked(fetch)).toHaveBeenCalledTimes(1);
    await expect(api.deleteEntry("x".repeat(65))).rejects.toMatchObject({
      status: 0,
      message: expect.stringContaining("invalid entry id"),
    });
    expect(vi.mocked(fetch)).toHaveBeenCalledTimes(1); // the 65-char id never left the device
  });
});

describe("sanitizer: non-http schemes", () => {
  // L3: phishing is not limited to http(s) — app-deep-link and other
  // scheme URLs are stripped too.
  it("strips custom scheme URLs from server-provided detail", async () => {
    expect(detailToMessage("open evilapp://pay now", 400)).toBe("open now");
    expect(detailToMessage("go ftp://files.evil.example/x now", 400)).toBe("go now");
  });
});

describe("v1 error envelope", () => {
  beforeEach(async () => { await api.setSession("test-session", "a".repeat(32), "alice"); });
  it("exposes the machine-readable code on ApiError", async () => {
    vi.mocked(fetch).mockResolvedValue(jsonResponse({ detail: "wrong verifier", code: "verification_failed" }, 403));
    const error = await api.deleteAccount("dg==").catch((e: unknown) => e);
    expect(error).toMatchObject({ status: 403, code: "verification_failed", message: "wrong verifier" });
  });

  it("parses every contract code and rejects unknown codes (branch input is untrusted)", async () => {
    for (const code of [
      "validation_error",
      "quota_exceeded",
      "blob_quota_exceeded",
      "verification_failed",
      "rate_limited",
      "payload_too_large",
      "not_found",
      "conflict",
      "unauthorized",
    ]) {
      vi.mocked(fetch).mockResolvedValue(jsonResponse({ detail: "x", code }, 400));
      await expect(api.meta()).rejects.toMatchObject({ code });
    }
    // A hostile or buggy server inventing a slug must not steer client
    // branching: the code degrades to absent and callers fall back to
    // status/detail.
    vi.mocked(fetch).mockResolvedValue(jsonResponse({ detail: "x", code: "delete_everything" }, 400));
    await expect(api.meta()).rejects.toMatchObject({ code: undefined });
  });

  it("leaves code undefined when the server predates the envelope (legacy fallback)", async () => {
    vi.mocked(fetch).mockResolvedValue(jsonResponse({ detail: "entry already exists" }, 409));
    await expect(api.createEntry("e", "b", "2026-01-01")).rejects.toMatchObject({
      status: 409,
      code: undefined,
      message: "entry already exists",
    });
  });

  it("honors Retry-After on 429 (seconds, HTTP-date, clamped, absent)", async () => {
    const withRetryAfter = (value: string | null): Response => {
      const response = jsonResponse({ detail: "rate limited", code: "rate_limited" }, 429);
      if (value !== null) response.headers.set("retry-after", value);
      return response;
    };

    vi.mocked(fetch).mockResolvedValue(withRetryAfter("30"));
    await expect(api.meta()).rejects.toMatchObject({ status: 429, code: "rate_limited", retryAfterMs: 30_000 });

    vi.mocked(fetch).mockResolvedValue(withRetryAfter(new Date(Date.now() + 5_000).toUTCString()));
    const dated = await api.meta().catch((e: unknown) => e as ApiError);
    expect(dated.retryAfterMs).toBeGreaterThan(0);
    expect(dated.retryAfterMs).toBeLessThanOrEqual(5_000);

    // Absurd values are clamped to the one-hour ceiling.
    vi.mocked(fetch).mockResolvedValue(withRetryAfter("99999999"));
    await expect(api.meta()).rejects.toMatchObject({ retryAfterMs: 3_600_000 });

    // Unparseable and absent both degrade to undefined.
    vi.mocked(fetch).mockResolvedValue(withRetryAfter("whenever"));
    await expect(api.meta()).rejects.toMatchObject({ retryAfterMs: undefined });
    vi.mocked(fetch).mockResolvedValue(withRetryAfter(null));
    await expect(api.meta()).rejects.toMatchObject({ retryAfterMs: undefined });
  });

  // L-54: the backend emits Retry-After on 503 maintenance responses too;
  // parsing only 429 left the offline queue on its 30 s+ local backoff
  // while the server had explicitly asked for longer.
  it("honors Retry-After on a 503, and only on 429/503", async () => {
    const withRetryAfter = (status: number, value: string | null): Response => {
      const response = jsonResponse({ detail: "unavailable" }, status);
      if (value !== null) response.headers.set("retry-after", value);
      return response;
    };

    vi.mocked(fetch).mockResolvedValue(withRetryAfter(503, "120"));
    await expect(api.meta()).rejects.toMatchObject({ status: 503, retryAfterMs: 120_000 });

    vi.mocked(fetch).mockResolvedValue(withRetryAfter(503, null));
    await expect(api.meta()).rejects.toMatchObject({ status: 503, retryAfterMs: undefined });

    // Other statuses carry no advisory even if a hostile proxy adds one.
    vi.mocked(fetch).mockResolvedValue(withRetryAfter(500, "120"));
    await expect(api.meta()).rejects.toMatchObject({ status: 500, retryAfterMs: undefined });
    vi.mocked(fetch).mockResolvedValue(withRetryAfter(403, "120"));
    await expect(api.meta()).rejects.toMatchObject({ status: 403, retryAfterMs: undefined });
  });
});

describe("listEntries drift hardening", () => {
  beforeEach(async () => { await api.setSession("test-session", "a".repeat(32), "alice"); });
  it("dedupes rows repeated across page boundaries (concurrent-insert drift)", async () => {
    // A new insert between pages shifted row e-499 onto both pages.
    const page1 = Array.from({ length: 500 }, (_, i) => ({ client_entry_id: `e-${i}` }));
    const page2 = [{ client_entry_id: "e-499" }, { client_entry_id: "e-500" }];
    vi.mocked(fetch)
      .mockResolvedValueOnce(jsonResponse(page1, 200, DEFAULT_BASE_URL, { "X-Next-Offset": "500" }))
      .mockResolvedValueOnce(jsonResponse(page2));
    const entries = await api.listEntries();
    expect(entries).toHaveLength(501);
    expect(entries.filter((e) => e.client_entry_id === "e-499")).toHaveLength(1);
  });
});

describe("origin-pinned queue uploads", () => {
  it("refuses to send — and never attaches a token — when the selected origin moved", async () => {
    await setBaseUrl("https://one.example.test");
    await api.setSession("test-session", "a".repeat(32), "alice");
    // The stubbed response must carry the pinned origin as its final URL or
    // the client's own redirect check (correctly) rejects it first.
    vi.mocked(fetch).mockResolvedValue(jsonResponse({ ok: true }, 200, "https://one.example.test"));
    const pinned = api.createQueuedEntry("e-1", "AAAA", "2026-09-01", "https://one.example.test");
    await expect(pinned).resolves.toBeDefined();
    expect(fetch).toHaveBeenCalledTimes(1);

    await setBaseUrl("https://two.example.test");
    vi.mocked(fetch).mockClear();
    await expect(
      api.createQueuedEntry("e-1", "AAAA", "2026-09-01", "https://one.example.test"),
    ).rejects.toMatchObject({ name: "OriginPinnedError" });
    expect(fetch).not.toHaveBeenCalled();
  });

  // H-1: the queue canonicalizes loopback aliases before pinning; request()
  // must canonicalize its side of the comparison too, or the SHIPPED
  // DEFAULT base URL (http://localhost:8000) makes every pinned upload
  // throw OriginPinnedError before the network — the queue could never
  // flush at all. No setBaseUrl here: the default storage state IS the bug.
  it("accepts a loopback-alias pin against the default localhost base URL (H-1)", async () => {
    await api.setSession("test-session", "a".repeat(32), "alice");
    expect(await getBaseUrl()).toBe("http://localhost:8000");
    vi.mocked(fetch).mockImplementation(async () => jsonResponse({ ok: true }, 200, "http://localhost:8000"));
    // The queue's canonical pin (127.0.0.1) against the stored localhost
    // spelling: one device-local loopback interface, one decision.
    await expect(
      api.createQueuedEntry("e-1", "AAAA", "2026-09-01", "http://127.0.0.1:8000"),
    ).resolves.toBeDefined();
    // The raw localhost pin (any historical pin value) also passes.
    await expect(
      api.createQueuedEntry("e-2", "AAAA", "2026-09-01", "http://localhost:8000"),
    ).resolves.toBeDefined();
    // …but a genuinely different origin still refuses, loopback or not.
    await expect(
      api.createQueuedEntry("e-3", "AAAA", "2026-09-01", "http://127.0.0.1:9999"),
    ).rejects.toMatchObject({ name: "OriginPinnedError" });
    await expect(
      api.createQueuedEntry("e-4", "AAAA", "2026-09-01", "https://other.example.test"),
    ).rejects.toMatchObject({ name: "OriginPinnedError" });
  });
});

describe("measures paging (M-4/L-55)", () => {
  beforeEach(async () => { await api.setSession("test-session", "a".repeat(32), "alice"); });
  const row = (id: string) => ({ id, client_measure_id: `c-${id}`, blob: "eA==", measure_date: "2026-01-01" });
  const pageOf = (n: number, start: number) => Array.from({ length: n }, (_, i) => row(`m-${start + i}`));

  it("walks offset pages until a short page and returns the whole history", async () => {
    await api.setSession("tok-1", "abababababababababababababababab", "alice");
    vi.mocked(fetch)
      .mockResolvedValueOnce(jsonResponse(pageOf(500, 0), 200))
      .mockResolvedValueOnce(jsonResponse(pageOf(37, 500), 200));

    const rows = (await api.listMeasures()) as { id: string }[];
    expect(rows).toHaveLength(537);
    expect(rows[0]?.id).toBe("m-0");
    expect(rows[536]?.id).toBe("m-536");
    const calls = vi.mocked(fetch).mock.calls.map((c) => String(c[0]));
    expect(calls).toHaveLength(2);
    expect(calls[0]).toContain("limit=500&offset=0");
    expect(calls[1]).toContain("limit=500&offset=500");
  });

  it("a single short first page makes exactly one request", async () => {
    await api.setSession("tok-1", "abababababababababababababababab", "alice");
    vi.mocked(fetch).mockResolvedValue(jsonResponse(pageOf(3, 0), 200));
    const rows = (await api.listMeasures()) as { id: string }[];
    expect(rows).toHaveLength(3);
    expect(vi.mocked(fetch)).toHaveBeenCalledTimes(1);
  });

  it("dedups rows that a concurrent insert shifted into two pages", async () => {
    await api.setSession("tok-1", "abababababababababababababababab", "alice");
    // Full page, then a short page whose first row is the SAME id (a
    // newer measure inserted mid-walk shifts every offset window down).
    vi.mocked(fetch)
      .mockResolvedValueOnce(jsonResponse(pageOf(500, 0), 200))
      .mockResolvedValueOnce(jsonResponse([row("m-499"), ...pageOf(36, 500)], 200));

    const rows = (await api.listMeasures()) as { id: string }[];
    expect(rows).toHaveLength(536);
    expect(rows.filter((r) => r.id === "m-499")).toHaveLength(1);
  });

  it("stops at the quota bound even if a lying server always answers full pages", async () => {
    await api.setSession("tok-1", "abababababababababababababababab", "alice");
    // Audit 2026-09-28: listMeasures now sends page_bytes + revision
    // pinning (the entries paging contract) — parse the offset out of the
    // query instead of splitting on "offset=" (a suffix like
    // "&page_bytes=…" used to make Number() answer NaN).
    vi.mocked(fetch).mockImplementation(
      (async (input: unknown) => {
        const url = new URL(String(input));
        const offset = Number(url.searchParams.get("offset") ?? 0);
        return jsonResponse(pageOf(500, offset), 200);
      }) as unknown as typeof fetch,
    );
    const rows = (await api.listMeasures()) as { id: string }[];
    expect(rows).toHaveLength(2000);
    expect(new Set(rows.map((r) => r.id)).size).toBe(2000);
    expect(vi.mocked(fetch)).toHaveBeenCalledTimes(4);
  });

  // --- Audit 2026-09-28 (LOW): the entries paging contract, mirrored ------
  // listMeasuresPage/listMeasures used to ignore page_bytes and
  // expected_revision — a byte-heavy page answered 413 instead of
  // continuing, and a concurrent create shifted offset windows silently.

  it("listMeasuresPage requests the 2 MiB opt-in and surfaces the measures paging headers", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(
      jsonResponse(pageOf(2, 0), 200, DEFAULT_BASE_URL, {
        "X-Next-Offset": "6",
        "X-Measures-Revision": "9223372036854775807",
      }),
    );
    await expect(api.listMeasuresPage({ limit: 7, offset: 4, expectedRevision: "9223372036854775807" })).resolves.toEqual(
      {
        measures: pageOf(2, 0),
        nextOffset: 6, // offset + returned rows (the strict continuation rule)
        revision: "9223372036854775807",
      },
    );
    const [url] = vi.mocked(fetch).mock.calls[0] as [string, RequestInit];
    expect(url).toBe(
      `${DEFAULT_BASE_URL}/api/v1/measures?limit=7&offset=4&page_bytes=${MEASURE_PAGE_BYTES}&expected_revision=9223372036854775807`,
    );
  });

  it("listMeasuresPage refuses malformed revisions and a snapshot that does not echo the pin", async () => {
    for (const revision of ["", "01", "-1", "1.5", "9223372036854775808"]) {
      vi.mocked(fetch).mockResolvedValueOnce(
        jsonResponse([], 200, DEFAULT_BASE_URL, { "X-Measures-Revision": revision }),
      );
      await expect(api.listMeasuresPage()).rejects.toMatchObject({
        status: 0,
        message: "invalid measure page response — refusing the response",
      });
    }
    vi.mocked(fetch).mockResolvedValueOnce(
      jsonResponse([], 200, DEFAULT_BASE_URL, { "X-Measures-Revision": "8" }),
    );
    await expect(api.listMeasuresPage({ expectedRevision: "7" })).rejects.toMatchObject({
      status: 409,
      code: "collection_changed",
    });
    // A pinned walk that loses the header mid-walk restarts, never mixes.
    vi.mocked(fetch).mockResolvedValueOnce(jsonResponse([]));
    await expect(api.listMeasuresPage({ expectedRevision: "7" })).rejects.toMatchObject({
      status: 409,
      code: "collection_changed",
    });
  });

  it("listMeasures pins aggregate paging to its first snapshot and restarts once after a 409", async () => {
    await api.setSession("tok-1", "abababababababababababababababab", "alice");
    vi.mocked(fetch)
      .mockResolvedValueOnce(
        jsonResponse(pageOf(1, 0), 200, DEFAULT_BASE_URL, {
          "X-Next-Offset": "1",
          "X-Measures-Revision": "5",
        }),
      )
      .mockResolvedValueOnce(jsonResponse({ detail: "changed", code: "collection_changed" }, 409))
      .mockResolvedValueOnce(
        jsonResponse(pageOf(1, 0), 200, DEFAULT_BASE_URL, {
          "X-Next-Offset": "1",
          "X-Measures-Revision": "6",
        }),
      )
      .mockResolvedValueOnce(
        jsonResponse(pageOf(1, 1), 200, DEFAULT_BASE_URL, { "X-Measures-Revision": "6" }),
      );

    const rows = (await api.listMeasures()) as { id: string }[];
    expect(rows.map((r) => r.id)).toEqual(["m-0", "m-1"]);
    const urls = vi.mocked(fetch).mock.calls.map(([u]) => String(u));
    expect(urls[0]).not.toContain("expected_revision=");
    expect(urls[1]).toContain("expected_revision=5");
    expect(urls[2]).not.toContain("expected_revision=");
    expect(urls[3]).toContain("expected_revision=6");
  });
});

describe("listEntriesWindow (2026-09-30 wave 1: month windows)", () => {
  beforeEach(async () => { await api.setSession("test-session", "a".repeat(32), "alice"); });
  it("sends since+until bounds, follows continuations, and dedupes rows", async () => {
    const row = (id: string) => ({ id, client_entry_id: id, blob: "Q==", entry_date: "2026-01-05", received_at: "r" });
    vi.mocked(fetch)
      .mockResolvedValueOnce(jsonResponse([row("a"), row("b")], 200, DEFAULT_BASE_URL, { "X-Next-Offset": "2" }))
      .mockResolvedValueOnce(jsonResponse([row("b"), row("c")])); // page-boundary duplicate

    const entries = await api.listEntriesWindow("2026-01-01", "2026-02-01");

    expect(entries.map((e) => e.client_entry_id)).toEqual(["a", "b", "c"]);
    const urls = vi.mocked(fetch).mock.calls.map(([u]) => u as string);
    expect(urls[0]).toContain("since=2026-01-01&until=2026-02-01");
    expect(urls[1]).toContain("offset=2");
  });

  it("enforces the per-window row cap against a hostile continuation stream", async () => {
    const flood = Array.from({ length: 500 }, (_, i) => ({
      id: String(i), client_entry_id: `flood-${i}`, blob: "Q==", entry_date: "2026-01-05", received_at: "r",
    }));
    vi.mocked(fetch).mockImplementation(async () =>
      jsonResponse(flood, 200, DEFAULT_BASE_URL, { "X-Next-Offset": "500" }),
    );
    await expect(api.listEntriesWindow("2026-01-01", "2026-02-01", 1500)).rejects.toMatchObject({
      status: 0,
    });
  });
});
