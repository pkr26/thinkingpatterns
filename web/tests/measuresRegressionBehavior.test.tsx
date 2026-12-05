import { act, StrictMode, useState } from "react";
import { IDBObjectStore } from "fake-indexeddb";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { MeasuresView } from "../src/views/Measures";
import { decrypt, encrypt, fromBase64, toBase64 } from "../src/crypto/core";
import { buildAad } from "../src/crypto/aad";
import { kv, setKvBackendForTests } from "../src/kvstore";
import { loadPendingMeasure, savePendingMeasure } from "../src/pendingMeasure";
import * as pendingService from "../src/pendingMeasure";
import { api, ApiError, clearSession } from "../src/api/client";
import { readMeasureCadence, writeMeasureCadence } from "../src/measureCadence";
import * as cadenceService from "../src/measureCadence";
import { __setLocaleForTests, t } from "../src/strings";
import { vault } from "../src/vault";
import { installSession, jsonResponse, memoryKvBackend, resetTestState, stubFetch } from "./helpers/api";
import { publicSurface } from "./helpers/publicSurface";
import { press, render, settle, textOf, textOfNode } from "./helpers/rtr";

const OWNER = "measures-consumer";
const key = () => new Uint8Array(new ArrayBuffer(32)).fill(21);
async function row(id: string, payload: unknown, date: string): Promise<Record<string, string>> {
  const blob = await encrypt(key(), new TextEncoder().encode(JSON.stringify(payload)), buildAad("measure", OWNER, id));
  return { id: `row-${id}`, client_measure_id: id, blob: toBase64(blob), measure_date: date };
}
function server(rows: unknown[], post?: (init: RequestInit) => Response | Promise<Response>): void {
  stubFetch((url, init) => {
    if (new URL(url).pathname.endsWith("/measures")) {
      if (init.method === "POST") return post ? post(init) : jsonResponse({ id: "created" }, { status: 201 });
      return jsonResponse(rows, { headers: { "X-Measures-Revision": "8" } });
    }
    return jsonResponse({}, { status: 404 });
  });
}
async function ready(onCrisis = () => {}): Promise<Awaited<ReturnType<typeof render>>> {
  const root = await render(<MeasuresView onCrisis={onCrisis} />); await settle(15, 3); return root;
}
async function pick(root: Awaited<ReturnType<typeof render>>, index: number, value: number): Promise<void> {
  const labels = ["Not at all", "Several days", "More than half the days", "Nearly every day"];
  const control = root.root.findAllByType("button").filter(n => textOfNode(n) === labels[value])[index];
  if (!control || control.props.disabled || typeof control.props.onClick !== "function") throw new Error("answer control unavailable");
  await act(async () => { control.props.onClick(); });
}
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(new Date("2026-10-05T12:00:00Z"));
  resetTestState(); __setLocaleForTests("en"); setKvBackendForTests(memoryKvBackend());
  installSession(OWNER); vault.unlock({ authKey: key(), dataKey: key() }, OWNER);
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); setKvBackendForTests(null); __setLocaleForTests("en"); });

it("submits a persisted questionnaire once when the first mounted effect is replayed", async () => {
  const clientMeasureId = "strict-mount-pending";
  await savePendingMeasure(key(), OWNER, { kind: "phq2", picks: [1, 2], clientMeasureId, date: "2026-10-05" });
  const submitted: string[] = [];
  server([], (init) => {
    submitted.push((JSON.parse(String(init.body)) as { client_measure_id: string }).client_measure_id);
    return jsonResponse({ id: "restored" }, { status: 201 });
  });
  const root = await render(<StrictMode><MeasuresView onCrisis={() => {}} /></StrictMode>);
  try {
    await settle(30, 4);
    expect(submitted).toEqual([clientMeasureId]);
    await vi.waitFor(async () => expect(await loadPendingMeasure(key(), OWNER)).toBeNull());
  } finally { await act(async () => root.unmount()); }
});

it.each([1, 2, 8])("renders %i real authenticated history rows per instrument with quantitative trend geometry", async count => {
  const originalConsoleError = console.error.bind(console), duplicateKeyErrors: unknown[][] = [];
  const errors = vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
    originalConsoleError(...args);
    if (typeof args[0] === "string" && args[0].startsWith("Encountered two children with the same key,") &&
      args[0].includes("Keys should be unique so that components maintain their identity across updates.")) duplicateKeyErrors.push(args);
  });
  try {
  const rows = [];
  for (const [kind, max] of [["phq9", 27], ["gad7", 21], ["phq2", 6]] as const) {
    for (let i = count - 1; i >= 0; i--) rows.push(await row(`${kind}-${i}`, { measure: kind, score: i % 2 ? max : 0 }, `2026-09-${String(i + 1).padStart(2, "0")}`));
  }
  server(rows); const root = await ready();
  expect(root.root.findAllByType("rect")).toHaveLength(count > 1 ? count * 3 : 0);
  expect(root.root.findAll(n => n.props.role === "img")).toHaveLength(3);
  const instrumentGroups = root.root.findAll(n => n.type === "div" && n.props.role === "radiogroup" && n.props["aria-label"] === t("settings.measures"));
  expect(instrumentGroups).toHaveLength(1);
  expect(instrumentGroups[0]!.findAllByType("button").map(textOfNode)).toEqual(["PHQ-9", "GAD-7", "PHQ-2"]);
  expect(publicSurface(root.toJSON())).toMatchSnapshot();
  expect(duplicateKeyErrors, "Real authenticated trend bars retain unique identities for React reconciliation").toEqual([]);
  } finally { errors.mockRestore(); }
});

it("keeps an incomplete questionnaire editable and states why no measure was submitted", async () => {
  let submitted = false;
  server([], () => { submitted = true; return jsonResponse({ id: "unexpected" }, { status: 201 }); });
  const root = await ready(); await press(root, "PHQ-2");
  await pick(root, 0, 1);
  await press(root, "Save measure");
  expect(textOf(root)).toContain(t("measures.incomplete"));
  expect(submitted).toBe(false);
  expect(await loadPendingMeasure(key(), OWNER)).toBeNull();
  await pick(root, 1, 2);
  expect(root.root.findAllByType("button").some(node => textOfNode(node) === "Save measure" && !node.props.disabled)).toBe(true);
});

it("a replacement unlocked key during pending persistence never announces that the current session locked", async () => {
  const backend = memoryKvBackend(), recoveryKey = key();
  let release!: () => void, reached = false, submitted = false;
  const completionGate = new Promise<void>(resolve => { release = resolve; });
  setKvBackendForTests({ ...backend, async setItem(slot, value, permit) {
    await backend.setItem(slot, value, permit);
    if (slot === `mindpattern.pendingMeasure.${OWNER}`) {
      reached = true;
      await completionGate;
    }
  } });
  const actualSaves: Promise<void>[] = [], save = pendingService.savePendingMeasure;
  const saveObserver = vi.spyOn(pendingService, "savePendingMeasure").mockImplementation((...args) => {
    const actual = save(...args); actualSaves.push(actual); return actual;
  });
  let root: Awaited<ReturnType<typeof render>> | undefined;
  try {
    server([], () => { submitted = true; return jsonResponse({ id: "unexpected" }, { status: 201 }); });
    root = await ready(); await press(root, "PHQ-2"); await pick(root, 0, 1); await pick(root, 1, 2);
    await press(root, "Save measure");
    try { await vi.waitFor(() => { if (!reached) throw new Error("The real pending ciphertext commit has not completed"); }, { timeout: 10_000 }); }
    catch (cause) { throw new Error("SetupError: the real pending persistence boundary was not reached", { cause }); }
    // The native commit has completed, but its acknowledgement is still
    // pending. A current same-account unlock replaces the retired key.
    await act(async () => {
      vault.unlock({ authKey: key(), dataKey: new Uint8Array(new ArrayBuffer(32)).fill(83) }, OWNER);
      release(); await Promise.all(actualSaves);
    });
    expect(vault.isUnlocked()).toBe(true);
    expect(vault.ownerUserId()).toBe(OWNER);
    expect(submitted, "The retired operation must retain its recovery record without dispatching a POST").toBe(false);
    expect(await loadPendingMeasure(recoveryKey, OWNER)).toMatchObject({ kind: "phq2", picks: [1, 2] });
    expect(textOf(root), "An unlocked replacement session must not be described as locked").not.toContain(t("measures.saveLockedNote"));
  } finally {
    release();
    try { await act(async () => { await Promise.all(actualSaves); if (root) root.unmount(); }); }
    finally { saveObserver.mockRestore(); }
  }
});

it("a pending questionnaire decrypted under a retired key cannot replace the current unlocked questionnaire", async () => {
  const retained = { kind: "phq2" as const, clientMeasureId: "retired-key-questionnaire", picks: [1, 2], date: "2026-10-05" };
  await savePendingMeasure(key(), OWNER, retained);
  const native = globalThis.crypto;
  let release!: () => void, decrypted = false, submitted = false;
  const deliveryGate = new Promise<void>(resolve => { release = resolve; });
  const nativeDecryptions: Promise<ArrayBuffer>[] = [], deliveries: Promise<ArrayBuffer>[] = [], actualLoads: Promise<unknown>[] = [];
  const subtle = new Proxy(native.subtle, { get(target, property) {
    if (property === "decrypt") return (...args: Parameters<SubtleCrypto["decrypt"]>) => {
      const original = target.decrypt(...args); nativeDecryptions.push(original);
      const delivery = original.then(async plaintext => { decrypted = true; await deliveryGate; return plaintext; });
      deliveries.push(delivery); return delivery;
    };
    const value = Reflect.get(target, property, target); return typeof value === "function" ? value.bind(target) : value;
  } });
  vi.stubGlobal("crypto", new Proxy(native, { get(target, property) {
    if (property === "subtle") return subtle;
    const value = Reflect.get(target, property, target); return typeof value === "function" ? value.bind(target) : value;
  } }));
  const load = pendingService.loadPendingMeasure;
  const loadObserver = vi.spyOn(pendingService, "loadPendingMeasure").mockImplementation((...args) => {
    const original = load(...args); actualLoads.push(original); return original;
  });
  let root: Awaited<ReturnType<typeof render>> | undefined;
  try {
    server([], () => { submitted = true; return jsonResponse({ id: "unexpected" }, { status: 201 }); });
    root = await ready();
    try { await vi.waitFor(() => { if (!decrypted) throw new Error("The genuine native pending decrypt has not completed"); }, { timeout: 10_000 }); }
    catch (cause) { throw new Error("SetupError: the genuine native pending plaintext was not obtained", { cause }); }
    await act(async () => {
      vault.unlock({ authKey: key(), dataKey: new Uint8Array(new ArrayBuffer(32)).fill(83) }, OWNER);
      release(); await Promise.all([...nativeDecryptions, ...deliveries, ...actualLoads]);
    });
    expect(vault.isUnlocked()).toBe(true);
    expect(submitted).toBe(false);
    expect(textOf(root), "Retired plaintext cannot seed the replacement key's current questionnaire").toContain(t("measures.progressNote", { answered: 0, total: 9 }));
    expect(root.root.findAllByType("button").filter(node => textOfNode(node) === "Nearly every day")).toHaveLength(9);
  } finally {
    release();
    try { await act(async () => { await Promise.all([...nativeDecryptions, ...deliveries, ...actualLoads]); if (root) root.unmount(); }); }
    finally { loadObserver.mockRestore(); vi.stubGlobal("crypto", native); }
  }
});

it("an unlocked vault without a bound account admits no account cadence IndexedDB read", async () => {
  setKvBackendForTests(null);
  vault.unlock({ authKey: key(), dataKey: key() });
  const admitted: IDBValidKey[] = [], get = IDBObjectStore.prototype.get;
  const getting = vi.spyOn(IDBObjectStore.prototype, "get").mockImplementation(function (this: IDBObjectStore, slot) {
    const original = get.call(this, slot);
    if (typeof slot === "string" && slot.startsWith("mindpattern.measureCadence.")) admitted.push(slot);
    return original;
  });
  const read = cadenceService.readMeasureCadence, reads: ReturnType<typeof read>[] = [];
  const reading = vi.spyOn(cadenceService, "readMeasureCadence").mockImplementation((...args) => {
    const original = read(...args); reads.push(original); return original;
  });
  let root: Awaited<ReturnType<typeof render>> | undefined;
  try {
    server([]); root = await ready();
    await act(async () => { await Promise.all(reads); });
    expect(vault.isUnlocked()).toBe(true); expect(vault.ownerUserId()).toBeNull();
    expect(textOf(root)).toContain(t("common.sessionLocked"));
    expect(admitted, "A refused view must identify an account before admitting account-local preference reads").toEqual([]);
  } finally {
    try { await act(async () => { await Promise.all(reads); if (root) root.unmount(); }); }
    finally { reading.mockRestore(); getting.mockRestore(); }
  }
});

it.each([
  { measure: "phq2", score: -1 }, { measure: "phq2", score: 7 }, { measure: "gad7", score: 22 },
  { v: 1, measure: "phq2", score: 1.5 }, { v: 1, measure: "gad7", score: 4.5 },
  { measure: "phq9", score: 28 }, { measure: "phq2", score: "3" }, { measure: "phq2", score: null },
  { measure: "unknown", score: 3 }, { measure: null, score: 3 },
])("does not render an authenticated invalid measurement %j", async payload => {
  server([await row("invalid", payload, "2026-09-30")]); const root = await ready();
  expect(root.root.findAll(n => n.props.role === "img")).toHaveLength(0);
  expect(textOf(root)).toContain(t("measures.historyIncomplete"));
  expect(textOf(root)).not.toContain(t("measures.emptyNote"));
});

it.each(["phq9", "gad7", "phq2"] as const)("answers %s through its native questionnaire controls and clears old status on instrument change", async kind => {
  const accepted: { id: string; payload: { measure: string; score: number } }[] = [];
  server([], async init => {
    const body = JSON.parse(String(init.body));
    const opened = await decrypt(key(), fromBase64(body.blob), buildAad("measure", OWNER, body.client_measure_id));
    accepted.push({ id: body.client_measure_id, payload: JSON.parse(new TextDecoder().decode(opened)) });
    return jsonResponse({ id: "saved" }, { status: 201 });
  });
  const root = await ready(); await press(root, kind === "phq9" ? "PHQ-9" : kind === "gad7" ? "GAD-7" : "PHQ-2");
  const count = kind === "phq9" ? 9 : kind === "gad7" ? 7 : 2;
  for (let i = 0; i < count; i++) await pick(root, i, i % 4);
  expect(publicSurface(root.toJSON())).toMatchSnapshot();
  await press(root, "Save measure"); await settle(15, 4);
  expect(accepted).toHaveLength(1); expect(accepted[0]!.payload.measure).toBe(kind);
  expect(accepted[0]!.payload.score).toBe(Array.from({ length: count }, (_, i) => i % 4).reduce((a, b) => a + b, 0));
  expect(await loadPendingMeasure(key(), OWNER)).toBeNull();
  expect(textOf(root)).toContain(t("measures.savedNote"));
  await press(root, kind === "phq2" ? "PHQ-9" : "PHQ-2");
  expect(textOf(root)).not.toContain(t("measures.savedNote"));
});

it("changing only one answer after an offline attempt mints a fresh id; an unchanged retry reuses it", async () => {
  const attempts: string[] = [];
  server([], init => { attempts.push(JSON.parse(String(init.body)).client_measure_id); return Promise.reject(new TypeError("offline")); });
  const root = await ready(); await press(root, "PHQ-2"); await pick(root, 0, 1); await pick(root, 1, 3);
  await press(root, "Save measure"); await settle(15, 4);
  const first = await loadPendingMeasure(key(), OWNER); expect(first!.picks).toEqual([1, 3]);
  await press(root, "Save measure"); await settle(15, 4);
  expect(attempts[1]).toBe(attempts[0]);
  await pick(root, 1, 2); await press(root, "Save measure"); await settle(15, 4);
  expect(attempts[2]).not.toBe(attempts[0]);
  expect((await loadPendingMeasure(key(), OWNER))!.picks).toEqual([1, 2]);
  // Public same-owner route retirement with explicitly controlled slow service completion.
  // The helper's actual result is retained; the delivery Promise is deliberately separate.
  await act(async () => { root.unmount(); });
  for (const boundary of ["permit", "post-success", "clear-success", "post-conflict", "clear-conflict"] as const) {
    resetTestState(); setKvBackendForTests(memoryKvBackend()); installSession(OWNER);
    vault.unlock({ authKey: key(), dataKey: key() }, OWNER);
    const retained = { kind: "phq2" as const, clientMeasureId: `current-acknowledged-${boundary}`, picks: [2, 3], date: "2026-10-05" };
    const conflict = boundary === "post-conflict" || boundary === "clear-conflict";
    let release!: () => void, reached = false, armed = true, retired = false;
    const deliveryGate = new Promise<void>(resolve => { release = resolve; });
    type Owned = { label: string; promise: Promise<unknown>; allowed?: (reason: unknown) => boolean };
    const owned: Owned[] = [], restorers: Array<() => void> = [];
    const originalLoad = pendingService.loadPendingMeasure;
    let routed: Awaited<ReturnType<typeof render>> | undefined;
    const native = globalThis.crypto;
    const own = <T,>(label: string, promise: Promise<T>, allowed?: (reason: unknown) => boolean): Promise<T> => {
      owned.push({ label, promise, ...(allowed ? { allowed } : {}) }); void promise.catch(() => undefined); return promise;
    };
    const delayActualResult = <T,>(label: string, original: Promise<T>): Promise<T> => own(`controlled delivery: ${label}`, (async () => {
      const actual = await original; reached = true; await deliveryGate; return actual;
    })());
    const drain = async (): Promise<void> => {
      release(); let count = -1; let failed = false; let failure: unknown;
      while (count !== owned.length) {
        count = owned.length; const snapshot = [...owned];
        const results = await Promise.allSettled(snapshot.map(row => row.promise));
        results.forEach((result, index) => { if (result.status === "rejected" && !snapshot[index]!.allowed?.(result.reason)) { if (!failed) failure = result.reason; failed = true; } });
        await act(async () => { await Promise.resolve(); });
      }
      if (failed) throw failure;
    };
    try {
    const subtle = new Proxy(native.subtle, { get(target, property) {
      const value = Reflect.get(target, property, target);
      if (typeof value !== "function") return value;
      return (...args: unknown[]) => {
        const result = value.apply(target, args);
        if (result && typeof result.then === "function") own(`native ${String(property)}`, result);
        return result;
      };
    } });
    vi.stubGlobal("crypto", new Proxy(native, { get(target, property) {
      if (property === "subtle") return subtle;
      const value = Reflect.get(target, property, target); return typeof value === "function" ? value.bind(target) : value;
    } }));
    const capture = kv.captureWritePermit.bind(kv);
    const captureSpy = vi.spyOn(kv, "captureWritePermit").mockImplementation((...args) => {
      const original = own("actual captureWritePermit", capture(...args));
      if (armed && boundary === "permit") { armed = false; return delayActualResult("captureWritePermit", original); }
      return original;
    }); restorers.push(() => captureSpy.mockRestore());
    const get = kv.getItem.bind(kv), set = kv.setItem.bind(kv), remove = kv.removeItem.bind(kv);
    const getSpy = vi.spyOn(kv, "getItem").mockImplementation((...args) => own("actual kv.getItem", get(...args)));
    const setSpy = vi.spyOn(kv, "setItem").mockImplementation((...args) => own("actual kv.setItem", set(...args)));
    const removeSpy = vi.spyOn(kv, "removeItem").mockImplementation((...args) => own("actual kv.removeItem", remove(...args)));
    restorers.push(() => getSpy.mockRestore(), () => setSpy.mockRestore(), () => removeSpy.mockRestore());
    const clear = pendingService.clearPendingMeasure;
    const clearSpy = vi.spyOn(pendingService, "clearPendingMeasure").mockImplementation((...args) => {
      const original = own("actual clearPendingMeasure", clear(...args));
      if (armed && (boundary === "clear-success" || boundary === "clear-conflict")) { armed = false; return delayActualResult("clearPendingMeasure", original); }
      return original;
    }); restorers.push(() => clearSpy.mockRestore());
    const create = api.createMeasure, list = api.listMeasuresPage;
    const createSpy = vi.spyOn(api, "createMeasure").mockImplementation((...args) => own("actual api.createMeasure", create(...args), reason => conflict && reason instanceof ApiError && reason.status === 409));
    const listSpy = vi.spyOn(api, "listMeasuresPage").mockImplementation((...args) => own("actual api.listMeasuresPage", list(...args)));
    restorers.push(() => createSpy.mockRestore(), () => listSpy.mockRestore());
    const retiredHistoryWires: Array<{ method: string; path: string; authorization: string }> = [];
    stubFetch((url, init) => {
      const path = new URL(url).pathname;
      if (!path.endsWith("/measures")) return jsonResponse({}, { status: 404 });
      const authorization = String((init.headers as Record<string, string>).Authorization ?? "");
      if (!authorization.startsWith("Bearer ")) throw new Error("SetupError: questionnaire fixture requires an authenticated API request");
      if (init.method !== "POST") {
        if (retired) retiredHistoryWires.push({ method: "GET", path, authorization });
        return jsonResponse([], { headers: { "X-Measures-Revision": "8" } });
      }
      const body = JSON.parse(String(init.body)) as { client_measure_id: string; blob: string };
      if (body.client_measure_id === retained.clientMeasureId) throw new Error("SetupError: the current acknowledged record is verified before any remount retry");
      const response = () => conflict ? jsonResponse({ detail: "measure already exists", code: "conflict" }, { status: 409 }) : jsonResponse({ id: "accepted-old-questionnaire" }, { status: 201 });
      if (boundary === "post-success" || boundary === "post-conflict") {
        reached = true; return own("controlled HTTP response delivery", deliveryGate.then(response));
      }
      return response();
    });
    function SameOwnerRoutes(): React.JSX.Element {
      const [show, setShow] = useState(true);
      return <><button onClick={show ? () => setShow(false) : undefined} disabled={!show}>Leave questionnaire</button><button onClick={!show ? () => setShow(true) : undefined} disabled={show}>Open questionnaire</button>{show ? <MeasuresView onCrisis={() => undefined} /> : <p>Current account home</p>}</>;
    }
      routed = await render(<SameOwnerRoutes />); await settle(15, 3);
      expect(textOf(routed)).toContain(t("measures.emptyNote"));
      await press(routed, "PHQ-2"); await pick(routed, 0, 1); await pick(routed, 1, 2);
      await press(routed, "Save measure");
      try { await vi.waitFor(() => { if (!reached) throw new Error("controlled original service result has not reached its boundary"); }, { timeout: 10_000 }); }
      catch (cause) { throw new Error(`SetupError: genuine ${boundary} completion was not observed`, { cause }); }
      await press(routed, "Leave questionnaire"); retired = true;
      if (!textOf(routed).includes("Current account home")) throw new Error("SetupError: the enabled public route did not retire its questionnaire");
      // A separate current service acknowledges a distinct real encrypted snapshot.
      await pendingService.savePendingMeasure(key(), OWNER, retained);
      expect(await originalLoad(key(), OWNER)).toEqual(retained);
      release(); await drain();
      if (boundary === "clear-success" || boundary === "clear-conflict") {
        expect(retiredHistoryWires, "A retired questionnaire cannot start another authenticated history request after its acknowledged pending clear").toEqual([]);
      } else {
        expect(await originalLoad(key(), OWNER), "A retired questionnaire cannot overwrite or clear the newer acknowledged encrypted pending questionnaire").toEqual(retained);
      }
    } finally {
      release();
      try { if (routed) await act(async () => { routed!.unmount(); }); await drain(); }
      finally { restorers.reverse().forEach(restore => restore()); vi.stubGlobal("crypto", native); }
    }
  }
});

it("switching instruments after an offline attempt sends the current instrument and its current picks", async () => {
  const attempts: { id: string; payload: Record<string, unknown> }[] = [];
  server([], async init => {
    const body = JSON.parse(String(init.body)); const plain = await decrypt(key(), fromBase64(body.blob), buildAad("measure", OWNER, body.client_measure_id));
    attempts.push({ id: body.client_measure_id, payload: JSON.parse(new TextDecoder().decode(plain)) });
    throw new TypeError("offline");
  });
  const root = await ready(); await press(root, "PHQ-2"); await pick(root, 0, 1); await pick(root, 1, 3);
  await press(root, "Save measure"); await settle(15, 4);
  await press(root, "GAD-7"); for (let i = 0; i < 7; i++) await pick(root, i, 2);
  await press(root, "Save measure"); await settle(15, 4);
  expect(attempts[1]!.id).not.toBe(attempts[0]!.id);
  expect(attempts[1]!.payload).toMatchObject({ measure: "gad7", score: 14 });
  // The native DOM observer measures an actual committed instrument change,
  // before its passive reset's separate state update commits. It clicks only
  // the current enabled Save control; C's authored incomplete error stays the oracle.
  await act(async () => { root.unmount(); });
  {
    const { createRequire } = await import("node:module");
    const { JSDOM } = createRequire(import.meta.url)("jsdom") as {
      JSDOM: new (html: string, options: { url: string }) => { window: Window & typeof globalThis & { close: () => void } };
    };
    const { webcrypto } = await import("node:crypto");
    for (const mode of ["length", "kind"] as const) {
      const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "http://localhost:5173" });
      // Reuse the same declared Web Locks emulator installed by browserSetup,
      // as in the measured jsdom-environment probe. No capability fault is injected.
      if (globalThis.navigator?.locks) Object.defineProperty(dom.window.navigator, "locks", { configurable: true, value: globalThis.navigator.locks });
      let domRoot: import("react-dom/client").Root | undefined;
      let observer: MutationObserver | undefined;
      let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
      const ownedFetches: Promise<Response>[] = [], offlineErrors = new Set<unknown>();
      try {
        vi.stubGlobal("window", dom.window); vi.stubGlobal("document", dom.window.document);
        vi.stubGlobal("navigator", dom.window.navigator); vi.stubGlobal("crypto", webcrypto);
        resetTestState();
        const owner = "native-dom-measure-window"; installSession(owner);
        const dataKey = new Uint8Array(new ArrayBuffer(32)).fill(31);
        vault.unlock({ authKey: new Uint8Array(new ArrayBuffer(32)).fill(19), dataKey }, owner);
        const pending = { kind: "phq2" as const, clientMeasureId: "controlled-existing-phq2-" + mode, picks: [1, 1], date: "2026-10-05" };
        await savePendingMeasure(dataKey, owner, pending);
        if ((await loadPendingMeasure(dataKey, owner))?.clientMeasureId !== pending.clientMeasureId) throw new Error("SetupError: native encrypted pending round trip");
        const posts: Array<{ id: string; date: string; payload: unknown }> = []; let inFetch = 0;
        stubFetch((url, init) => {
          const original = (async (): Promise<Response> => {
            const pathname = new URL(url).pathname;
            if (pathname.endsWith("/measures") && init.method === "POST") {
              inFetch++;
              try {
                const body = JSON.parse(String(init.body));
                const plain = await decrypt(dataKey, fromBase64(body.blob), buildAad("measure", owner, body.client_measure_id));
                try { posts.push({ id: body.client_measure_id, date: body.measure_date, payload: JSON.parse(new TextDecoder().decode(plain)) }); }
                finally { plain.fill(0); }
              } finally { inFetch--; }
              const offline = new TypeError("Controlled native offline submit"); offlineErrors.add(offline); throw offline;
            }
            if (pathname.endsWith("/measures") && (init.method === undefined || init.method === "GET")) return jsonResponse([], { headers: { "X-Measures-Revision": "1" } });
            throw new Error("SetupError: unexpected controlled request " + String(init.method) + " " + pathname);
          })();
          ownedFetches.push(original); void original.catch(() => undefined); return original;
        });
        const { createRoot } = await import("react-dom/client");
        const container = document.createElement("div"); document.body.append(container); domRoot = createRoot(container);
        const button = (label: string) => [...container.querySelectorAll("button")].find(n => n.textContent === label);
        const active = () => container.querySelector('[role="radio"][aria-checked="true"]')?.textContent;
        const progress = () => container.querySelector('[role="progressbar"]')?.getAttribute("aria-label") ?? "";
        const until = async (label: string, condition: () => boolean): Promise<void> => {
          const deadline = performance.now() + 8000; // Date alone is frozen by this owning file.
          while (!condition()) {
            if (performance.now() > deadline) throw new Error("SetupError: timeout waiting for " + label);
            await act(async () => { await new Promise<void>(resolve => setTimeout(resolve, 5)); });
          }
        };
        await act(async () => domRoot!.render(<MeasuresView onCrisis={() => { throw new Error("SetupError: no PHQ-9 safety endorsement in this schedule"); }} />));
        await until("original restored encrypted offline questionnaire", () => posts.length === 1 && inFetch === 0 && active() === "PHQ-2" && button(t("measures.save")) !== undefined && !button(t("measures.save"))!.disabled && container.textContent!.includes(t("measures.pendingOfflineNote")));
        expect(posts[0]!.id).toBe(pending.clientMeasureId); expect(posts[0]!.payload).toMatchObject({ measure: "phq2", score: 2 });
        if (mode === "length") {
          await act(async () => button("PHQ-9")!.click());
          await until("settled nine empty answers", () => active() === "PHQ-9" && progress().includes("0 of 9"));
          for (let i = 0; i < 9; i++) {
            const picks = [...container.querySelectorAll("button")].filter(n => n.textContent === t("measures.option1"));
            if (picks.length !== 9) throw new Error("SetupError: nine public answer chips absent");
            await act(async () => picks[i]!.click());
          }
          if (!progress().includes("9 of 9")) throw new Error("SetupError: nine current public answer values absent");
        }
        const nextLabel = mode === "length" ? "PHQ-2" : "GAD-7", expectedProgress = mode === "length" ? "9 of 2" : "2 of 7";
        const snapshots: Array<{ active: string | null | undefined; progress: string; saveEnabled: boolean; clicked: boolean }> = [];
        let clicked = false, resolveObserved!: () => void;
        const observed = new Promise<void>(resolve => { resolveObserved = resolve; });
        observer = new dom.window.MutationObserver(() => {
          if (active() !== nextLabel) return;
          const save = button(t("measures.save")); const snapshot = { active: active(), progress: progress(), saveEnabled: !!save && !save.disabled, clicked: false }; snapshots.push(snapshot);
          if (!clicked && snapshot.progress.includes(expectedProgress) && snapshot.saveEnabled) {
            clicked = true; snapshot.clicked = true; observer!.disconnect(); save!.click(); resolveObserved();
          }
        });
        observer.observe(container, { subtree: true, childList: true, attributes: true, characterData: true });
        // The critical two native clicks deliberately run outside act's all-work
        // drain. Its diagnostic warnings are retained, with no global waiver.
        if (!button(nextLabel) || button(nextLabel)!.disabled) throw new Error("SetupError: current enabled segmented control absent");
        button(nextLabel)!.click();
        await Promise.race([observed, new Promise<void>(resolve => { deadlineTimer = setTimeout(resolve, 1500); })]);
        observer.disconnect(); if (deadlineTimer) clearTimeout(deadlineTimer);
        if (clicked) await until("public controlled save attempt settles", () => inFetch === 0 && !!button(t("measures.save")) && !button(t("measures.save"))!.disabled && (posts.length > 1 || container.querySelector('[role="alert"]') !== null));
        const retained = await loadPendingMeasure(dataKey, owner);
        console.log("MEASURES_PUBLIC_WINDOW " + JSON.stringify({ mode, nextLabel, expectedProgress, clicked, snapshots, initialPosts: 1, posts, error: [...container.querySelectorAll('[role="alert"]')].map(n => n.textContent), pending: retained, finalProgress: progress() }));
        expect(clicked, "The native DOM observer must actually witness the committed stale-answer window").toBe(true);
        expect(posts, "The current questionnaire refuses incomplete new-instrument answers instead of reusing an old pending record").toHaveLength(1);
        expect(container.textContent).toContain(t("measures.incomplete"));
        expect(retained?.clientMeasureId).toBe(pending.clientMeasureId);
      } finally {
        observer?.disconnect(); if (deadlineTimer) clearTimeout(deadlineTimer);
        try {
          if (domRoot) await act(async () => domRoot!.unmount());
          let count = -1;
          while (count !== ownedFetches.length) {
            count = ownedFetches.length;
            for (const result of await Promise.allSettled([...ownedFetches])) if (result.status === "rejected" && !offlineErrors.has(result.reason)) throw result.reason;
          }
        } finally { dom.window.close(); vi.unstubAllGlobals(); resetTestState(); }
      }
    }
  }
});

it.each([false, true])("offline PHQ-9 item nine support is honest for endorsement=%s and resets on instrument switch", async endorsed => {
  server([], () => Promise.reject(new TypeError("offline"))); const crisis = vi.fn(); const root = await ready(crisis);
  for (let i = 0; i < 9; i++) await pick(root, i, i === 8 && endorsed ? 1 : 0);
  await press(root, "Save measure"); await settle(15, 4);
  expect(textOf(root).includes(t("measures.item9Title"))).toBe(endorsed);
  if (endorsed) { await press(root, "Get support"); expect(crisis).toHaveBeenCalledTimes(1); }
  expect(publicSurface(root.toJSON())).toMatchSnapshot();
  await press(root, "PHQ-2"); expect(textOf(root)).not.toContain(t("measures.item9Title"));
});

it.each([0, 1])("restores PHQ-9 support for item nine=%i after a lost committed receipt", async item9 => {
  const committed: { id: string; client_measure_id: string; blob: string; measure_date: string }[] = [];
  const attemptedIds: string[] = [];
  let loseReceipt: (() => void) | undefined;
  server(committed, init => {
    const body = JSON.parse(String(init.body)) as Omit<(typeof committed)[number], "id">;
    attemptedIds.push(body.client_measure_id);
    if (committed.length > 0) return jsonResponse({ code: "conflict" }, { status: 409 });
    committed.push({ id: "committed-phq9", ...body });
    return new Promise<Response>((_resolve, reject) => {
      loseReceipt = () => reject(new TypeError("receipt lost"));
    });
  });

  const first = await ready();
  try {
    for (let index = 0; index < 9; index++) await pick(first, index, index === 8 ? item9 : 0);
    await press(first, "Save measure");
    await vi.waitFor(() => expect(committed).toHaveLength(1));
    expect(textOf(first)).not.toContain(t("measures.item9Title"));
  } finally {
    await act(async () => {
      first.unmount();
      loseReceipt?.();
    });
  }

  const clientId = committed[0]!.client_measure_id;
  expect((await loadPendingMeasure(key(), OWNER))?.clientMeasureId).toBe(clientId);
  const crisis = vi.fn();
  const reopened = await ready(crisis);
  await vi.waitFor(() => expect(textOf(reopened)).toContain(t("measures.alreadyToday")));
  expect(attemptedIds).toEqual([clientId, clientId]);
  expect(committed).toHaveLength(1);
  expect(await loadPendingMeasure(key(), OWNER)).toBeNull();
  expect(textOf(reopened).includes(t("measures.item9Title"))).toBe(item9 > 0);
  if (item9 > 0) {
    await press(reopened, t("measures.getSupport"));
    expect(crisis).toHaveBeenCalledOnce();
  }
});

it("restores a GAD-7 pending questionnaire once, keeps every answer, and reports a server failure honestly", async () => {
  await savePendingMeasure(key(), OWNER, { kind: "gad7", picks: [3, 2, 1, 0, 3, 2, 1], clientMeasureId: "pending-gad7", date: "2026-09-30" });
  const attempts: string[] = [];
  server([], init => { attempts.push(JSON.parse(String(init.body)).client_measure_id); return jsonResponse({ detail: "private" }, { status: 500 }); });
  const root = await ready(); await settle(15, 3);
  const selectedInstrument = root.root.findAllByType("button").filter(node => node.props.role === "radio" && node.props["aria-checked"] === true);
  expect(selectedInstrument.map(textOfNode)).toEqual(["GAD-7"]);
  expect(attempts).toEqual(["pending-gad7"]);
  expect(textOf(root)).toContain(t("errors.serverError"));
  expect(publicSurface(root.toJSON())).toMatchSnapshot();
  expect((await loadPendingMeasure(key(), OWNER))!.picks).toEqual([3, 2, 1, 0, 3, 2, 1]);
});

it("an opted-in reminder uses the latest completed date and its dismissal survives a remount", async () => {
  await writeMeasureCadence(OWNER, { enabled: true, intervalWeeks: 2, snoozedUntil: null });
  server([await row("older", { measure: "phq2", score: 4 }, "2026-08-01T00:00:00Z"), await row("newer", { measure: "phq9", score: 4 }, "2026-09-01T00:00:00Z")]);
  const root = await ready(); expect(textOf(root)).toContain(t("measures.cadenceTitle"));
  await press(root, "Not now"); await settle(15, 3);
  expect(textOf(root)).not.toContain(t("measures.cadenceTitle"));
  expect((await readMeasureCadence(OWNER)).snoozedUntil).toBe("2026-10-08");
  await act(async () => { root.unmount(); }); const next = await ready();
  expect(textOf(next)).not.toContain(t("measures.cadenceTitle"));
});

it("keeps a displayed check-in reminder from dismissing a replacement account's reminder", async () => {
  const replacement = "measures-cadence-replacement";
  const originalCadence = { enabled: true, intervalWeeks: 2, snoozedUntil: null } as const;
  const replacementCadence = { enabled: true, intervalWeeks: 8, snoozedUntil: null } as const;
  await writeMeasureCadence(OWNER, originalCadence);
  await writeMeasureCadence(replacement, replacementCadence);
  server([]);
  const root = await ready();
  expect(textOf(root)).toContain(t("measures.cadenceTitle"));

  clearSession();
  installSession(replacement);
  vault.unlock({ authKey: key(), dataKey: key() }, replacement);
  await press(root, t("common.notNow"));
  await settle(15, 3);

  expect(await readMeasureCadence(OWNER)).toEqual(originalCadence);
  expect(await readMeasureCadence(replacement)).toEqual(replacementCadence);
});

it.each(["same-day", "newer-first", "newer-last"] as const)("uses authenticated completion dates with an unreadable %s row", async (ordering) => {
  await writeMeasureCadence(OWNER, { enabled: true, intervalWeeks: 2, snoozedUntil: null });
  const completed = "2026-09-01";
  const records = [
    await row("unsupported-recent", { measure: "unsupported", score: 4 }, ordering === "same-day" ? completed : "2026-10-04"),
    await row("completed", { measure: "phq2", score: 4 }, completed),
    await row("unsupported-earlier", { measure: "unsupported", score: 3 }, "2026-08-01"),
  ];
  server(ordering === "newer-last" ? records.reverse() : records);
  const root = await ready();
  const banner = textOf(root).includes(t("measures.cadenceTitle"));
  expect(banner).toBe(ordering === "same-day");
});

it("shows a check-in again in the same mounted view after its local snooze expires", async () => {
  await writeMeasureCadence(OWNER, { enabled: true, intervalWeeks: 2, snoozedUntil: null });
  server([]);
  const root = await ready();
  expect(textOf(root)).toContain(t("measures.cadenceTitle"));
  await press(root, t("common.notNow"));
  await settle(15, 3);
  expect(textOf(root)).not.toContain(t("measures.cadenceTitle"));

  vi.setSystemTime(new Date("2026-10-09T12:00:00Z"));
  await press(root, "PHQ-2");
  expect(textOf(root)).toContain(t("measures.cadenceTitle"));
});

it("does not show an old reminder when its local preference read finishes after session replacement", async () => {
  await writeMeasureCadence(OWNER, { enabled: true, intervalWeeks: 2, snoozedUntil: null });
  const read = kv.getItem.bind(kv);
  let release!: () => void;
  const pending = new Promise<void>((resolve) => { release = resolve; });
  let requested = false;
  const holding = vi.spyOn(kv, "getItem").mockImplementation(async (slot) => {
    const value = await read(slot);
    if (slot === `mindpattern.measureCadence.${OWNER}`) { requested = true; await pending; }
    return value;
  });
  server([]);
  const root = await ready();
  try {
    expect(requested).toBe(true);
    expect(textOf(root)).not.toContain(t("measures.cadenceTitle"));
    clearSession();
    installSession("replacement-cadence-reader");
    vault.unlock({ authKey: key(), dataKey: key() }, "replacement-cadence-reader");
  } finally {
    release();
    await settle(15, 3);
    holding.mockRestore();
  }
  expect(textOf(root)).not.toContain(t("measures.cadenceTitle"));
});

it("ends the measures loading state when the browser vault is still unlocked after session clearance", async () => {
  clearSession();
  const transport = stubFetch(() => jsonResponse([]));
  const root = await ready();
  expect(textOf(root)).toContain(t("measures.loadOffline"));
  expect(transport).not.toHaveBeenCalled();
});

it.each(["nonempty-terminal", "empty-terminal"])("the 21st %s page proves the public history walk bound without an infinite fixture", async terminal => {
  let pages = 0;
  stubFetch(url => {
    const u = new URL(url);
    if (!u.pathname.endsWith("/measures")) return jsonResponse({}, { status: 404 });
    pages++;
    if (pages > 1 && u.searchParams.get("expected_revision") !== "9") return jsonResponse({ detail: "snapshot changed" }, { status: 409 });
    const offset = Number(u.searchParams.get("offset") ?? 0);
    const data = pages === 21 && terminal === "empty-terminal" ? [] : [{ id: `r-${pages}`, client_measure_id: `m-${pages}`, blob: "AA==", measure_date: "2026-09-01" }];
    return jsonResponse(data, { headers: { "X-Measures-Revision": "9", ...(pages < 21 ? { "X-Next-Offset": String(offset + 1) } : {}) } });
  });
  const root = await ready(); await settle(10, 4);
  expect(pages).toBe(21);
  expect(textOf(root).includes(t("measures.walkLimit"))).toBe(terminal === "nonempty-terminal");
  expect(textOf(root)).not.toContain(t("common.loading"));
});

it("native cryptography retains no owned save plaintext or copied data key after a completed questionnaire", async () => {
  const native = globalThis.crypto, ownedPlaintexts: Uint8Array[] = [], submittedKeys: Uint8Array[] = [];
  const subtle = new Proxy(native.subtle, { get(target, property) {
    if (property === "encrypt") return async (...args: Parameters<SubtleCrypto["encrypt"]>) => {
      const data = args[2]; if (ArrayBuffer.isView(data)) ownedPlaintexts.push(data as Uint8Array);
      return target.encrypt(...args);
    };
    if (property === "importKey") return (...args: unknown[]) => {
      if (args[0] === "raw" && args[1] instanceof Uint8Array && (args[2] === "AES-GCM" || (args[2] as { name?: string })?.name === "AES-GCM")) submittedKeys.push(args[1]);
      return (target.importKey as (...args: unknown[]) => Promise<CryptoKey>).apply(target, args);
    };
    const value = Reflect.get(target, property, target); return typeof value === "function" ? value.bind(target) : value;
  } });
  vi.stubGlobal("crypto", new Proxy(native, { get(target, property) { return property === "subtle" ? subtle : typeof Reflect.get(target, property, target) === "function" ? Reflect.get(target, property, target).bind(target) : Reflect.get(target, property, target); } }));
  server([]); const root = await ready(); await press(root, "PHQ-2"); await pick(root, 0, 1); await pick(root, 1, 2);
  await press(root, "Save measure"); await settle(15, 4);
  expect(textOf(root)).toContain(t("measures.savedNote"));
  expect(ownedPlaintexts.length).toBeGreaterThanOrEqual(2);
  expect(ownedPlaintexts.every(bytes => bytes.every(byte => byte === 0))).toBe(true);
  expect(submittedKeys.length).toBeGreaterThanOrEqual(2);
  expect(submittedKeys.every(bytes => bytes.every(byte => byte === 0))).toBe(true);
  expect(vault.get().dataKey).toEqual(key());
});

it("an authenticated history row is rendered while its native decrypted temporary buffer is erased", async () => {
  const encrypted = await row("native-custody", { measure: "phq2", score: 4 }, "2026-09-30");
  const native = globalThis.crypto, decrypted: ArrayBuffer[] = [];
  const subtle = new Proxy(native.subtle, { get(target, property) {
    if (property === "decrypt") return async (...args: Parameters<SubtleCrypto["decrypt"]>) => { const plain = await target.decrypt(...args); decrypted.push(plain); return plain; };
    const value = Reflect.get(target, property, target); return typeof value === "function" ? value.bind(target) : value;
  } });
  vi.stubGlobal("crypto", new Proxy(native, { get(target, property) { return property === "subtle" ? subtle : typeof Reflect.get(target, property, target) === "function" ? Reflect.get(target, property, target).bind(target) : Reflect.get(target, property, target); } }));
  server([encrypted]); const root = await ready();
  expect(root.root.findAll(n => n.props.role === "img")).toHaveLength(1);
  expect(decrypted).toHaveLength(1);
  expect(new Uint8Array(decrypted[0]!).every(byte => byte === 0)).toBe(true);
  expect(vault.get().dataKey).toEqual(key());
});

it("quantitative chart ranges preserve nonzero lower and nonmaximal upper scores", async () => {
  server([await row("range-a", { measure: "phq9", score: 3 }, "2026-09-01"), await row("range-b", { measure: "phq9", score: 20 }, "2026-09-02")]);
  const root = await ready();
  expect(root.root.findAll(n => n.props.role === "img")[0]!.props["aria-label"]).toBe(t("measures.trendA11yWithValue", { count: 2, first: "2026-09-01", last: "2026-09-02", low: 11, high: 74, latest: 20, max: 27 }));
  expect(publicSurface(root.toJSON())).toMatchSnapshot();
});

it("partial answer progress remains quantitative while an in-flight save disables resubmission", async () => {
  let finish!: (response: Response) => void;
  server([], () => new Promise(resolve => { finish = resolve; }));
  const root = await ready(); await pick(root, 0, 1); await pick(root, 1, 2);
  expect(publicSurface(root.toJSON())).toMatchSnapshot("partial questionnaire");
  for (let i = 2; i < 9; i++) await pick(root, i, 0);
  await press(root, "Save measure"); await settle(10, 3);
  try {
    const saving = root.root.findAllByType("button").find(n => textOfNode(n) === t("entry.saving"));
    expect(saving).toBeDefined(); expect(saving!.props.disabled).toBe(true);
    expect(publicSurface(root.toJSON())).toMatchSnapshot("busy questionnaire");
  } finally { finish(jsonResponse({ id: "saved" }, { status: 201 })); await settle(15, 3); }
});

it("two completed questionnaires use independent server idempotency records", async () => {
  // These are genuine distinct random draws whose base64 starts with '+'.
  // Sanitizing their opaque ids must retain enough entropy to keep the two
  // accepted questionnaires independent, including this allowed RNG output.
  const native = globalThis.crypto;
  vi.stubGlobal("crypto", new Proxy(native, { get(target, property) {
    if (property === "getRandomValues") return <T extends ArrayBufferView>(array: T): T => {
      const result = target.getRandomValues(array); if (array instanceof Uint8Array && array.length > 1) { array[0] = 0xf8; array[1] = array[1]! & 15; } return result;
    };
    const value = Reflect.get(target, property, target); return typeof value === "function" ? value.bind(target) : value;
  } }));
  const accepted = new Map<string, number>();
  server([], async init => {
    const body = JSON.parse(String(init.body));
    const plain = await decrypt(key(), fromBase64(body.blob), buildAad("measure", OWNER, body.client_measure_id));
    const payload = JSON.parse(new TextDecoder().decode(plain));
    if (accepted.has(body.client_measure_id)) return jsonResponse({ detail: "measure already exists", code: "conflict" }, { status: 409 });
    accepted.set(body.client_measure_id, payload.score); return jsonResponse({ id: `saved-${accepted.size}` }, { status: 201 });
  });
  const root = await ready(); await press(root, "PHQ-2"); await pick(root, 0, 1); await pick(root, 1, 2);
  await press(root, "Save measure"); await settle(15, 4);
  await pick(root, 1, 3); await press(root, "Save measure"); await settle(15, 4);
  expect([...accepted.values()]).toEqual([3, 4]);
  expect(textOf(root)).toContain(t("measures.savedNote"));
  expect(textOf(root)).not.toContain(t("measures.alreadyToday"));
});

it("a completed PHQ-9 with an unendorsed safety item does not invent a support status", async () => {
  server([]); const root = await ready(); for (let i = 0; i < 9; i++) await pick(root, i, 0);
  await press(root, "Save measure"); await settle(15, 4);
  expect(textOf(root)).toContain(t("measures.savedNote"));
  expect(textOf(root)).not.toContain(t("measures.item9Title"));
});

it.each(["locked", "unowned"])("a %s live questionnaire refuses saving and reports the declared lock status", async mode => {
  let posted = false; server([], () => { posted = true; return jsonResponse({ id: "saved" }, { status: 201 }); });
  const root = await ready(); await press(root, "PHQ-2"); await pick(root, 0, 1); await pick(root, 1, 2);
  if (mode === "locked") vault.lock(); else vault.unlock({ authKey: key(), dataKey: key() });
  await press(root, "Save measure"); await settle(15, 3);
  expect(posted).toBe(false); expect(textOf(root)).toContain(t("common.sessionLocked"));
});

it("an unowned unlocked vault cannot restore or send a saved questionnaire", async () => {
  vault.unlock({ authKey: key(), dataKey: key() }); let requested = false;
  stubFetch(() => { requested = true; return jsonResponse([], { headers: { "X-Measures-Revision": "1" } }); });
  const root = await ready();
  expect(requested).toBe(false); expect(textOf(root)).toContain(t("common.sessionLocked"));
});

it.each([false, true])("a native history transport failure reports honest offline or locked status (locked=%s)", async locked => {
  stubFetch(() => { if (locked) vault.lock(); throw new TypeError("connection interrupted"); });
  const root = await ready();
  expect(textOf(root)).toContain(t(locked ? "common.sessionLocked" : "measures.loadOffline"));
  expect(textOf(root)).not.toContain(t("common.loading"));
});

it("a lock during native row decryption retains only the completed rows, sorted chronologically, with the locked explanation", async () => {
  const rows = [await row("newer", { measure: "phq2", score: 4 }, "2026-09-30"), await row("older", { measure: "phq2", score: 2 }, "2026-09-01"), await row("unread", { measure: "phq2", score: 3 }, "2026-09-20")];
  const native = globalThis.crypto; let finish!: () => void, reached = false, decrypts = 0;
  const pause = new Promise<void>(resolve => { finish = resolve; });
  const subtle = new Proxy(native.subtle, { get(target, property) {
    if (property === "decrypt") return async (...args: Parameters<SubtleCrypto["decrypt"]>) => {
      const plain = await target.decrypt(...args); if (++decrypts === 2) { reached = true; await pause; } return plain;
    };
    const value = Reflect.get(target, property, target); return typeof value === "function" ? value.bind(target) : value;
  } });
  vi.stubGlobal("crypto", new Proxy(native, { get(target, property) { return property === "subtle" ? subtle : typeof Reflect.get(target, property, target) === "function" ? Reflect.get(target, property, target).bind(target) : Reflect.get(target, property, target); } }));
  server(rows); const root = await ready();
  try { expect(reached).toBe(true); vault.lock(); }
  finally { finish(); await settle(15, 3); }
  expect(textOf(root)).toContain(t("common.sessionLocked"));
  const chart = root.root.findAll(n => n.props.role === "img")[0]; expect(chart).toBeDefined();
  expect(chart!.props["aria-label"]).toContain("2026-09-01 to 2026-09-30");
  expect(root.root.findAllByType("rect")).toHaveLength(2);
  expect(textOf(root)).not.toContain("2026-09-20");
});

it("does not publish a completed decryption from a replaced measure-history owner", async () => {
  const oldDate = "2026-08-19";
  server([await row("retired-owner", { measure: "phq2", score: 4 }, oldDate)]);
  const native = crypto.subtle.decrypt.bind(crypto.subtle);
  let release!: () => void;
  let decrypted!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const readyToReplace = new Promise<void>((resolve) => { decrypted = resolve; });
  const reading = vi.spyOn(crypto.subtle, "decrypt").mockImplementation(async (...args) => {
    const result = await native(...args);
    decrypted();
    await gate;
    return result;
  });
  const root = await render(<MeasuresView onCrisis={() => undefined} />);
  try {
    await readyToReplace;
    installSession("current-measures-owner");
    vault.unlock({ authKey: key(), dataKey: key() }, "current-measures-owner");
    await act(async () => release());
    await settle(8, 3);
    expect(root.root.findAll(n => n.props.role === "img" && String(n.props["aria-label"]).includes(oldDate))).toHaveLength(0);
  } finally {
    release();
    reading.mockRestore();
    await act(async () => root.unmount());
  }
});

it("a late decrypted initial history cannot overwrite the current history loaded after a successful save", async () => {
  const old = await row("old", { measure: "phq2", score: 1 }, "2026-09-01"), current = await row("current", { measure: "phq2", score: 5 }, "2026-09-30");
  const native = globalThis.crypto; let finish!: () => void, reached = false, decrypts = 0, reads = 0;
  const pause = new Promise<void>(resolve => { finish = resolve; });
  const subtle = new Proxy(native.subtle, { get(target, property) {
    if (property === "decrypt") return async (...args: Parameters<SubtleCrypto["decrypt"]>) => {
      const plain = await target.decrypt(...args); if (++decrypts === 1) { reached = true; await pause; } return plain;
    };
    const value = Reflect.get(target, property, target); return typeof value === "function" ? value.bind(target) : value;
  } });
  vi.stubGlobal("crypto", new Proxy(native, { get(target, property) { return property === "subtle" ? subtle : typeof Reflect.get(target, property, target) === "function" ? Reflect.get(target, property, target).bind(target) : Reflect.get(target, property, target); } }));
  stubFetch((_url, init) => init.method === "POST" ? jsonResponse({ id: "created" }, { status: 201 }) : jsonResponse([++reads === 1 ? old : current], { headers: { "X-Measures-Revision": String(reads) } }));
  const root = await ready();
  try {
    expect(reached).toBe(true); await press(root, "PHQ-2"); await pick(root, 0, 1); await pick(root, 1, 2);
    await press(root, "Save measure"); await settle(15, 4);
    expect(root.root.findAll(n => n.props.role === "img")[0]!.props["aria-label"]).toContain("2026-09-30");
  } finally { finish(); await settle(15, 3); }
  expect(root.root.findAll(n => n.props.role === "img")[0]!.props["aria-label"]).toContain("2026-09-30");
  expect(textOf(root)).not.toContain("2026-09-01");
});

it("a late initial history failure cannot clear the successfully refreshed current history", async () => {
  const current = await row("current", { measure: "phq2", score: 5 }, "2026-09-30");
  let finish!: (response: Response) => void, reads = 0;
  stubFetch((_url, init) => {
    if (init.method === "POST") return jsonResponse({ id: "created" }, { status: 201 });
    if (++reads === 1) return new Promise(resolve => { finish = resolve; });
    return jsonResponse([current], { headers: { "X-Measures-Revision": String(reads) } });
  });
  const root = await ready();
  try {
    await press(root, "PHQ-2"); await pick(root, 0, 1); await pick(root, 1, 2);
    await press(root, "Save measure"); await settle(15, 4);
    expect(root.root.findAll(n => n.props.role === "img")[0]!.props["aria-label"]).toContain("2026-09-30");
  } finally { finish(jsonResponse({ detail: "retired request failed" }, { status: 500 })); await settle(15, 3); }
  const chart = root.root.findAll(n => n.props.role === "img")[0]; expect(chart).toBeDefined();
  expect(chart!.props["aria-label"]).toContain("2026-09-30");
  expect(textOf(root)).not.toContain(t("errors.serverError"));
});

it.each(["load", "save"])("an unmapped native HTTP validation failure renders the authored %s fallback", async lane => {
  server([], () => jsonResponse({ detail: "private validation implementation" }, { status: 422 }));
  if (lane === "load") stubFetch(() => jsonResponse({ detail: "private validation implementation" }, { status: 422 }));
  const root = await ready();
  if (lane === "save") { await press(root, "PHQ-2"); await pick(root, 0, 1); await pick(root, 1, 2); await press(root, "Save measure"); await settle(15, 3); }
  expect(textOf(root)).toContain(t(lane === "load" ? "measures.loadFailed" : "measures.saveFailed"));
  expect(textOf(root)).not.toContain("private validation implementation");
});

it("human trends normalize ISO measure timestamps to their calendar dates", async () => {
  server([await row("timestamp-a", { measure: "phq2", score: 2 }, "2026-09-01T12:00:00Z"), await row("timestamp-b", { measure: "phq2", score: 4 }, "2026-09-30T12:00:00Z")]);
  const root = await ready();
  expect(root.root.findAll(n => n.props.role === "img")[0]!.props["aria-label"]).toContain("2026-09-01 to 2026-09-30");
  expect(publicSurface(root.toJSON())).not.toContain("T12:00:00Z");
});

it("a retired history continuation cannot consume the server read quota needed by the next current save", async () => {
  const current = await row("quota-current", { measure: "phq2", score: 4 }, "2026-09-30");
  let finish!: (response: Response) => void, reads = 0;
  stubFetch((url, init) => {
    if (init.method === "POST") return jsonResponse({ id: "created" }, { status: 201 });
    reads++;
    if (reads === 1) return new Promise(resolve => { finish = resolve; });
    // A server configured for three history reads per window. The first
    // pending walk, save refresh, and next save refresh fit that allowance.
    if (reads > 3) return jsonResponse({ detail: "read quota exceeded" }, { status: 429 });
    const offset = Number(new URL(url).searchParams.get("offset") ?? 0);
    return jsonResponse(offset === 0 ? [current] : [], { headers: { "X-Measures-Revision": offset === 0 ? "2" : "1" } });
  });
  const root = await ready();
  try {
    await press(root, "PHQ-2"); await pick(root, 0, 1); await pick(root, 1, 2);
    await press(root, "Save measure"); await settle(15, 4);
  } finally {
    finish(jsonResponse([{ id: "retired", client_measure_id: "old", blob: "AA==", measure_date: "2026-09-01" }], { headers: { "X-Measures-Revision": "1", "X-Next-Offset": "1" } }));
    await settle(15, 3);
  }
  await pick(root, 1, 3); await press(root, "Save measure"); await settle(15, 4);
  expect(textOf(root)).not.toContain(t("errors.rateLimited"));
  const chart = root.root.findAll(n => n.props.role === "img")[0]; expect(chart).toBeDefined();
  expect(chart!.props["aria-label"]).toContain("2026-09-30");
});

it("an admitted reminder dismissal after vault retirement cannot leave an ownerless native IndexedDB preference", async () => {
  setKvBackendForTests(null);
  await writeMeasureCadence(OWNER, { enabled: true, intervalWeeks: 2, snoozedUntil: null });
  server([]); const root = await ready();
  expect(textOf(root)).toContain(t("measures.cadenceTitle"));
  const storedBefore = new Set(await kv.keys());
  vault.lock(); await press(root, "Not now"); await settle(15, 4);
  expect(new Set(await kv.keys())).toEqual(storedBefore);
  expect((await readMeasureCadence(OWNER)).snoozedUntil).toBeNull();
});
