/** The authenticated endpoint surface: every method hits the documented
 *  path with the documented payload/headers (the shapes P5–P7 screens and
 *  the interop harness lean on). */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api, auth, MINIMUM_AGE_ATTESTATION, SHARING_DISCLOSURE_VERSION } from "../src/api/client";
import { installSession, jsonResponse, resetTestState, stubFetch } from "./helpers/api";

const ORIGIN = "http://localhost:5173";

beforeEach(() => {
  resetTestState();
  installSession();
});
afterEach(() => {
  vi.unstubAllGlobals();
});

function lastCall(mock: ReturnType<typeof stubFetch>): [string, RequestInit] {
  return mock.mock.calls[mock.mock.calls.length - 1]! as [string, RequestInit];
}

describe("endpoint surface", () => {
  it("insights + question carry the bearer", async () => {
    const mock = stubFetch(() => jsonResponse({ phase: "baseline", active_days: 0, streak: 0, days_remaining: 30, blob: null }));
    await api.insights();
    let [url, init] = lastCall(mock);
    expect(url).toBe(`${ORIGIN}/api/v1/insights`);
    expect((init.headers as Record<string, string>).Authorization).toBe("Bearer token-123");

    mock.mockClear();
    mock.mockImplementation(() => jsonResponse({ for_date: "2026-09-25", blob: "AA" }));
    await api.questionToday();
    [url] = lastCall(mock);
    expect(url).toBe(`${ORIGIN}/api/v1/questions/today`);
  });

  it("the processing session/recompute pair carries the single-use token", async () => {
    const mock = stubFetch(() => jsonResponse({ session_token: "pst", expires_in: 300 }));
    await api.openProcessingSession("a2V5");
    let [url, init] = lastCall(mock);
    expect(url).toBe(`${ORIGIN}/api/v1/processing/sessions`);
    expect(JSON.parse(String(init.body))).toEqual({ data_key: "a2V5" });

    mock.mockImplementation(() => jsonResponse({ phase: "baseline" }));
    await api.recompute("pst", "ZmVlZGJhY2s=");
    [url, init] = lastCall(mock);
    expect(url).toBe(`${ORIGIN}/api/v1/insights/recompute`);
    expect((init.headers as Record<string, string>)["X-Processing-Token"]).toBe("pst");
    expect(JSON.parse(String(init.body))).toEqual({ feedback_blob: "ZmVlZGJhY2s=" });

    mock.mockImplementation(() => new Response(null, { status: 204 }));
    await api.recompute("pst");
    [, init] = lastCall(mock);
    expect(init.body).toBeUndefined();
  });

  it("rekey carries both processing tokens plus the account verifier", async () => {
    const mock = stubFetch(() => new Response(null, { status: 204 }));
    await api.rekeyStoredData("old", "new", "ver", { operation_id: "11111111-1111-4111-8111-111111111111", new_salt: "salt", new_verifier: "new-verifier" });
    const [url, init] = lastCall(mock);
    expect(url).toBe(`${ORIGIN}/api/v1/processing/rekey`);
    const headers = init.headers as Record<string, string>;
    expect(headers["X-Processing-Token"]).toBe("old");
    expect(headers["X-New-Processing-Token"]).toBe("new");
    expect(headers["X-Account-Verifier"]).toBe("ver");
    expect(JSON.parse(String(init.body))).toMatchObject({ operation_id: "11111111-1111-4111-8111-111111111111", new_salt: "salt", new_verifier: "new-verifier" });
  });

  it("account lifecycle: action-bound step-up, llm-consent, delete, credential rotation", async () => {
    const mock = stubFetch(() => jsonResponse({ enabled: false }));
    await api.getLlmConsent();
    let [url] = lastCall(mock);
    expect(url).toBe(`${ORIGIN}/api/v1/account/llm-consent`);

    mock.mockImplementation(() => jsonResponse({ proof: "one-use", action: "llm_consent", expires_in: 120 }));
    await api.stepUp("ver", "llm_consent");
    let [, init] = lastCall(mock);
    expect(JSON.parse(String(init.body))).toEqual({ verifier: "ver", action: "llm_consent" });

    mock.mockImplementation(() => jsonResponse({ enabled: true }));
    const reviewed = { reviewed_policy_fingerprint: "a".repeat(64), reviewed_disclosure_version: "v3" };
    await api.setLlmConsent(true, "one-use", reviewed);
    [, init] = lastCall(mock);
    expect(JSON.parse(String(init.body))).toEqual({ enabled: true, ...reviewed });
    expect((init.headers as Record<string, string>)["X-Step-Up-Proof"]).toBe("one-use");

    mock.mockImplementation(() => new Response(null, { status: 204 }));
    await api.deleteAccount("delete-proof");
    [url, init] = lastCall(mock);
    expect(url).toBe(`${ORIGIN}/api/v1/account`);
    expect(init.method).toBe("DELETE");
    expect((init.headers as Record<string, string>)["X-Step-Up-Proof"]).toBe("delete-proof");

    await api.rotateCredential("old", "salt", "new");
    [, init] = lastCall(mock);
    expect(JSON.parse(String(init.body))).toEqual({ verifier: "old", new_salt: "salt", new_verifier: "new" });
  });

  it("key-scheme surfaces (2026-09-26): key-envelope read, v2 password change, self-upgrade", async () => {
    const mock = stubFetch(() => jsonResponse({ key_scheme: "v2", salt: "cw==", kdf_params: { algorithm: "pbkdf2-sha256", version: 1, iterations: 600000 }, wrapped_data_key: "dw==" }));
    await api.keyEnvelope();
    let [url, init] = lastCall(mock);
    expect(url).toBe(`${ORIGIN}/api/v1/auth/key-envelope`);
    expect(init.method).toBe("GET");
    expect((init.headers as Record<string, string>).Authorization).toBe("Bearer token-123");

    mock.mockImplementation(() => new Response(null, { status: 204 }));
    await api.changePassword({ verifierB64: "old", newSaltB64: "salt", newVerifierB64: "new", wrappedDataKeyB64: "wrap", processingToken: "probe-token" });
    [url, init] = lastCall(mock);
    expect(url).toBe(`${ORIGIN}/api/v1/account/password`);
    expect(init.method).toBe("PUT");
    expect(JSON.parse(String(init.body))).toEqual({
      verifier: "old",
      new_salt: "salt",
      new_verifier: "new",
      wrapped_data_key: "wrap",
    });
    // The possession probe rides the PUT (M-1, 2026-09-28 audit).
    expect((init.headers as Record<string, string>)["X-Processing-Token"]).toBe("probe-token");
    // new_kdf_params is optional and omitted entirely when absent.
    expect(JSON.parse(String(init.body)).new_kdf_params).toBeUndefined();

    await api.changePassword({ verifierB64: "old", newSaltB64: "salt", newVerifierB64: "new", wrappedDataKeyB64: "wrap", newKdfParams: { algorithm: "pbkdf2-sha256", version: 1, iterations: 600000 }, processingToken: "probe-token" });
    [, init] = lastCall(mock);
    expect(JSON.parse(String(init.body))).toEqual({
      verifier: "old",
      new_salt: "salt",
      new_verifier: "new",
      wrapped_data_key: "wrap",
      new_kdf_params: { algorithm: "pbkdf2-sha256", version: 1, iterations: 600000 },
    });

    await api.upgradeKeyEnvelope("wrap", { algorithm: "pbkdf2-sha256", version: 1, iterations: 600000 }, "pst", "ver");
    [url, init] = lastCall(mock);
    expect(url).toBe(`${ORIGIN}/api/v1/account/key-envelope/upgrade`);
    expect(init.method).toBe("POST");
    const headers = init.headers as Record<string, string>;
    expect(headers["X-Processing-Token"]).toBe("pst");
    expect(headers["X-Account-Verifier"]).toBe("ver");
    expect(JSON.parse(String(init.body))).toEqual({
      kdf_params: { algorithm: "pbkdf2-sha256", version: 1, iterations: 600000 },
      wrapped_data_key: "wrap",
    });
  });

  it("register: the v2 envelope pair rides the body together, or neither does", async () => {
    const mock = stubFetch(() => jsonResponse({ token: "t", user_id: "0123456789abcdef0123456789abcdef", expires_in: 1, role: "user" }));
    await auth.register("alice", "salt", "ver", MINIMUM_AGE_ATTESTATION);
    let [, init] = lastCall(mock);
    expect(JSON.parse(String(init.body))).toEqual({ username: "alice", salt: "salt", verifier: "ver", age_attestation: MINIMUM_AGE_ATTESTATION });

    await auth.register("alice", "salt", "ver", MINIMUM_AGE_ATTESTATION, {
      kdfParams: { algorithm: "pbkdf2-sha256", version: 1, iterations: 600000 },
      wrappedDataKeyB64: "wrap",
    });
    [, init] = lastCall(mock);
    expect(JSON.parse(String(init.body))).toEqual({
      username: "alice",
      salt: "salt",
      verifier: "ver",
      age_attestation: MINIMUM_AGE_ATTESTATION,
      kdf_params: { algorithm: "pbkdf2-sha256", version: 1, iterations: 600000 },
      wrapped_data_key: "wrap",
    });
  });

  it("consents: pairing lookup, grant (disclosure version), rewrap, revoke", async () => {
    const mock = stubFetch(() => jsonResponse({ therapist_id: "t1", display_name: "Dr. River", wrap_pub_key: "k" }));
    await api.pairingLookup("ABC123");
    let [url, init] = lastCall(mock);
    expect(url).toBe(`${ORIGIN}/api/v1/consents/pairing/lookup`);
    expect(JSON.parse(String(init.body))).toEqual({ code: "ABC123" });

    mock.mockImplementation(() => jsonResponse({ id: "c".repeat(32) }));
    await api.grantConsent("ABC123", "eph", "wrap", "ver");
    [url, init] = lastCall(mock);
    expect(url).toBe(`${ORIGIN}/api/v1/consents`);
    expect(JSON.parse(String(init.body))).toEqual({
      code: "ABC123",
      ephemeral_pub: "eph",
      wrapped_key: "wrap",
      disclosure: SHARING_DISCLOSURE_VERSION,
    });
    expect((init.headers as Record<string, string>)["X-Step-Up-Proof"]).toBe("ver");

    mock.mockImplementation(() => jsonResponse([]));
    await api.listConsents();
    let [, ] = lastCall(mock);

    mock.mockImplementation(() => new Response(null, { status: 204 }));
    const consentId = "a".repeat(32);
    await api.rewrapConsent(consentId, "eph2", "wrap2", "ver");
    [url, init] = lastCall(mock);
    expect(url).toBe(`${ORIGIN}/api/v1/consents/${consentId}/rewrap`);
    expect((init.headers as Record<string, string>)["X-Step-Up-Proof"]).toBe("ver");
    expect((init.headers as Record<string, string>)["X-Account-Verifier"]).toBeUndefined();

    await api.revokeConsent(consentId, "ver");
    [url, init] = lastCall(mock);
    expect(url).toBe(`${ORIGIN}/api/v1/consents/${consentId}`);
    expect(init.method).toBe("DELETE");
    expect((init.headers as Record<string, string>)["X-Step-Up-Proof"]).toBe("ver");

    // Malformed consent ids are refused locally.
    expect(() => api.rewrapConsent("bad", "e", "w", "v")).toThrow("invalid consent id");
    expect(() => api.revokeConsent("bad", "v")).toThrow("invalid consent id");
  });

  it("measures: create + validated page", async () => {
    const mock = stubFetch(() => jsonResponse({ id: "m" }, { status: 201 }));
    await api.createMeasure("m-1", "AA", "2026-09-25");
    let [url, init] = lastCall(mock);
    expect(url).toBe(`${ORIGIN}/api/v1/measures`);
    expect(JSON.parse(String(init.body))).toEqual({ client_measure_id: "m-1", blob: "AA", measure_date: "2026-09-25" });

    mock.mockImplementation(() =>
      jsonResponse([{ id: "1", client_measure_id: "m-1", blob: "AA", measure_date: "d", received_at: "r" }], {
        headers: { "X-Next-Offset": "1", "X-Measures-Revision": "4" },
      }),
    );
    const page = await api.listMeasuresPage({ offset: 0 });
    expect(page.revision).toBe("4");
    expect(page.nextOffset).toBe(1);
  });
});
