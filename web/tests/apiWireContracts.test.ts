import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api, auth, clearSession, listEntriesWalk, MINIMUM_AGE_ATTESTATION } from "../src/api/client";
import { installSession, jsonResponse, resetTestState, stubFetch } from "./helpers/api";

beforeEach(() => { resetTestState(); installSession(); });
afterEach(() => { vi.unstubAllGlobals(); });

interface Operation {
  name: string;
  verb: string;
  path: string;
  invoke: () => Promise<unknown>;
  anonymous?: boolean;
  response?: unknown;
}

const consent = "a".repeat(32);
const rotation = { operation_id: "11111111-1111-4111-8111-111111111111", new_salt: "salt", new_verifier: "new" };
const accessRow = { at: "2026-10-01T12:00:00Z", action: "journal_view", actor: "therapist", actor_name: "Dr. Example" };

it.each(["at", "action", "actor", "actor_name"] as const)("refuses an access-log page with a nontext %s", async field => {
  stubFetch(() => jsonResponse([{ ...accessRow, [field]: 17 }]));
  await expect(api.accessLogPage()).rejects.toMatchObject({ message: "Invalid access history response" });
});

it("keeps named and unnamed actors in a valid access-log page", async () => {
  const rows = [accessRow, { ...accessRow, actor_name: null }];
  stubFetch(() => jsonResponse(rows));
  expect(await api.accessLogPage()).toEqual({ rows, nextCursor: null });
});

it("propagates an unavailable entries collection even if the response carries a changed-collection code", async () => {
  const transport = stubFetch(() => jsonResponse({ code: "collection_changed", detail: "Collection temporarily unavailable" }, { status: 503 }));
  await expect(listEntriesWalk()).rejects.toMatchObject({ status: 503, code: "collection_changed" });
  expect(transport).toHaveBeenCalledOnce();
});

it("rejects a retired export and cancels its body when response headers arrive just before sign-out", async () => {
  const cancelled = vi.fn();
  const body = new ReadableStream<Uint8Array>({ cancel: cancelled });
  let deliver!: (response: Response) => void;
  stubFetch(() => new Promise<Response>((resolve) => { deliver = resolve; }));
  const exported = api.exportAccountRaw();
  const rejected = expect(exported).rejects.toMatchObject({ status: 0, message: "session ended" });

  deliver(new Response(body));
  queueMicrotask(clearSession);

  await rejected;
  expect(cancelled).toHaveBeenCalledOnce();
});

const operations: Operation[] = [
  { name: "bootstrap metadata", verb: "GET", path: "/meta", invoke: () => auth.meta(), anonymous: true },
  { name: "salt lookup", verb: "POST", path: "/auth/salt", invoke: () => auth.saltFor("alice"), anonymous: true },
  { name: "sign in", verb: "POST", path: "/auth/login", invoke: () => auth.login("alice", "proof"), anonymous: true },
  { name: "register", verb: "POST", path: "/auth/register", invoke: () => auth.register("alice", "salt", "verifier", MINIMUM_AGE_ATTESTATION), anonymous: true },
  { name: "session metadata", verb: "GET", path: "/meta", invoke: () => api.meta() },
  { name: "transcribe recording", verb: "POST", path: "/audio/transcriptions", invoke: () => api.transcribeAudio("AA==", "audio/webm", 5) },
  { name: "translate transcript", verb: "POST", path: "/audio/translations", invoke: () => api.translateText("hola", "es") },
  { name: "retrieve recording", verb: "GET", path: "/audio/attachments/a%2Fb", invoke: () => api.fetchAudioAttachment("a/b") },
  { name: "delete recording", verb: "DELETE", path: "/audio/attachments/a%2Fb", invoke: () => api.deleteAudioAttachment("a/b") },
  { name: "read voice consent", verb: "GET", path: "/account/voice-consent", invoke: () => api.getVoiceConsent() },
  { name: "withdraw voice consent", verb: "PUT", path: "/account/voice-consent", invoke: () => api.setVoiceConsent(false, "proof") },
  { name: "withdraw shared voice", verb: "PUT", path: `/consents/${consent}/share-voice`, invoke: () => api.setShareVoice(consent, false, "proof") },
  { name: "end session", verb: "POST", path: "/auth/logout", invoke: () => api.logout() },
  { name: "create entry", verb: "POST", path: "/entries", invoke: () => api.createEntry("e-1", "AA", "2026-10-01", 1) },
  { name: "read entry", verb: "GET", path: "/entries/e-1", invoke: () => api.getEntry("e-1") },
  { name: "update entry", verb: "PUT", path: "/entries/e-1", invoke: () => api.updateEntry("e-1", "AQ", "2026-10-01", 2) },
  { name: "create measure", verb: "POST", path: "/measures", invoke: () => api.createMeasure("m-1", "AA", "2026-10-01") },
  { name: "open processing session", verb: "POST", path: "/processing/sessions", invoke: () => api.openProcessingSession("data") },
  { name: "refresh insights", verb: "POST", path: "/insights/recompute", invoke: () => api.recompute("permit") },
  { name: "read insights", verb: "GET", path: "/insights", invoke: () => api.insights() },
  { name: "read question", verb: "GET", path: "/questions/today", invoke: () => api.questionToday() },
  { name: "request export ticket", verb: "POST", path: "/account/export-ticket", invoke: () => api.exportAccountTicket() },
  { name: "read export", verb: "GET", path: "/account/export", invoke: () => api.exportAccountRaw() },
  { name: "step up", verb: "POST", path: "/account/step-up", invoke: () => api.stepUp("ver", "llm_consent") },
  { name: "read analysis consent", verb: "GET", path: "/account/llm-consent", invoke: () => api.getLlmConsent() },
  { name: "withdraw analysis consent", verb: "PUT", path: "/account/llm-consent", invoke: () => api.setLlmConsent(false, "proof") },
  { name: "read access log", verb: "GET", path: "/account/access-log?cursor=a%2Fb", response: [], invoke: () => api.accessLogPage("a/b") },
  { name: "rotate stored data", verb: "POST", path: "/processing/rekey", invoke: () => api.rekeyStoredData("before", "after", "ver", rotation) },
  { name: "rotate credentials", verb: "PUT", path: "/account/credential", invoke: () => api.rotateCredential("old", "salt", "new") },
  { name: "look up pairing", verb: "POST", path: "/consents/pairing/lookup", invoke: () => api.pairingLookup("ABC123") },
  { name: "grant sharing", verb: "POST", path: "/consents", invoke: () => api.grantConsent("ABC123", "pub", "wrapped", "proof") },
  { name: "rewrap consent", verb: "PUT", path: `/consents/${consent}/rewrap`, invoke: () => api.rewrapConsent(consent, "pub", "key", "proof") },
];

describe("patient API routing and authorization", () => {
  it.each(operations)("$name uses its documented HTTP operation", async operation => {
    const transport = stubFetch(() => jsonResponse(operation.response ?? {}));
    let result: Promise<unknown> | undefined;
    expect(() => { result = operation.invoke(); }).not.toThrow();
    expect(result).toBeInstanceOf(Promise);
    await expect(result).resolves.not.toBeInstanceOf(Error);
    expect(transport).toHaveBeenCalledOnce();
    const [url, init] = transport.mock.calls[0] as [string, RequestInit];
    expect(url).toBe(`http://localhost:5173/api/v1${operation.path}`);
    expect(init.method).toBe(operation.verb);
    const headers = new Headers(init.headers);
    expect(headers.get("Authorization")).toBe(operation.anonymous ? null : "Bearer token-123");
    if (operation.name === "end session") expect(headers.get("Content-Type")).toBe("application/json");
  });
});

describe("patient collection wire boundaries", () => {
  it("accepts the smallest entry page, the last consent offset and a first measure page without a cursor", async () => {
    const transport = stubFetch(() => jsonResponse([]));
    await expect(api.listEntriesPage({ limit: 1, pageBytes: 1 })).resolves.toMatchObject({ entries: [] });
    await expect(api.listConsentsPage({ offset: 1000 })).resolves.toMatchObject({ consents: [] });
    await expect(api.listMeasuresPage()).resolves.toMatchObject({ measures: [] });
    await expect(api.accessLogPage()).resolves.toEqual({ rows: [], nextCursor: null });
    const urls = transport.mock.calls.map(([url]) => new URL(String(url)));
    expect(Object.fromEntries(urls[0]!.searchParams)).toEqual({ limit: "1", offset: "0", page_bytes: "1" });
    expect(urls[1]!.searchParams.get("offset")).toBe("1000");
    expect(urls[2]!.searchParams.has("offset")).toBe(false);
    expect(urls[3]!.pathname).toBe("/api/v1/account/access-log");
    expect(urls[3]!.search).toBe("");
  });
  it("uses the documented 2 MiB byte budget on entry and measure collections", async () => {
    const transport = stubFetch(() => jsonResponse([]));
    await listEntriesWalk();
    await api.listMeasuresPage({ offset: 2 });
    await api.listConsentsPage({ offset: 2 });
    const requests = transport.mock.calls.map(([url, init]) => {
      const { pathname, searchParams } = new URL(String(url));
      return { path: pathname, method: (init as RequestInit).method, query: Object.fromEntries(searchParams) };
    });
    expect(requests).toEqual([
      { path: "/api/v1/entries", method: "GET", query: { limit: "500", offset: "0", page_bytes: "2097152" } },
      { path: "/api/v1/measures", method: "GET", query: { limit: "100", offset: "2", page_bytes: "2097152" } },
      { path: "/api/v1/consents", method: "GET", query: { limit: "200", offset: "2" } },
    ]);
  });
  it.each(["01", "1e0", "+1"])("rejects noncanonical continuation %s even when it numerically advances one row", async header => {
    stubFetch(() => jsonResponse([{ id: "a" }], { headers: { "X-Next-Offset": header } }));
    await expect(api.listEntriesPage()).rejects.toThrow("invalid entries continuation");
  });
  it.each(["", "01", "0x1", "9223372036854775808"])("refuses noncanonical or overflowing revision '%s' before dispatch", async expectedRevision => {
    const transport = stubFetch(() => jsonResponse([]));
    await expect(api.listEntriesPage({ expectedRevision })).rejects.toThrow("invalid entry page request");
    expect(transport).not.toHaveBeenCalled();
  });
  it.each(["9223372036854775806", "9223372036854775807"])("preserves every digit of revision %s", async expectedRevision => {
    const transport = stubFetch(() => jsonResponse([], { headers: { "X-Entries-Revision": expectedRevision } }));
    await expect(api.listEntriesPage({ expectedRevision })).resolves.toEqual({ entries: [], nextOffset: null, revision: expectedRevision });
    expect(new URL(String(transport.mock.calls[0]![0])).searchParams.get("expected_revision")).toBe(expectedRevision);
  });
});

it.each([
  { collection: "entries", walk: () => listEntriesWalk() },
  { collection: "consents", walk: () => api.listConsents() },
])("stops a changing $collection snapshot before a later response can hide the conflict", async ({ walk }) => {
  let attempts = 0;
  const transport = stubFetch(() => {
    attempts++;
    return attempts <= 3
      ? jsonResponse({ detail: "Snapshot changed", code: "collection_changed" }, { status: 409 })
      : jsonResponse([]);
  });
  await expect(walk()).rejects.toMatchObject({ status: 409, code: "collection_changed" });
  expect(transport).toHaveBeenCalledTimes(3);
});
