import { createDecipheriv, createHash, createPublicKey, diffieHellman, generateKeyPairSync, hkdfSync, pbkdf2Sync, webcrypto } from "node:crypto";
import { act, StrictMode, useLayoutEffect } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ReactTestRenderer from "react-test-renderer";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ShareView } from "../src/views/Share";
import { api, auth, ApiError, clearSession, sessionAbortSignal, type ListedConsent, type PairingLookup } from "../src/api/client";
import * as reauth from "../src/reauth";
import * as sharing from "../src/crypto/sharing";
import { vault } from "../src/vault";
import { __setLocaleForTests, t } from "../src/strings";
import { installSession, resetTestState, jsonResponse, stubFetch } from "./helpers/api";
import { isDisabled, press, pressSwitch, render, setCheckbox, textOf, textOfNode, typeInto } from "./helpers/rtr";
import { publicSurface } from "./helpers/publicSurface";

const owner = "sharing-behavior-owner";
const actualFreshStepUp = reauth.freshStepUp;
const pair = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
const spki = pair.publicKey.export({ type: "spki", format: "der" });
const fingerprint = createHash("sha256").update(spki).digest("hex").slice(0, 32).toUpperCase().match(/.{4}/g)!.join(" ");
const found: PairingLookup = { therapist_id: "therapist-current", display_name: "Dr. Current", wrap_pub_key: spki.toString("base64"), sas: "123 456", wrap_key_fingerprint: "server fingerprint" };
const consent = (id = "a".repeat(32), fields: Partial<ListedConsent> = {}): ListedConsent => ({ id, therapist_id: found.therapist_id, display_name: found.display_name, username: "doctor-username", status: "active", granted_at: "2026-10-01T05:06:07Z", revoked_at: null, disclosure: "v4", therapist_wrap_pub_key: found.wrap_pub_key, ...fields });
type Root = Awaited<ReturnType<typeof render>>;
const surface = (root: Root) => publicSurface(root.toJSON()).replaceAll(fingerprint, "DERIVED_THERAPIST_FINGERPRINT");
const flush = async () => { for (let i = 0; i < 8; i++) await act(async () => { await new Promise(resolve => setTimeout(resolve, 2)); }); };
function deferred<T>() { let resolve!: (value: T) => void, reject!: (error: unknown) => void; const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; }

// Keep deliberately held public helpers owned until their failure-safe release.
// The observer returns each original Promise; the gate remains an explicit seam.
function heldShareProducers() {
  const pending: Promise<unknown>[] = [];
  const own = <T,>(promise: Promise<T>): Promise<T> => {
    pending.push(promise); void promise.catch(() => undefined); return promise;
  };
  const drain = async () => {
    for (;;) {
      const count = pending.length, states = await Promise.allSettled(pending);
      if (count !== pending.length) continue;
      const failed = states.find((state): state is PromiseRejectedResult => state.status === "rejected");
      if (failed) throw failed.reason;
      return;
    }
  };
  return { own, drain };
}

// Retire the pairing through its enabled public input while the authenticated
// API response is pending. Observe real SHA-256 work, not helper call counts.
async function retiredPairingDoesNotStartNativeDigest(): Promise<void> {
  const pending: { promise: Promise<unknown>; settled: boolean; failed: boolean; reason: unknown }[] = [];
  const own = <T,>(promise: Promise<T>): Promise<T> => {
    const item = { promise, settled: false, failed: false, reason: undefined as unknown };
    pending.push(item);
    void promise.then(() => { item.settled = true; }, reason => {
      item.settled = true; item.failed = true; item.reason = reason;
    });
    return promise;
  };
  const drain = async () => {
    for (;;) {
      const count = pending.length;
      await act(async () => { await Promise.allSettled(pending.map(item => item.promise)); });
      if (count === pending.length && pending.every(item => item.settled)) break;
    }
    const fault = pending.find(item => item.failed);
    if (fault) throw new Error("Owned pairing API/transport/native crypto producer failed", { cause: fault.reason });
  };
  function setup(value: unknown, message: string): asserts value {
    if (!value) throw new Error("SetupError: " + message);
  }
  const gate = deferred<void>();
  let root: Root | undefined, retired = false, oldLookupAdmitted = false;
  const nativeJobs: { retired: boolean; bytes: Uint8Array }[] = [];
  const signal = sessionAbortSignal(), originalKeys = vault.get();
  const originalDigest = webcrypto.subtle.digest.bind(webcrypto.subtle);
  vi.mocked(api.pairingLookup).mockRestore();
  const originalLookup = api.pairingLookup;
  try {
    setup(crypto.subtle === webcrypto.subtle, "the installed crypto provider is the original Node WebCrypto");
    vi.spyOn(webcrypto.subtle, "digest").mockImplementation((algorithm, data) => {
      const promise = originalDigest(algorithm, data);
      const bytes = ArrayBuffer.isView(data)
        ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
        : new Uint8Array(data);
      if (algorithm === "SHA-256" && Buffer.from(bytes).equals(spki)) nativeJobs.push({ retired, bytes: bytes.slice() });
      return own(promise);
    });
    stubFetch((url, init) => own((async () => {
      const request = new URL(url), headers = new Headers(init.headers);
      setup(request.pathname === "/api/v1/consents/pairing/lookup" && init.method === "POST", "only the declared authenticated pairing route is exercised");
      setup(headers.get("Authorization") === "Bearer token-123", "the original API forwards the live account bearer");
      const body = JSON.parse(String(init.body)) as { code?: string };
      setup(body.code === "CURRENT-NATIVE" || body.code === "OLD-NATIVE", "the actual public pairing code reaches the API");
      if (body.code === "OLD-NATIVE") { oldLookupAdmitted = true; await gate.promise; }
      return jsonResponse(found);
    })()));
    vi.spyOn(api, "pairingLookup").mockImplementation((...args) => own(originalLookup(...args)));
    root = await render(<ShareView />);
    await typeInto(root, t("share.webPairingCode"), "CURRENT-NATIVE");
    await press(root, t("share.webLookUp")); await drain();
    expect(textOf(root)).toContain(fingerprint);
    expect(nativeJobs.filter(job => !job.retired).map(job => [...job.bytes])).toEqual([[...spki]]);

    await typeInto(root, t("share.webPairingCode"), "OLD-NATIVE");
    await press(root, t("share.webLookUp")); await vi.waitFor(() => { expect(oldLookupAdmitted).toBe(true); }, { timeout: 8000, interval: 10 });
    await typeInto(root, t("share.webPairingCode"), "REPLACED-NATIVE");
    setup(sessionAbortSignal() === signal && !!signal && !signal.aborted && vault.ownerUserId() === owner && vault.get().dataKey === originalKeys.dataKey, "code replacement retires only the pairing; API account and key remain live");
    retired = true;
    await act(async () => { gate.resolve(); }); await drain();
    expect(nativeJobs.filter(job => job.retired), "A retired pairing response must not start native SHA-256 work for its old public SPKI").toEqual([]);
    expect(textOf(root)).not.toContain(found.display_name);
  } finally {
    gate.resolve();
    try { await drain(); }
    finally {
      try { if (root) await act(async () => root!.unmount()); }
      finally {
        try { await drain(); }
        finally { vi.restoreAllMocks(); vi.unstubAllGlobals(); }
      }
    }
  }
}

async function lookup(root: Root) { await typeInto(root, t("share.webPairingCode"), "  PAIR1234  "); await press(root, t("share.webLookUp")); await flush(); }
async function requestGrant(root: Root) { await lookup(root); await setCheckbox(root, t("share.webFingerprintConfirm"), true); await setCheckbox(root, t("share.webDisclosureConfirm"), true); await press(root, t("share.webConfirmShare")); }
async function confirm(root: Root) { await typeInto(root, t("settings.reauthPasswordField"), "fresh patient password"); await press(root, t("settings.reauthConfirm")); await flush(); }
beforeEach(() => {
  resetTestState(); __setLocaleForTests("en"); installSession(owner);
  vault.unlock({ authKey: new Uint8Array(new ArrayBuffer(32)).fill(47), dataKey: new Uint8Array(new ArrayBuffer(32)).fill(49) }, owner);
  vi.spyOn(api, "meta").mockResolvedValue({ version: "1", api_version: "v1", unlock_days: 30, llm_available: false, llm_provider_name: null, llm_data_retention: null, sharing_available: true, sharing_disclosure_version: "v4" });
  vi.spyOn(api, "listConsents").mockResolvedValue([]); vi.spyOn(api, "pairingLookup").mockResolvedValue(found);
  vi.spyOn(reauth, "freshStepUp").mockResolvedValue({ ok: true, proof: "fresh-action-proof" });
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); __setLocaleForTests("en"); });

it("announces loading on the first render while a sharing list has no result", () => {
  const firstRender = renderToStaticMarkup(<ShareView />);
  expect(firstRender).toContain(t("common.loading"));
  expect(firstRender).not.toContain(t("share.webNoGrants"));
  expect(firstRender).not.toContain('role="alert"');
});

it.each(["locked", "no bearer", "unowned key", "different account"] as const)("keeps a %s sharing view out of the consent API", async (condition) => {
  if (condition === "locked") vault.lock();
  else if (condition === "no bearer") clearSession();
  else if (condition === "unowned key") vault.unlock({ authKey: new Uint8Array(32), dataKey: new Uint8Array(32) });
  else installSession("different-account");
  const receipt = await render(<ShareView />).catch((error: unknown) => error);
  expect(receipt).not.toBeInstanceOf(Error);
  const root = receipt as Root;
  await flush();
  expect(api.listConsents).not.toHaveBeenCalled();
  expect(api.pairingLookup).not.toHaveBeenCalled();
  expect(textOf(root)).toContain(t("common.sessionLocked"));
});

it("uses the new sharing account if it arrives before the first passive effect", async () => {
  const successor = "mounted-successor-account";
  function ReplaceAccountBeforeEffects() {
    useLayoutEffect(() => {
      clearSession();
      installSession(successor);
      vault.unlock({ authKey: new Uint8Array(32).fill(10), dataKey: new Uint8Array(32).fill(20) }, successor);
    }, []);
    return null;
  }
  vi.mocked(api.listConsents).mockResolvedValue([consent(undefined, { display_name: "Successor's mounted clinician" })]);
  const root = await render(<><ShareView /><ReplaceAccountBeforeEffects /></>);
  await flush();
  expect(api.listConsents).toHaveBeenCalledOnce();
  expect(textOf(root)).toContain("Successor's mounted clinician");
  expect(textOf(root)).not.toContain(t("common.sessionLocked"));
});

it("allows an empty-code check while the first sharing list is still pending", async () => {
  const loading = deferred<ListedConsent[]>();
  vi.mocked(api.listConsents).mockReturnValueOnce(loading.promise);
  const root = await render(<ShareView />);
  try {
    expect(textOf(root)).toContain(t("common.loading"));
    await press(root, t("share.webLookUp"));
    expect(textOf(root)).toContain(t("share.webCodeRule"));
    expect(api.pairingLookup).not.toHaveBeenCalled();
  } finally {
    await act(async () => { loading.resolve([]); });
  }
});

it("accepts the initial sharing form's empty-code action before its passive list read", async () => {
  let mounted: Root | undefined;
  function InitialNativeCommit() {
    useLayoutEffect(() => {
      const button = mounted!.root.findAllByType("button").find(node => textOfNode(node) === t("share.webLookUp"));
      expect(button?.props.onClick).toBeTypeOf("function");
      button?.props.onClick();
    }, []);
    return null;
  }
  try {
    await act(async () => { mounted = ReactTestRenderer.create(<><ShareView /><InitialNativeCommit /></>); });
    expect(textOf(mounted!)).toContain(t("share.webCodeRule"));
  } finally {
    await act(async () => mounted?.unmount());
  }
});

it("does not read grants if the vault changes owners before the first Share effect", async () => {
  function ChangeKeyOwnerBeforeEffects() {
    useLayoutEffect(() => {
      const keys = vault.get();
      vault.unlock({ authKey: keys.authKey.slice(), dataKey: keys.dataKey }, "different-vault-owner");
    }, []);
    return null;
  }
  const root = await render(<><ShareView /><ChangeKeyOwnerBeforeEffects /></>);
  await flush();
  expect(api.listConsents).not.toHaveBeenCalled();
  expect(textOf(root)).toContain(t("common.sessionLocked"));
});

it("wraps the current physical key when it changed before the first Share effect", async () => {
  const newKey = new Uint8Array(32).fill(23);
  function ChangePhysicalKeyBeforeEffects() {
    useLayoutEffect(() => { vault.unlock({ authKey: new Uint8Array(32).fill(15), dataKey: newKey }, owner); }, []);
    return null;
  }
  const realWrap = sharing.wrapDataKeyForTherapist;
  const wrappingInputs: number[][] = [];
  vi.spyOn(sharing, "wrapDataKeyForTherapist").mockImplementation((...args) => {
    wrappingInputs.push(Array.from(args[0]));
    return realWrap(...args);
  });
  vi.spyOn(api, "grantConsent").mockResolvedValue(consent());
  const root = await render(<><ShareView /><ChangePhysicalKeyBeforeEffects /></>);
  await requestGrant(root);
  await confirm(root);
  expect(wrappingInputs).toEqual([Array.from(newKey)]);
});

it("clears displayed grants when a fresh consent receipt cannot be read and reloads on retry", async () => {
  vi.mocked(api.listConsents)
    .mockResolvedValueOnce([consent(undefined, { display_name: "Old grant display" })])
    .mockRejectedValueOnce(new Error("Could not refresh current grants"))
    .mockResolvedValue([consent(undefined, { display_name: "Current grant display" })]);
  vi.spyOn(api, "setShareVoice").mockResolvedValue({ id: consent().id, share_voice: true });
  const root = await render(<ShareView />);
  await flush();
  expect(textOf(root)).toContain("Old grant display");
  await pressSwitch(root);
  await confirm(root);
  expect(textOf(root)).not.toContain("Old grant display");
  expect(textOf(root)).toContain("Could not refresh current grants");
  await press(root, t("app.crashRetry"));
  await flush();
  expect(textOf(root)).toContain("Current grant display");
  expect(textOf(root)).not.toContain("Could not refresh current grants");
});

it("does not dispatch an old pairing lookup after its provider metadata finally arrives", async () => {
  const current = deferred<Awaited<ReturnType<typeof api.meta>>>();
  vi.mocked(api.meta).mockReturnValueOnce(current.promise);
  const root = await render(<ShareView />);
  await typeInto(root, t("share.webPairingCode"), "ORIGINAL-CODE");
  await press(root, t("share.webLookUp"));
  await typeInto(root, t("share.webPairingCode"), "REPLACEMENT-CODE");
  await act(async () => { current.resolve(await api.meta()); });
  await flush();
  expect(api.pairingLookup).not.toHaveBeenCalled();
  expect(textOf(root)).not.toContain(found.display_name);
});

it.each(["prefix", "suffix"] as const)("does not interpret a fingerprint with an extra %s as a valid server identity", async (side) => {
  const suspect = "f".repeat(16);
  const server = side === "prefix" ? `key:${suspect}` : `${suspect}:key`;
  vi.mocked(api.pairingLookup).mockResolvedValueOnce({ ...found, wrap_key_fingerprint: server });
  const root = await render(<ShareView />);
  await lookup(root);
  expect(textOf(root)).toContain(found.display_name);
  expect(textOf(root)).not.toContain(t("share.mismatchBody"));
});

it("ignores a server fingerprint whose JSON shape only becomes valid after string coercion", async () => {
  const malformed = ["f".repeat(16)] as unknown as string;
  vi.mocked(api.pairingLookup).mockResolvedValueOnce({ ...found, wrap_key_fingerprint: malformed });
  const root = await render(<ShareView />);
  await lookup(root);
  expect(textOf(root)).toContain(found.display_name);
  expect(textOf(root)).not.toContain(t("share.mismatchBody"));
});

it("uses grant failure copy for a local error with provider-like status fields", async () => {
  vi.spyOn(api, "grantConsent").mockRejectedValueOnce(Object.assign(new Error("Client bridge failed"), { status: 404, code: "disclosure_outdated" }));
  const root = await render(<ShareView />);
  await requestGrant(root);
  await confirm(root);
  expect(textOf(root)).toContain(t("share.webGrantFailed"));
  expect(textOf(root)).not.toContain(t("share.webTermsChanged"));
  expect(textOf(root)).not.toContain(t("share.webCodeExpired"));
  expect(textOf(root)).toContain(t("share.reauthGrantTitle", { name: found.display_name }));
});

it("keeps a current sharing prompt available after a typed provider outage", async () => {
  vi.spyOn(api, "grantConsent").mockRejectedValueOnce(new ApiError(503, "Provider unavailable"));
  const root = await render(<ShareView />);
  await requestGrant(root);
  await confirm(root);
  expect(textOf(root)).toContain(t("share.webGrantFailed"));
  expect(textOf(root)).toContain(t("share.reauthGrantTitle", { name: found.display_name }));
  expect(textOf(root)).not.toContain(t("share.webCodeExpired"));
});

it("uses the revocation failure path when the displayed grant disappeared remotely", async () => {
  vi.mocked(api.listConsents).mockResolvedValue([consent()]);
  vi.spyOn(api, "revokeConsent").mockRejectedValueOnce(new ApiError(404, "Grant has been retired"));
  const root = await render(<ShareView />);
  await flush();
  await press(root, t("share.webRevoke"));
  await press(root, t("share.webRevoke"));
  await confirm(root);
  expect(textOf(root)).toContain(t("share.webRevokeFailed"));
  expect(textOf(root)).toContain(t("share.reauthRevokeTitle"));
  expect(textOf(root)).not.toContain(t("share.webCodeExpired"));
});

it.each(["en", "es"] as const)("renders actual current and past grants, voice scope, fallback identity and dated disclosure in %s", async locale => {
  __setLocaleForTests(locale); vi.mocked(api.listConsents).mockResolvedValue([consent(), consent("b".repeat(32), { display_name: "", username: "fallback-doctor", share_voice: true }), consent("c".repeat(32), { display_name: "Dr. Previous", status: "revoked", revoked_at: "2026-10-02" })]);
  const root = await render(<ShareView />); await flush(); expect(surface(root)).toMatchSnapshot();
  expect(textOf(root)).toContain("fallback-doctor"); expect(textOf(root)).toContain("2026-10-01"); expect(textOf(root)).toContain("Dr. Previous");
});
it.each(["en", "es"] as const)("explains legacy and unrecognized grants while keeping all revocation controls in %s", async locale => {
  __setLocaleForTests(locale);
  const receipts = [consent(), consent("b".repeat(32), { disclosure: "v3" }), consent("c".repeat(32), { disclosure: null }), consent("d".repeat(32), { disclosure: "future" })];
  vi.mocked(api.listConsents).mockResolvedValue(receipts);
  const root = await render(<ShareView />); await flush();
  const cards = root.root.findAll(node => node.type === "div" && node.props.className === "entry-card");
  expect(cards).toHaveLength(receipts.length);
  const text = cards.map(card => textOfNode(card));
  expect(text[0]).not.toContain(t("share.webRenew"));
  expect(text[1]).toContain(t("share.webRenew"));
  for (const unknown of text.slice(2)) expect(unknown).toContain(t("share.webTermsUnknown"));
  expect(cards.every(card => card.findAllByType("button").some(button => textOfNode(button) === t("share.webRevoke")))).toBe(true);
});

it.each([
  ["v3", true, "share.webTermsIncompatible"],
  ["future", true, "share.webTermsIncompatible"],
  ["", true, "share.webTermsIncompatible"],
  ["v4", false, "share.unavailableTitle"],
] as const)("checks server policy %s and availability %s before sending a pairing code", async (version, enabled, message) => {
  const meta = await api.meta();
  vi.mocked(api.meta).mockResolvedValue({ ...meta, sharing_available: enabled, sharing_disclosure_version: version });
  const root = await render(<ShareView />); await lookup(root);
  expect(api.pairingLookup).not.toHaveBeenCalled();
  expect(textOf(root)).toContain(t(message));
  expect(root.root.findAllByType("input").some(input => input.props.type === "checkbox")).toBe(false);
});

it("distinguishes an unreachable policy from an expired pairing code", async () => {
  vi.mocked(api.meta).mockRejectedValue(new ApiError(404, "metadata unavailable"));
  const root = await render(<ShareView />); await lookup(root);
  expect(api.pairingLookup).not.toHaveBeenCalled();
  expect(textOf(root)).toContain(t("share.unreachableBody"));
  expect(textOf(root)).not.toContain(t("share.webCodeExpired"));
});
it("offers a retry when the sharing list could not be loaded", async () => {
  vi.mocked(api.listConsents).mockRejectedValue(new Error("consent service temporarily unavailable")); const root = await render(<ShareView />); await flush();
  expect(textOf(root)).toContain("consent service temporarily unavailable"); expect(surface(root)).toMatchSnapshot();
});
it("refuses an empty pairing code and trims a nonempty lookup before displaying real key verification details", async () => {
  const root = await render(<ShareView />); await press(root, t("share.webLookUp")); expect(textOf(root)).toContain(t("share.webCodeRule")); expect(api.pairingLookup).not.toHaveBeenCalled();
  await lookup(root); expect(api.pairingLookup).toHaveBeenCalledWith("PAIR1234"); expect(textOf(root)).toContain(fingerprint); expect(textOf(root)).toContain("123 456"); expect(textOf(root)).toContain("server fingerprint"); expect(textOf(root)).toContain(owner);
  expect(surface(root)).toMatchSnapshot(); expect(isDisabled(root, t("share.webConfirmShare"))).toBe(true);
  await setCheckbox(root, t("share.webFingerprintConfirm"), true); expect(isDisabled(root, t("share.webConfirmShare"))).toBe(true);
  await setCheckbox(root, t("share.webDisclosureConfirm"), true); expect(isDisabled(root, t("share.webConfirmShare"))).toBe(false);
});
it.each([new ApiError(404, "expired code"), new Error("pairing service unavailable")])("shows the appropriate failed lookup without stale therapist details: %#", async failure => {
  vi.mocked(api.pairingLookup).mockRejectedValue(failure); const root = await render(<ShareView />); await lookup(root);
  expect(textOf(root)).toContain(failure instanceof ApiError ? t("share.webCodeExpired") : failure.message); expect(textOf(root)).not.toContain(found.display_name); expect(surface(root)).toMatchSnapshot();
});
it("hides malformed optional comparison data while keeping a usable local fingerprint", async () => {
  vi.mocked(api.pairingLookup).mockResolvedValue({ ...found, sas: 123, wrap_key_fingerprint: ["not a string"] } as unknown as PairingLookup);
  const root = await render(<ShareView />); await lookup(root); expect(textOf(root)).toContain(fingerprint); expect(textOf(root)).not.toContain("not a string"); expect(surface(root)).toMatchSnapshot();
});
it.each([false, true])("copies only the displayed real key fingerprint and retains it if clipboard permission fails: failure=%s", async failure => {
  const write = vi.fn(async () => { if (failure) throw new Error("clipboard denied"); }); vi.stubGlobal("navigator", { clipboard: { writeText: write } });
  const root = await render(<ShareView />); await lookup(root); await press(root, t("share.copyFingerprint")); await flush();
  expect(write).toHaveBeenCalledWith(fingerprint); expect(textOf(root)).toContain(fingerprint); expect(textOf(root)).toContain(t(failure ? "share.copyFingerprint" : "share.copiedFingerprint"));
});
it("keeps the fingerprint selectable and does not claim success when this browser has no clipboard API", async () => {
  vi.stubGlobal("navigator", {}); const root = await render(<ShareView />); await lookup(root); await press(root, t("share.copyFingerprint")); await flush();
  expect(textOf(root)).toContain(fingerprint); expect(textOf(root)).toContain(t("share.copyFingerprint")); expect(textOf(root)).not.toContain(t("share.copiedFingerprint"));
});
it("requires fresh action-bound authentication, wraps the actual live key, and clears its transferred temporary key after grant", async () => {
  const actual = sharing.wrapDataKeyForTherapist, owned: Uint8Array[] = [], caller = vault.get().dataKey, before = caller.slice();
  const grant = vi.spyOn(api, "grantConsent").mockImplementation(async (_code, ephemeral, wrapped) => {
    const ephemeralDer = Buffer.from(ephemeral, "base64"), shared = diffieHellman({ privateKey: pair.privateKey, publicKey: createPublicKey({ key: ephemeralDer, format: "der", type: "spki" }) });
    const kek = hkdfSync("sha256", shared, Buffer.concat([ephemeralDer, spki]), Buffer.from("mindpattern/wrap/v1"), 32), wire = Buffer.from(wrapped, "base64");
    const decrypt = createDecipheriv("aes-256-gcm", Buffer.from(kek), wire.subarray(0, 12)); decrypt.setAAD(Buffer.from(JSON.stringify(["consent-wrap", owner, found.therapist_id]))); decrypt.setAuthTag(wire.subarray(-16));
    expect(Buffer.concat([decrypt.update(wire.subarray(12, -16)), decrypt.final()])).toEqual(Buffer.from(before)); return consent();
  });
  vi.spyOn(sharing, "wrapDataKeyForTherapist").mockImplementation(async (...args) => { owned.push(args[0]); return actual(...args); });
  const root = await render(<ShareView />); await requestGrant(root); expect(surface(root)).toMatchSnapshot(); expect(isDisabled(root, t("settings.reauthConfirm"))).toBe(true);
  await confirm(root); expect(reauth.freshStepUp).toHaveBeenCalledWith("fresh patient password", "sharing_grant"); expect(grant).toHaveBeenCalledWith("PAIR1234", expect.any(String), expect.any(String), "fresh-action-proof");
  expect(owned.length).toBeGreaterThan(0); for (const key of owned) expect(key).toEqual(new Uint8Array(key.length)); expect(caller).toEqual(before);
  expect(textOf(root)).toContain(t("share.webGrantedStatus", { name: found.display_name })); expect(root.root.findAllByType("input").every(node => node.props.type !== "password" && node.props.type !== "checkbox")).toBe(true); expect(api.listConsents).toHaveBeenCalledTimes(2);
  expect(root.root.findAllByType("input").find(node => node.props.type === "text")!.props.value).toBe("");
});
it("works after React StrictMode performs its effect cleanup and remount", async () => {
  const root = await render(<StrictMode><ShareView /></StrictMode>); await lookup(root); expect(textOf(root)).toContain(found.display_name); expect(textOf(root)).toContain(fingerprint);
});
it.each(["code", "session", "keys"] as const)("does not send a password proof after a real key wrap completes for a retired operation: %s", async retired => {
  const gate = deferred<void>(), real = sharing.wrapDataKeyForTherapist;
  let retiredWrapAdmitted = false;
  const producers = heldShareProducers();
  const held = vi.spyOn(sharing, "wrapDataKeyForTherapist").mockImplementation((...args) => producers.own((async () => {
    const result = await producers.own(real(...args)); retiredWrapAdmitted = true; await gate.promise; return result;
  })()));
  let root: Root | undefined;
  try {
    const grant = vi.spyOn(api, "grantConsent").mockResolvedValue(consent()); root = await render(<ShareView />); await requestGrant(root); await confirm(root); await vi.waitFor(() => { expect(retiredWrapAdmitted).toBe(true); }, { timeout: 8000, interval: 10 });
    if (retired === "code") await typeInto(root, t("share.webPairingCode"), "REPLACED"); else if (retired === "session") clearSession(); else vault.unlock({ authKey: new Uint8Array(new ArrayBuffer(32)).fill(51), dataKey: new Uint8Array(new ArrayBuffer(32)).fill(53) }, owner);
    await act(async () => { gate.resolve(); }); await flush(); expect(reauth.freshStepUp).not.toHaveBeenCalled(); expect(grant).not.toHaveBeenCalled();
  } finally {
    clearSession(); vault.lock();
    try {
      try { await act(async () => { root?.unmount(); }); }
      finally {
        gate.resolve();
        await act(async () => { await producers.drain(); }); await flush();
      }
    } finally { held.mockRestore(); }
  }
});
it.each([false, true])("does not replace refreshed grants with a superseded initial load or late load error: failedOldLoad=%s", async failure => {
  const pending = deferred<ListedConsent[]>(); vi.mocked(api.listConsents).mockReturnValueOnce(pending.promise).mockResolvedValue([]); vi.spyOn(api, "grantConsent").mockResolvedValue(consent());
  let mounted: Root | undefined;
  try {
    const root = await render(<ShareView />); mounted = root; await requestGrant(root); await confirm(root); expect(api.listConsents).toHaveBeenCalledTimes(2);
    await act(async () => { if (failure) pending.reject(new Error("superseded initial load failed")); else pending.resolve([consent("d".repeat(32), { display_name: "Dr. Superseded" })]); }); await flush();
    expect(textOf(root)).not.toContain("Dr. Superseded"); expect(textOf(root)).not.toContain("superseded initial load failed");
  } finally {
    try { await act(async () => { mounted?.unmount(); }); }
    finally {
      await act(async () => { pending.resolve([]); await Promise.allSettled([pending.promise]); });
      await flush();
    }
  }
});
it.each(["locked", "no-account", "wrong-password", "offline"] as const)("retains the action and clears its password after fresh authentication refuses it: %s", async reason => {
  vi.mocked(reauth.freshStepUp).mockResolvedValue({ ok: false, reason }); const grant = vi.spyOn(api, "grantConsent").mockResolvedValue(consent()); const root = await render(<ShareView />); await requestGrant(root); await confirm(root);
  const keys = { locked: "common.reauthLocked", "no-account": "common.reauthNoAccount", "wrong-password": "common.wrongPassword", offline: "common.reauthOffline" }; expect(textOf(root)).toContain(t(keys[reason])); expect(grant).not.toHaveBeenCalled(); expect(root.root.findAllByType("input").find(n => n.props.type === "password")!.props.value).toBe(""); expect(surface(root)).toMatchSnapshot();
});
it.each([new ApiError(409, "policy changed", "disclosure_outdated"), new Error("grant failed")])("requires renewed consent after a policy change and permits retry for other grant failures: %#", async failure => {
  vi.spyOn(api, "grantConsent").mockRejectedValue(failure); const root = await render(<ShareView />); await requestGrant(root); await confirm(root);
  expect(textOf(root)).toContain(t(failure instanceof ApiError ? "share.webTermsChanged" : "share.webGrantFailed")); if (failure instanceof ApiError) {
    expect(textOf(root)).not.toContain(found.display_name);
    expect(root.root.findAllByType("input").filter(n => n.props.type === "password" || n.props.type === "checkbox")).toHaveLength(0);
  } else expect(textOf(root)).toContain(found.display_name);
  expect(surface(root)).toMatchSnapshot();
});
it("retires an expired pairing after lookup and lets the patient confirm a fresh code", async () => {
  const grant = vi.spyOn(api, "grantConsent").mockRejectedValueOnce(new ApiError(404, "pairing code not found", "not_found")).mockResolvedValue(consent());
  const root = await render(<ShareView />); await requestGrant(root); await confirm(root);
  expect(textOf(root)).toContain(t("share.webCodeExpired"));
  expect(root.root.findAllByType("input").filter(n => n.props.type === "password" || n.props.type === "checkbox")).toHaveLength(0);
  await typeInto(root, t("share.webPairingCode"), "FRESH-CODE"); await press(root, t("share.webLookUp")); await flush();
  await setCheckbox(root, t("share.webFingerprintConfirm"), true); await setCheckbox(root, t("share.webDisclosureConfirm"), true);
  await press(root, t("share.webConfirmShare")); await confirm(root);
  expect(grant).toHaveBeenLastCalledWith("FRESH-CODE", expect.any(String), expect.any(String), "fresh-action-proof");
  expect(textOf(root)).toContain(t("share.webGrantedStatus", { name: found.display_name }));
});
it("cancels a sensitive prompt without dispatching and clears its password", async () => {
  const grant = vi.spyOn(api, "grantConsent").mockResolvedValue(consent()); const root = await render(<ShareView />); await requestGrant(root); await typeInto(root, t("settings.reauthPasswordField"), "discard me"); await press(root, t("common.cancel"));
  expect(root.root.findAllByType("input").some(n => n.props.type === "password")).toBe(false); expect(grant).not.toHaveBeenCalled(); expect(reauth.freshStepUp).not.toHaveBeenCalled();
});
it("requires two revocation confirmations and sends the exact consent with its revoke proof before refreshing", async () => {
  vi.mocked(api.listConsents).mockResolvedValue([consent()]); const revoke = vi.spyOn(api, "revokeConsent").mockResolvedValue(null); const root = await render(<ShareView />); await flush();
  await press(root, t("share.webRevoke")); expect(reauth.freshStepUp).not.toHaveBeenCalled(); expect(surface(root)).toMatchSnapshot(); await press(root, t("common.cancel")); expect(revoke).not.toHaveBeenCalled();
  await press(root, t("share.webRevoke")); await press(root, t("share.webRevoke")); expect(surface(root)).toMatchSnapshot(); await confirm(root);
  expect(reauth.freshStepUp).toHaveBeenCalledWith("fresh patient password", "sharing_revoke"); expect(revoke).toHaveBeenCalledWith(consent().id, "fresh-action-proof"); expect(textOf(root)).toContain(t("share.webRevokedStatus", { name: found.display_name }));
});
it.each([false, true])("changes voice sharing only after its fresh proof and reloads honest state on failure: failure=%s", async failure => {
  vi.mocked(api.listConsents).mockResolvedValueOnce([consent()]).mockResolvedValue([consent(undefined, { share_voice: true })]); const voice = vi.spyOn(api, "setShareVoice"); if (failure) voice.mockRejectedValue(new Error("scope service failed")); else voice.mockResolvedValue({ id: consent().id, share_voice: true });
  const root = await render(<ShareView />); await flush(); await pressSwitch(root); expect(surface(root)).toMatchSnapshot(); expect(voice).not.toHaveBeenCalled(); await confirm(root);
  expect(reauth.freshStepUp).toHaveBeenCalledWith("fresh patient password", "sharing_voice"); expect(voice).toHaveBeenCalledWith(consent().id, true, "fresh-action-proof"); expect(api.listConsents).toHaveBeenCalledTimes(2); if (failure) expect(textOf(root)).toContain(t("share.voiceToggleFailed"));
  expect(textOf(root)).toContain(t("share.voiceOn"));
});
it.each(["code", "session", "unmount"] as const)("does not grant after a stale asynchronous proof completion: %s", async retired => {
  const pending = deferred<reauth.FreshStepUpResult>(); vi.mocked(reauth.freshStepUp).mockReturnValue(pending.promise); const grant = vi.spyOn(api, "grantConsent").mockResolvedValue(consent()); let mounted: Root | undefined;
  try {
    const root = await render(<ShareView />); mounted = root; await requestGrant(root); await confirm(root);
    expect(reauth.freshStepUp).toHaveBeenCalledTimes(1);
    if (retired === "code") await typeInto(root, t("share.webPairingCode"), "REPLACED"); else if (retired === "session") clearSession(); else await act(async () => { root.unmount(); });
    await act(async () => { pending.resolve({ ok: true, proof: "stale-proof" }); }); await flush(); expect(grant).not.toHaveBeenCalled();
  } finally {
    try { await act(async () => { mounted?.unmount(); }); }
    finally {
      await act(async () => { pending.resolve({ ok: true, proof: "stale-proof" }); await Promise.allSettled([pending.promise]); });
      await flush();
    }
  }
});
it.each([new ApiError(503, "service unavailable"), new Error("revoke unavailable")])("retains the grant and shows a failed revocation without claiming success: %#", async failure => {
  vi.mocked(api.listConsents).mockResolvedValue([consent()]); vi.spyOn(api, "revokeConsent").mockRejectedValue(failure); const root = await render(<ShareView />); await flush(); await press(root, t("share.webRevoke")); await press(root, t("share.webRevoke")); await confirm(root);
  expect(textOf(root)).toContain(t("share.webRevokeFailed")); expect(textOf(root)).not.toContain(t("share.webRevokedStatus", { name: found.display_name })); expect(surface(root)).toMatchSnapshot();
});
it.each(["load", "lookup"] as const)("uses honest fallback copy for an empty public error: %s", async stage => {
  if (stage === "load") vi.mocked(api.listConsents).mockRejectedValue(new Error("")); else vi.mocked(api.pairingLookup).mockRejectedValue(new Error(""));
  const root = await render(<ShareView />); await flush(); if (stage === "lookup") await lookup(root); expect(textOf(root)).toContain(t(stage === "load" ? "share.webLoadFailed" : "share.webLookupFailed"));
  if (stage === "load") {
    expect(textOf(root)).not.toContain(t("common.loading"));
    expect(textOf(root)).not.toContain(t("share.webNoGrants"));
    vi.mocked(api.listConsents).mockResolvedValue([]);
    await press(root, t("app.crashRetry"));
    await flush();
    expect(textOf(root)).toContain(t("share.webNoGrants"));
    expect(textOf(root)).not.toContain(t("share.webLoadFailed"));
  }
});
it("displays the active progress and danger states while fresh revocation authentication is pending", async () => {
  const step = deferred<reauth.FreshStepUpResult>(); vi.mocked(reauth.freshStepUp).mockReturnValue(step.promise); vi.mocked(api.listConsents).mockResolvedValue([consent()]); const revoke = vi.spyOn(api, "revokeConsent").mockResolvedValue(null); let mounted: Root | undefined;
  try {
    const root = await render(<ShareView />); mounted = root; await flush(); await press(root, t("share.webRevoke")); await press(root, t("share.webRevoke")); await confirm(root); expect(surface(root)).toMatchSnapshot(); expect(isDisabled(root, t("settings.working"))).toBe(true); expect(revoke).not.toHaveBeenCalled();
    await act(async () => { step.resolve({ ok: true, proof: "fresh-action-proof" }); }); await flush(); expect(revoke).toHaveBeenCalledTimes(1);
  } finally {
    try { await act(async () => { mounted?.unmount(); }); }
    finally {
      await act(async () => { step.resolve({ ok: true, proof: "fresh-action-proof" }); await Promise.allSettled([step.promise]); });
      await flush();
    }
  }
});
it("displays pairing progress and clears prior success before the next lookup completes", async () => {
  vi.spyOn(api, "grantConsent").mockResolvedValue(consent()); const next = deferred<PairingLookup>(); let mounted: Root | undefined;
  try {
    const root = await render(<ShareView />); mounted = root; await requestGrant(root); await confirm(root);  vi.mocked(api.pairingLookup).mockReturnValue(next.promise); await typeInto(root, t("share.webPairingCode"), "NEXT-CODE"); await press(root, t("share.webLookUp")); expect(textOf(root)).not.toContain(t("share.webGrantedStatus", { name: found.display_name })); expect(surface(root)).toMatchSnapshot(); await act(async () => { next.resolve(found); }); await flush(); expect(textOf(root)).toContain(found.display_name);
  } finally {
    try { await act(async () => { mounted?.unmount(); }); }
    finally {
      await act(async () => { next.resolve(found); await Promise.allSettled([next.promise]); });
      await flush();
    }
  }
});
it.each(["success", "error"] as const)("ignores a retired pairing response before key verification: %s", async outcome => {
  const pending = deferred<PairingLookup>(); vi.mocked(api.pairingLookup).mockReturnValue(pending.promise); let mounted: Root | undefined;
  try {
    const root = await render(<ShareView />); mounted = root; await lookup(root); await typeInto(root, t("share.webPairingCode"), "CHANGED-CODE"); await act(async () => { if (outcome === "error") pending.reject(new Error("retired pairing error")); else pending.resolve(found); }); await flush(); expect(textOf(root)).not.toContain(found.display_name); expect(textOf(root)).not.toContain("retired pairing error");
    if (outcome === "success") {
      await act(async () => root.unmount()); mounted = undefined;
      await retiredPairingDoesNotStartNativeDigest();
    }
  } finally {
    try { await act(async () => { mounted?.unmount(); }); }
    finally {
      await act(async () => { pending.resolve(found); await Promise.allSettled([pending.promise]); });
      await flush();
    }
  }
});
it.each(["en", "es"] as const)("names the fallback therapist identity in the voice authentication prompt: %s", async locale => {
  __setLocaleForTests(locale); vi.mocked(api.listConsents).mockResolvedValue([consent(undefined, { display_name: "", username: "fallback-clinician" })]); const root = await render(<ShareView />); await flush(); await pressSwitch(root); expect(textOf(root)).toContain(t("share.reauthShareVoiceTitle", { name: "fallback-clinician" })); expect(surface(root)).toMatchSnapshot();
});
it("retires an existing authentication prompt when its pairing code is replaced", async () => {
  const grant = vi.spyOn(api, "grantConsent").mockResolvedValue(consent()), root = await render(<ShareView />); await requestGrant(root); await typeInto(root, t("settings.reauthPasswordField"), "typed secret"); await typeInto(root, t("share.webPairingCode"), "REPLACEMENT"); expect(root.root.findAllByType("input").some(node => node.props.type === "password")).toBe(false); expect(grant).not.toHaveBeenCalled(); expect(reauth.freshStepUp).not.toHaveBeenCalled();
});

it("does not submit an old sharing prompt with a replacement patient's key and bearer", async () => {
  const grant = vi.spyOn(api, "grantConsent").mockResolvedValue(consent());
  const wrap = vi.spyOn(sharing, "wrapDataKeyForTherapist");
  const root = await render(<ShareView />);
  await requestGrant(root);
  await typeInto(root, t("settings.reauthPasswordField"), "password for the earlier pairing");
  const button = root.root.findAllByType("button").find(node => textOfNode(node) === t("settings.reauthConfirm"));
  expect(button?.props.onClick).toBeTypeOf("function");
  const queuedConfirm = button?.props.onClick;

  await act(async () => {
    clearSession();
    installSession("successor-patient");
    vault.unlock({ authKey: new Uint8Array(32).fill(17), dataKey: new Uint8Array(32).fill(19) }, "successor-patient");
    queuedConfirm?.();
  });
  await flush();
  expect(grant).not.toHaveBeenCalled();
  expect(wrap).not.toHaveBeenCalled();
  expect(reauth.freshStepUp).not.toHaveBeenCalled();
  expect(textOf(root)).not.toContain(found.display_name);
  expect(root.root.findAllByType("input").some(node => node.props.type === "password")).toBe(false);
});

it("retires a queued confirmation after a vault handoff that reuses the same key reference", async () => {
  const grant = vi.spyOn(api, "grantConsent").mockResolvedValue(consent());
  const root = await render(<ShareView />);
  await requestGrant(root);
  await typeInto(root, t("settings.reauthPasswordField"), "old view's password");
  const button = root.root.findAllByType("button").find(node => textOfNode(node) === t("settings.reauthConfirm"));
  const submit = button?.props.onClick;
  const current = vault.get();
  expect(submit).toBeTypeOf("function");
  await act(async () => {
    vault.unlock({ authKey: current.authKey.slice(), dataKey: current.dataKey }, owner);
    submit?.();
  });
  await flush();
  expect(grant).not.toHaveBeenCalled();
  expect(reauth.freshStepUp).not.toHaveBeenCalled();
});

it.each(["unmount", "replacement vault", "same key reference"] as const)("does not write the retired fingerprint to the clipboard after %s", async (retire) => {
  const writeText = vi.fn(async (_value: string) => {});
  vi.stubGlobal("navigator", { clipboard: { writeText } });
  const root = await render(<ShareView />);
  await lookup(root);
  const button = root.root.findAllByType("button").find(node => textOfNode(node) === t("share.copyFingerprint"));
  const copy = button?.props.onClick;
  expect(copy).toBeTypeOf("function");
  await act(async () => {
    if (retire === "unmount") root.unmount();
    else {
      const key = retire === "same key reference" ? vault.get().dataKey : new Uint8Array(32).fill(34);
      vault.unlock({ authKey: new Uint8Array(32).fill(33), dataKey: key }, owner);
    }
  });
  await act(async () => { copy?.(); });
  expect(writeText).not.toHaveBeenCalled();
});

it("releases the sharing view's vault subscription when the route unmounts", async () => {
  let deliveries = 0;
  const subscribe = vault.subscribe;
  vi.spyOn(vault, "subscribe").mockImplementation(listener => subscribe(() => { deliveries += 1; listener(); }));
  const root = await render(<ShareView />);
  const install = () => vault.unlock({ authKey: new Uint8Array(32).fill(38), dataKey: new Uint8Array(32).fill(39) }, owner);
  await act(async () => install());
  expect(deliveries).toBe(1);
  await act(async () => root.unmount());
  await act(async () => install());
  expect(deliveries).toBe(1);
});

it.each(["look up", "open", "confirm"] as const)("does not %s a sharing action from the previous pairing code", async (stage) => {
  const grant = vi.spyOn(api, "grantConsent").mockResolvedValue(consent());
  const wrap = vi.spyOn(sharing, "wrapDataKeyForTherapist");
  const root = await render(<ShareView />);
  await lookup(root);
  await setCheckbox(root, t("share.webFingerprintConfirm"), true);
  await setCheckbox(root, t("share.webDisclosureConfirm"), true);
  if (stage === "confirm") {
    await press(root, t("share.webConfirmShare"));
    await typeInto(root, t("settings.reauthPasswordField"), "password for the old pairing");
  }
  const label = t(stage === "look up" ? "share.webLookUp" : stage === "open" ? "share.webConfirmShare" : "settings.reauthConfirm");
  const onClick = root.root.findAllByType("button").find(node => textOfNode(node) === label)?.props.onClick;
  const onChange = root.root.findAllByType("input").find(node => node.props.value === "  PAIR1234  ")?.props.onChange;
  expect(onClick).toBeTypeOf("function");
  expect(onChange).toBeTypeOf("function");
  vi.mocked(api.pairingLookup).mockClear();
  await act(async () => {
    onChange?.({ target: { value: "REPLACEMENT-CODE" } });
    onClick?.();
  });
  await flush();
  expect(api.pairingLookup).not.toHaveBeenCalled();
  expect(grant).not.toHaveBeenCalled();
  expect(wrap).not.toHaveBeenCalled();
  expect(reauth.freshStepUp).not.toHaveBeenCalled();
  expect(root.root.findAllByType("input").some(node => node.props.type === "password")).toBe(false);
});

it("submits one sharing action when confirmation is delivered twice before the screen updates", async () => {
  const grant = vi.spyOn(api, "grantConsent").mockResolvedValue(consent());
  const root = await render(<ShareView />);
  await requestGrant(root);
  await typeInto(root, t("settings.reauthPasswordField"), "fresh grant confirmation");
  const label = t("settings.reauthConfirm");
  const submit = root.root.findAllByType("button").find(node => textOfNode(node) === label)?.props.onClick;
  expect(submit).toBeTypeOf("function");
  await act(async () => { submit?.(); submit?.(); });
  await flush();
  expect(reauth.freshStepUp).toHaveBeenCalledOnce();
  expect(grant).toHaveBeenCalledOnce();
  expect(textOf(root)).toContain(t("share.webGrantedStatus", { name: found.display_name }));
});

it("does not submit a sharing confirmation that was already cancelled", async () => {
  const grant = vi.spyOn(api, "grantConsent").mockResolvedValue(consent());
  const root = await render(<ShareView />);
  await requestGrant(root);
  await typeInto(root, t("settings.reauthPasswordField"), "password entered before cancellation");
  const pressFor = (label: string) => root.root.findAllByType("button").find(node => textOfNode(node) === label)?.props.onClick;
  const submit = pressFor(t("settings.reauthConfirm"));
  const cancel = pressFor(t("common.cancel"));
  expect(submit).toBeTypeOf("function");
  expect(cancel).toBeTypeOf("function");
  await act(async () => { cancel?.(); submit?.(); });
  await flush();
  expect(reauth.freshStepUp).not.toHaveBeenCalled();
  expect(grant).not.toHaveBeenCalled();
  expect(root.root.findAllByType("input").some(node => node.props.type === "password")).toBe(false);
});

it.each(["different code", "same-code retry"] as const)("a retired Cancel cannot clear a new sharing prompt after %s", async (replacement) => {
  const root = await render(<ShareView />);
  await requestGrant(root);
  const cancel = root.root.findAllByType("button").find(node => textOfNode(node) === t("common.cancel"))?.props.onClick;
  expect(cancel).toBeTypeOf("function");
  if (replacement === "different code") await typeInto(root, t("share.webPairingCode"), "FRESH-CODE");
  else await act(async () => { cancel?.(); });
  await press(root, t("share.webLookUp"));
  await flush();
  await setCheckbox(root, t("share.webFingerprintConfirm"), true);
  await setCheckbox(root, t("share.webDisclosureConfirm"), true);
  await press(root, t("share.webConfirmShare"));
  await typeInto(root, t("settings.reauthPasswordField"), "current confirmation password");
  await act(async () => { cancel?.(); });
  const input = root.root.findAllByType("input").find(node => node.props.type === "password");
  expect(input?.props.value).toBe("current confirmation password");
});

it("does not wrap a key once the confirmation's bearer changes before the vault updates", async () => {
  const wrap = vi.spyOn(sharing, "wrapDataKeyForTherapist");
  const root = await render(<ShareView />);
  await requestGrant(root);
  await typeInto(root, t("settings.reauthPasswordField"), "password from the old bearer");
  const label = t("settings.reauthConfirm");
  const submit = root.root.findAllByType("button").find(node => textOfNode(node) === label)?.props.onClick;
  expect(submit).toBeTypeOf("function");
  await act(async () => { clearSession(); installSession("new-account"); submit?.(); });
  await flush();
  expect(wrap).not.toHaveBeenCalled();
  expect(reauth.freshStepUp).not.toHaveBeenCalled();
});

it("keeps a newer sharing confirmation's admission while an obsolete receipt settles", async () => {
  const previous = deferred<ListedConsent[]>();
  const newer = deferred<ListedConsent[]>();
  const grant = vi.spyOn(api, "grantConsent")
    .mockReturnValueOnce(previous.promise.then(rows => rows[0]!))
    .mockReturnValueOnce(newer.promise.then(rows => rows[0]!))
    .mockResolvedValue(consent());
  const root = await render(<ShareView />);
  try {
    await requestGrant(root);
    await confirm(root);
    expect(grant).toHaveBeenCalledOnce();
    await typeInto(root, t("share.webPairingCode"), "FRESH-PAIR");
    await press(root, t("share.webLookUp"));
    await flush();
    await setCheckbox(root, t("share.webFingerprintConfirm"), true);
    await setCheckbox(root, t("share.webDisclosureConfirm"), true);
    await press(root, t("share.webConfirmShare"));
    await typeInto(root, t("settings.reauthPasswordField"), "proof for the new pairing");
    const label = t("settings.reauthConfirm");
    const submit = root.root.findAllByType("button").find(node => textOfNode(node) === label)?.props.onClick;
    expect(submit).toBeTypeOf("function");
    await act(async () => { submit?.(); });
    await flush();
    expect(grant).toHaveBeenCalledTimes(2);
    await act(async () => { previous.resolve([consent()]); });
    await flush();
    await act(async () => { submit?.(); });
    await flush();
    expect(grant).toHaveBeenCalledTimes(2);
  } finally {
    await act(async () => { previous.resolve([consent()]); newer.resolve([consent()]); });
    await flush();
  }
});

it("never publishes the old patient's sharing list after a replacement login", async () => {
  const previous = deferred<ListedConsent[]>();
  vi.mocked(api.listConsents).mockReturnValueOnce(previous.promise)
    .mockResolvedValue([consent(undefined, { display_name: "Successor's clinician" })]);
  const root = await render(<ShareView />);
  expect(vi.mocked(api.listConsents)).toHaveBeenCalledOnce();
  await act(async () => {
    clearSession();
    installSession("successor-patient");
    vault.unlock({ authKey: new Uint8Array(32).fill(13), dataKey: new Uint8Array(32).fill(23) }, "successor-patient");
    previous.resolve([consent(undefined, { display_name: "Retired patient's clinician" })]);
  });
  await flush();
  expect(textOf(root)).not.toContain("Retired patient's clinician");
  expect(textOf(root)).toContain("Successor's clinician");
});

it("retires the previous sharing display and its armed controls while a successor list loads", async () => {
  const old = consent(undefined, { display_name: "Old account's retained clinician" });
  const replacement = deferred<ListedConsent[]>();
  vi.mocked(api.listConsents).mockResolvedValueOnce([old]).mockResolvedValueOnce([old]).mockReturnValueOnce(replacement.promise);
  vi.spyOn(api, "grantConsent").mockResolvedValue(consent());
  const root = await render(<ShareView />);
  await requestGrant(root);
  await confirm(root);
  expect(textOf(root)).toContain(t("share.webGrantedStatus", { name: found.display_name }));
  expect(textOf(root)).toContain(old.display_name);
  await typeInto(root, t("share.webPairingCode"), "OLD-ACCOUNT-CODE");
  await press(root, t("share.webRevoke"));
  expect(textOf(root)).toContain(t("common.cancel"));

  try {
    await act(async () => {
      clearSession();
      installSession("successor-patient");
      vault.unlock({ authKey: new Uint8Array(32).fill(33), dataKey: new Uint8Array(32).fill(34) }, "successor-patient");
    });
    expect(vi.mocked(api.listConsents)).toHaveBeenCalledTimes(3);
    expect(textOf(root)).toContain(t("common.loading"));
    expect(textOf(root)).not.toContain(old.display_name);
    expect(textOf(root)).not.toContain(t("share.webGrantedStatus", { name: found.display_name }));
    expect(root.root.findAllByProps({ role: "alert" })).toHaveLength(0);
    const field = root.root.findAllByType("input").find(node => node.parent && textOfNode(node.parent).includes(t("share.webPairingCode")));
    expect(field?.props.value).toBe("");
    expect(textOf(root)).toContain(t("share.webLookUp"));
    expect(isDisabled(root, t("share.webLookUp"))).toBe(false);
    await act(async () => { replacement.resolve([consent(undefined, { display_name: "Successor's current clinician" })]); });
    await flush();
    expect(textOf(root)).toContain("Successor's current clinician");
    expect(textOf(root)).not.toContain(t("common.cancel"));
  } finally {
    replacement.resolve([]);
  }
});

it("refuses a retired voice failure reload after account ownership changes", async () => {
  const reload = deferred<ListedConsent[]>(); vi.mocked(api.listConsents).mockResolvedValueOnce([consent()]).mockReturnValueOnce(reload.promise); vi.spyOn(api, "setShareVoice").mockRejectedValue(new Error("voice scope service failed")); let mounted: Root | undefined;
  try {
    const root = await render(<ShareView />); mounted = root; await flush(); await pressSwitch(root); await confirm(root); clearSession(); vault.lock(); await act(async () => { reload.resolve([consent(undefined, { display_name: "Dr. Retired Account", share_voice: true })]); }); await flush(); expect(textOf(root)).not.toContain("Dr. Retired Account");
  } finally {
    try { await act(async () => { mounted?.unmount(); }); }
    finally {
      await act(async () => { reload.resolve([]); await Promise.allSettled([reload.promise]); });
      await flush();
    }
  }
});
it("rejects a superseded initial StrictMode load even when its effect is remounted", async () => {
  const first = deferred<ListedConsent[]>(), second = deferred<ListedConsent[]>(); vi.mocked(api.listConsents).mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise); let mounted: Root | undefined;
  try {
    const root = await render(<StrictMode><ShareView /></StrictMode>); mounted = root; expect(api.listConsents).toHaveBeenCalledTimes(2); await act(async () => { second.resolve([consent(undefined, { display_name: "Dr. Fresh Remount" })]); }); await flush(); await act(async () => { first.resolve([consent(undefined, { display_name: "Dr. Retired Mount" })]); }); await flush(); expect(textOf(root)).toContain("Dr. Fresh Remount"); expect(textOf(root)).not.toContain("Dr. Retired Mount");
  } finally {
    try { await act(async () => { mounted?.unmount(); }); }
    finally {
      await act(async () => { first.resolve([]); second.resolve([]); await Promise.allSettled([first.promise, second.promise]); });
      await flush();
    }
  }
});
it("shows honest non-expiry copy for a typed non-404 pairing failure", async () => {
  vi.mocked(api.pairingLookup).mockRejectedValue(new ApiError(503, "server-controlled detail")); const root = await render(<ShareView />); await lookup(root); expect(textOf(root)).toContain(t("errors.serverError")); expect(textOf(root)).not.toContain(t("share.webCodeExpired"));
});
it("hides a malformed comparison fingerprint independently of a usable server SAS", async () => {
  vi.mocked(api.pairingLookup).mockResolvedValue({ ...found, wrap_key_fingerprint: ["wrong fingerprint type"] } as unknown as PairingLookup); const root = await render(<ShareView />); await lookup(root); expect(textOf(root)).toContain(found.sas!); expect(textOf(root)).not.toContain("wrong fingerprint type"); expect(surface(root)).toMatchSnapshot();
});
it("clears prior verification details on same-code lookup retry and on code replacement", async () => {
  const next = deferred<PairingLookup>(); let mounted: Root | undefined;
  try {
    const root = await render(<ShareView />); mounted = root; await lookup(root);  vi.mocked(api.pairingLookup).mockReturnValue(next.promise); await press(root, t("share.webLookUp")); expect(textOf(root)).not.toContain(found.display_name); await act(async () => { next.resolve(found); }); await flush(); expect(textOf(root)).toContain(found.display_name); await typeInto(root, t("share.webPairingCode"), "DIFFERENT-CODE"); expect(textOf(root)).not.toContain(found.display_name); expect(root.root.findAllByType("input").some(n => n.props.type === "checkbox")).toBe(false);
  } finally {
    try { await act(async () => { mounted?.unmount(); }); }
    finally {
      await act(async () => { next.resolve(found); await Promise.allSettled([next.promise]); });
      await flush();
    }
  }
});
it("ignores a retired key-fingerprint completion after the real fingerprint was calculated", async () => {
  const gate = deferred<void>(), actual = sharing.keyFingerprint, producers = heldShareProducers();
  const held = vi.spyOn(sharing, "keyFingerprint").mockImplementation(pub => producers.own((async () => {
    const value = await producers.own(actual(pub)); await gate.promise; return value;
  })()));
  let root: Root | undefined;
  try {
    root = await render(<ShareView />); await lookup(root); await typeInto(root, t("share.webPairingCode"), "REPLACED-CODE"); await act(async () => { gate.resolve(); }); await flush(); expect(textOf(root)).not.toContain(found.display_name); expect(textOf(root)).not.toContain(fingerprint);
  } finally {
    clearSession(); vault.lock();
    try {
      try { await act(async () => { root?.unmount(); }); }
      finally {
        gate.resolve();
        await act(async () => { await producers.drain(); }); await flush();
      }
    } finally { held.mockRestore(); }
  }
});
it.each(["success", "error"] as const)("does not publish a grant response after the pairing operation retires: %s", async outcome => {
  const pending = deferred<ListedConsent>(); vi.spyOn(api, "grantConsent").mockReturnValue(pending.promise); let mounted: Root | undefined;
  try {
    const root = await render(<ShareView />); mounted = root; await requestGrant(root); await confirm(root); await typeInto(root, t("share.webPairingCode"), "REPLACEMENT-CODE"); await act(async () => { outcome === "success" ? pending.resolve(consent()) : pending.reject(new Error("retired grant error")); }); await flush(); expect(api.listConsents).toHaveBeenCalledTimes(1); expect(textOf(root)).not.toContain(t("share.webGrantedStatus", { name: found.display_name })); expect(textOf(root)).not.toContain(t("share.webGrantFailed")); expect(root.root.findAllByType("input").find(n => n.props.type === "text")!.props.value).toBe("REPLACEMENT-CODE");
  } finally {
    try { await act(async () => { mounted?.unmount(); }); }
    finally {
      await act(async () => { pending.resolve(consent()); await Promise.allSettled([pending.promise]); });
      await flush();
    }
  }
});
it("clears revocation arming before a concurrent relationship reappears in the refreshed listing", async () => {
  vi.mocked(api.listConsents).mockResolvedValue([consent()]); vi.spyOn(api, "revokeConsent").mockResolvedValue(null); const root = await render(<ShareView />); await flush(); await press(root, t("share.webRevoke")); await press(root, t("share.webRevoke")); await confirm(root); vi.mocked(reauth.freshStepUp).mockClear(); await press(root, t("share.webRevoke")); expect(root.root.findAllByType("input").some(n => n.props.type === "password")).toBe(false); expect(reauth.freshStepUp).not.toHaveBeenCalled(); await press(root, t("common.cancel")); expect(surface(root)).toMatchSnapshot();
});
it("renders all past relationship names with a readable delimiter", async () => {
  vi.mocked(api.listConsents).mockResolvedValue([consent("b".repeat(32), { display_name: "Dr. Previous A", status: "revoked" }), consent("c".repeat(32), { display_name: "", username: "previous-doctor", status: "revoked" })]); const root = await render(<ShareView />); await flush(); expect(textOf(root)).toContain(t("share.webRevokedList", { names: "Dr. Previous A, previous-doctor" }));
});
it.each(["grant", "revoke", "voice"] as const)("refuses a visible sensitive control after the live vault locks: %s", async action => {
  vi.mocked(api.listConsents).mockResolvedValue([consent()]); const root = await render(<ShareView />); await flush();
  if (action === "grant") { await lookup(root); await setCheckbox(root, t("share.webFingerprintConfirm"), true); await setCheckbox(root, t("share.webDisclosureConfirm"), true); }
  else if (action === "revoke") await press(root, t("share.webRevoke"));
  vault.lock();
  if (action === "voice") await pressSwitch(root); else await press(root, t(action === "grant" ? "share.webConfirmShare" : "share.webRevoke"));
  expect(root.root.findAllByType("input").some(node => node.props.type === "password")).toBe(false); expect(reauth.freshStepUp).not.toHaveBeenCalled();
});
it("keeps the next action's password when an older grant settles after pairing changes", async () => {
  const old = deferred<ListedConsent>(); vi.spyOn(api, "grantConsent").mockReturnValue(old.promise); let mounted: Root | undefined;
  try {
    const root = await render(<ShareView />); mounted = root; await requestGrant(root); await confirm(root);
    await typeInto(root, t("share.webPairingCode"), "NEW-CODE"); await press(root, t("share.webLookUp")); await flush(); await setCheckbox(root, t("share.webFingerprintConfirm"), true); await setCheckbox(root, t("share.webDisclosureConfirm"), true); await press(root, t("share.webConfirmShare")); await typeInto(root, t("settings.reauthPasswordField"), "new action password");
    await act(async () => { old.resolve(consent()); }); await flush();
    expect(root.root.findAllByType("input").find(node => node.props.type === "password")!.props.value).toBe("new action password");
  } finally {
    try { await act(async () => { mounted?.unmount(); }); }
    finally {
      await act(async () => { old.resolve(consent()); await Promise.allSettled([old.promise]); });
      await flush();
    }
  }
});
it("does not claim a new pairing fingerprint was copied when an older clipboard operation settles", async () => {
  const copied = deferred<void>(); vi.stubGlobal("navigator", { clipboard: { writeText: vi.fn().mockReturnValue(copied.promise) } }); let mounted: Root | undefined;
  try {
    const root = await render(<ShareView />); mounted = root; await lookup(root); await press(root, t("share.copyFingerprint"));
    await typeInto(root, t("share.webPairingCode"), "NEW-CODE"); await press(root, t("share.webLookUp")); await flush(); await act(async () => { copied.resolve(); }); await flush();
    expect(textOf(root)).toContain(t("share.copyFingerprint")); expect(textOf(root)).not.toContain(t("share.copiedFingerprint"));
  } finally {
    try { await act(async () => { mounted?.unmount(); }); }
    finally {
      await act(async () => { copied.resolve(); await Promise.allSettled([copied.promise]); });
      await flush();
    }
  }
});
it.each(["lookup", "grant"] as const)("preserves a newer lookup's busy state when an old operation settles: %s", async action => {
  const oldLookup = deferred<PairingLookup>(), oldGrant = deferred<ListedConsent>(), current = deferred<PairingLookup>(); let mounted: Root | undefined;
  try {
    const root = await render(<ShareView />); mounted = root;
    if (action === "lookup") { vi.mocked(api.pairingLookup).mockReturnValueOnce(oldLookup.promise); await lookup(root); }
    else { vi.spyOn(api, "grantConsent").mockReturnValue(oldGrant.promise); await requestGrant(root); await confirm(root); }
    vi.mocked(api.pairingLookup).mockReturnValueOnce(current.promise); await typeInto(root, t("share.webPairingCode"), "NEW-CODE"); await press(root, t("share.webLookUp")); expect(isDisabled(root, t("settings.working"))).toBe(true);
    await act(async () => { if (action === "lookup") oldLookup.resolve(found); else oldGrant.resolve(consent()); }); await flush(); expect(isDisabled(root, t("settings.working"))).toBe(true); await act(async () => { current.resolve(found); }); await flush();
  } finally {
    try { await act(async () => { mounted?.unmount(); }); }
    finally {
      await act(async () => { oldLookup.resolve(found); oldGrant.resolve(consent()); current.resolve(found); await Promise.allSettled([oldLookup.promise, oldGrant.promise, current.promise]); });
      await flush();
    }
  }
});
it("refuses the enabled confirmation after its vault locks without a native unhandled event failure", async () => {
  const failures: unknown[] = [], observe = (reason: unknown) => { failures.push(reason); }; process.on("unhandledRejection", observe);
  try {
    const root = await render(<ShareView />); await requestGrant(root); await typeInto(root, t("settings.reauthPasswordField"), "typed before locking"); expect(isDisabled(root, t("settings.reauthConfirm"))).toBe(false); vault.lock(); await press(root, t("settings.reauthConfirm")); await flush(); expect(failures).toEqual([]); expect(reauth.freshStepUp).not.toHaveBeenCalled();
  } finally { process.removeListener("unhandledRejection", observe); }
});
it("refuses an enabled confirmation when the unlocked keys have no verified account owner", async () => {
  const grant = vi.spyOn(api, "grantConsent").mockResolvedValue(consent()), root = await render(<ShareView />); await requestGrant(root); await typeInto(root, t("settings.reauthPasswordField"), "typed before retiring ownership"); const keys = vault.get(); vault.unlock({ authKey: keys.authKey.slice(), dataKey: keys.dataKey.slice() }); expect(isDisabled(root, t("settings.reauthConfirm"))).toBe(false); await press(root, t("settings.reauthConfirm")); await flush(); expect(grant).not.toHaveBeenCalled(); expect(reauth.freshStepUp).not.toHaveBeenCalled();
});
it("never describes a voice-scope change as a revoked therapist relationship", async () => {
  vi.mocked(api.listConsents).mockResolvedValueOnce([consent()]).mockResolvedValue([consent(undefined, { share_voice: true })]); vi.spyOn(api, "setShareVoice").mockResolvedValue({ id: consent().id, share_voice: true }); const root = await render(<ShareView />); await flush(); await pressSwitch(root); await confirm(root); expect(textOf(root)).toContain(t("share.voiceOn")); expect(textOf(root)).not.toContain(t("share.webRevokedStatus", { name: found.display_name }));
});
it("retires a computed grant wrap when the vault changes owners while retaining the data-key reference", async () => {
  const password = "fresh patient password", salt = new Uint8Array(16).fill(29), master = pbkdf2Sync(password, salt, 100_000, 32, "sha256"), authKey = new Uint8Array(hkdfSync("sha256", master, new Uint8Array(32), Buffer.from("mindpattern/auth/v1"), 32)); vault.unlock({ authKey, dataKey: new Uint8Array(32).fill(49) }, owner);
  vi.spyOn(auth, "saltFor").mockResolvedValue({ salt: Buffer.from(salt).toString("base64") }); vi.spyOn(api, "keyEnvelope").mockResolvedValue({ key_scheme: "v2", salt: Buffer.from(salt).toString("base64"), kdf_params: { algorithm: "pbkdf2-sha256", version: 1, iterations: 100_000 }, wrapped_data_key: null }); vi.mocked(reauth.freshStepUp).mockImplementation(actualFreshStepUp); const stepUp = vi.spyOn(api, "stepUp").mockResolvedValue({ proof: "actual-password-proof", action: "sharing_grant", expires_in: 120 }), grant = vi.spyOn(api, "grantConsent").mockResolvedValue(consent()), gate = deferred<void>(), real = sharing.wrapDataKeyForTherapist;
  let ownerWrapAdmitted = false;
  const producers = heldShareProducers();
  const held = vi.spyOn(sharing, "wrapDataKeyForTherapist").mockImplementation((...args) => producers.own((async () => {
    const result = await producers.own(real(...args)); ownerWrapAdmitted = true; await gate.promise; return result;
  })()));
  let root: Root | undefined;
  try {
    root = await render(<ShareView />); await requestGrant(root); await confirm(root); await vi.waitFor(() => { expect(ownerWrapAdmitted).toBe(true); }, { timeout: 8000, interval: 10 }); const keys = vault.get(); vault.unlock({ authKey: keys.authKey.slice(), dataKey: keys.dataKey }, "another-key-owner"); await act(async () => { gate.resolve(); }); await flush(); expect(stepUp).not.toHaveBeenCalled(); expect(grant).not.toHaveBeenCalled();
  } finally {
    clearSession(); vault.lock();
    try {
      try { await act(async () => { root?.unmount(); }); }
      finally {
        gate.resolve();
        await act(async () => { await producers.drain(); }); await flush();
      }
    } finally { held.mockRestore(); }
  }
});

it("requires a consistent server key ID before displaying the sharing decision", async () => {
  const grant = vi.spyOn(api, "grantConsent");
  const localId = createHash("sha256").update(spki).digest("hex").slice(0, 16);
  const otherId = (localId[0] === "0" ? "1" : "0") + localId.slice(1);
  vi.mocked(api.pairingLookup).mockResolvedValueOnce({ ...found, wrap_key_fingerprint: otherId });
  const root = await render(<ShareView />);
  await lookup(root);
  expect(textOf(root)).toContain(t("share.mismatchBody"));
  expect(textOf(root)).not.toContain(t("share.webConfirmShare"));
  expect(grant).not.toHaveBeenCalled();

  vi.mocked(api.pairingLookup).mockResolvedValueOnce({ ...found, wrap_key_fingerprint: localId });
  await lookup(root);
  expect(textOf(root)).toContain(fingerprint);
  expect(textOf(root)).toContain(t("share.webConfirmShare"));
});
